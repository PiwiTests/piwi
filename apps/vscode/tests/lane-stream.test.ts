import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { encodeRecord } from '@piwitests/core/run-channel';
import { readLaneStream } from '../src/lane-stream';

/**
 * The worker panel's lane stream: read from the service's hub on this machine with the token it gave, each frame read
 * field by field, and ended by anything else.
 */

const HEAD = { type: 'lane-frame', ref: 'ed-1', lane: 0, worker: 2, test: 't0', since: null, width: 800, height: 600 };

let server: http.Server | null = null;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
});

async function serving(write: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  server = http.createServer(write);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/lane-stream`;
}

describe('readLaneStream', () => {
  test('sends its token, and hears each frame and each refusal until the stream ends', async () => {
    let authorization: string | undefined;
    const url = await serving((req, res) => {
      authorization = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(encodeRecord(HEAD, new Uint8Array([0xff, 0xd8, 7])));
      res.write('\n');
      res.end(`${JSON.stringify({ ...HEAD, refused: 'The page is closed.' })}\n`);
    });
    const frames: unknown[] = [];
    await new Promise<void>((resolve) => readLaneStream(url, 'tok', (frame) => frames.push(frame), resolve));
    expect(authorization).toBe('Bearer tok');
    expect(frames).toEqual([
      {
        ref: 'ed-1',
        lane: 0,
        worker: 2,
        test: 't0',
        since: null,
        width: 800,
        height: 600,
        bytes: new Uint8Array([0xff, 0xd8, 7]),
      },
      { ref: 'ed-1', lane: 0, worker: 2, test: 't0', since: null, refused: 'The page is closed.' },
    ]);
  });

  test('ends at a line that is not a frame, and at a refusal of its token', async () => {
    const url = await serving((req, res) => {
      if (req.headers.authorization !== 'Bearer tok') {
        res.writeHead(401);
        return void res.end();
      }
      res.writeHead(200);
      res.write('{"type":"session"}\n');
      res.write(encodeRecord(HEAD, new Uint8Array([1])));
    });
    const frames: unknown[] = [];
    await new Promise<void>((resolve) => readLaneStream(url, 'tok', (frame) => frames.push(frame), resolve));
    expect(frames).toEqual([]);
    await new Promise<void>((resolve) => readLaneStream(url, 'other', (frame) => frames.push(frame), resolve));
    expect(frames).toEqual([]);
  });

  test('reads no address but the service’s lane stream on this machine', () => {
    let ended = false;
    expect(
      readLaneStream(
        'http://example.test/api/lane-stream',
        'tok',
        () => {},
        () => (ended = true),
      ),
    ).toBeNull();
    expect(ended).toBe(false);
  });
});
