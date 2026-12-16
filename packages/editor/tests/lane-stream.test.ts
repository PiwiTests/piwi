import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { runChannelReader } from '@piwitests/core/run-channel';
import { LANE_STREAM_PATH, LaneStream, laneFrameMessage, laneStreamChunk } from '../src/lane-stream';

/**
 * The client's lane stream: the frames of the lane its worker panel watches, as run records of their message and the
 * JPEG's bytes on the hub's port, opened by the token `piwi/laneStream` gave last, from a process of this machine alone.
 */

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const FRAME = { ref: 'ed-1', lane: 0, worker: 2, test: 't0', since: null, width: 800, height: 600, data: JPEG };

function read(chunks: Uint8Array[]) {
  const lines: string[] = [];
  const records: Array<{ header: Record<string, unknown>; data: Uint8Array }> = [];
  const take = runChannelReader(
    (line) => lines.push(line),
    (header, data) => records.push({ header, data }),
    () => {
      throw new Error('overflow');
    },
  );
  for (const chunk of chunks) take(chunk);
  return { lines, records };
}

describe('laneStreamChunk', () => {
  test('frames a frame as a run record of its message and its JPEG’s bytes', () => {
    const chunk = laneStreamChunk({ ...FRAME, page: 'p1', pinned: true });
    expect(chunk).toBeInstanceOf(Uint8Array);
    const { lines, records } = read([chunk as Uint8Array]);
    expect(lines).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]!.header).toEqual({
      type: 'lane-frame',
      ref: 'ed-1',
      lane: 0,
      worker: 2,
      test: 't0',
      since: null,
      width: 800,
      height: 600,
      page: 'p1',
      pinned: true,
    });
    expect([...records[0]!.data]).toEqual([...JPEG]);
  });

  test('takes a frame in base64 as its bytes, and says why none comes in a line of JSON', () => {
    const { records } = read([laneStreamChunk({ ...FRAME, data: Buffer.from(JPEG).toString('base64') }) as Uint8Array]);
    expect([...records[0]!.data]).toEqual([...JPEG]);
    const refused = { ref: 'ed-1', lane: 0, worker: 2, test: null, since: null, refused: 'The page is closed.' };
    const line = laneStreamChunk(refused);
    expect(typeof line).toBe('string');
    expect(read([new TextEncoder().encode(line as string)]).lines.map((l) => JSON.parse(l))).toEqual([
      { type: 'lane-frame', ...refused },
    ]);
  });

  test('gives the client’s connection the frame in base64 when no stream is open', () => {
    expect(laneFrameMessage(FRAME)).toEqual({ ...FRAME, data: Buffer.from(JPEG).toString('base64') });
  });
});

describe('LaneStream', () => {
  let server: http.Server | null = null;

  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = null;
  });

  async function serving(stream: LaneStream): Promise<string> {
    server = http.createServer((req, res) => {
      if (stream.serve(req, res)) return;
      res.writeHead(426);
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  function get(url: string, headers: Record<string, string>) {
    return new Promise<http.IncomingMessage>((resolve, reject) =>
      http.get(url, { headers }, resolve).on('error', reject),
    );
  }

  async function body(res: http.IncomingMessage): Promise<string> {
    let text = '';
    for await (const chunk of res) text += chunk;
    return text;
  }

  test('opens for the last token given, from a process that names no origin, and nothing else', async () => {
    const stream = new LaneStream();
    const base = await serving(stream);
    const url = `${base}${LANE_STREAM_PATH}`;
    expect((await get(url, {})).statusCode).toBe(401);
    const first = stream.grant();
    const token = stream.grant();
    expect((await get(url, { Authorization: `Bearer ${first}` })).statusCode).toBe(401);
    const page = await get(url, { Authorization: `Bearer ${token}`, Origin: 'http://evil.test' });
    expect(page.statusCode).toBe(403);
    expect(await body(page)).toContain('editor alone');
    expect((await get(`${base}/api/other`, { Authorization: `Bearer ${token}` })).statusCode).toBe(426);
    expect(stream.open).toBe(false);
    await expect(stream.send(FRAME)).rejects.toThrow();
  });

  test('writes each frame as it is sent, and closes as another token is given', async () => {
    const stream = new LaneStream();
    const url = `${await serving(stream)}${LANE_STREAM_PATH}`;
    const res = await get(url, { Authorization: `Bearer ${stream.grant()}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(stream.open).toBe(true);
    const chunks: Uint8Array[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(new Uint8Array(chunk)));
    const ended = new Promise<void>((resolve) => res.on('end', resolve));
    await stream.send(FRAME);
    await stream.send({ ref: 'ed-1', lane: 0, worker: 2, test: 't0', since: null, refused: 'Gone.' });
    stream.grant();
    await ended;
    expect(stream.open).toBe(false);
    const { lines, records } = read(chunks);
    expect(records.map((r) => r.header.test)).toEqual(['t0']);
    expect(lines.map((line) => JSON.parse(line).refused)).toEqual(['Gone.']);
  });

  test('cuts a stream whose client leaves a frame unread', async () => {
    const stream = new LaneStream(15_000, 50);
    const url = `${await serving(stream)}${LANE_STREAM_PATH}`;
    const res = await get(url, { Authorization: `Bearer ${stream.grant()}` });
    res.pause();
    const big = { ...FRAME, data: new Uint8Array(8 * 1024 * 1024) };
    let failed = false;
    for (let i = 0; i < 8 && !failed; i++) await stream.send(big).catch(() => (failed = true));
    expect(failed).toBe(true);
    expect(stream.open).toBe(false);
  });
});
