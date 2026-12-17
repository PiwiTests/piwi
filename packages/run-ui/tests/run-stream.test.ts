import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { encodeRecord } from '@piwitests/core/run-channel';
import { setRunHubSocket, setRunHubToken } from '../app/utils/run-hub-access';
import { openDesktopRunStream } from '../app/utils/run-stream';

/** A browser WebSocket as the stream drives it: the test opens, sends to and closes it. */
class FakeSocket {
  static opened: FakeSocket[] = [];
  binaryType = 'blob';
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.opened.push(this);
  }

  open(): void {
    this.onopen?.();
  }

  receive(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes.slice().buffer });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }

  /** Fails, as a socket a page's policy blocks does in Chromium: an `error` and no `close`. */
  fail(): void {
    this.closed = true;
    this.onerror?.();
  }
}

const line = (value: object) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);

function handlers() {
  const heard: unknown[] = [];
  let ended = 0;
  return {
    heard,
    ended: () => ended,
    handlers: {
      line: (text: string) => heard.push(JSON.parse(text)),
      record: (header: Record<string, unknown>, data: Uint8Array) => heard.push({ ...header, bytes: [...data] }),
      ended: () => {
        ended += 1;
      },
    },
  };
}

let fetched: { url: string; init: RequestInit }[];

beforeEach(() => {
  FakeSocket.opened = [];
  fetched = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('window', { location: { href: 'http://127.0.0.1:3000/desktop/runs' } });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    fetched.push({ url, init });
    return new Response(line({ type: 'hello', viewer: 'h' }));
  });
});

afterEach(() => {
  setRunHubSocket(null);
  setRunHubToken(null);
  vi.unstubAllGlobals();
});

describe('the window’s stream of its runs', () => {
  test('reads the HTTP stream while the page names no hub socket', async () => {
    const { heard, handlers: on, ended } = handlers();
    openDesktopRunStream('/api/desktop/runs/events', on);
    await vi.waitFor(() => expect(ended()).toBe(1));
    expect(fetched.map((call) => call.url)).toEqual(['/api/desktop/runs/events']);
    expect(heard).toEqual([{ type: 'hello', viewer: 'h' }]);
    expect(FakeSocket.opened).toHaveLength(0);
  });

  test('reads each binary message of the page’s hub socket as a line or a record, and ends as it closes', () => {
    setRunHubSocket('/api/desktop/runs/socket');
    const { heard, handlers: on, ended } = handlers();
    openDesktopRunStream('/api/desktop/runs/events', on);
    const [socket] = FakeSocket.opened;
    expect(socket!.url).toBe('ws://127.0.0.1:3000/api/desktop/runs/socket');
    expect(socket!.binaryType).toBe('arraybuffer');
    socket!.open();
    socket!.receive(line({ type: 'hello', viewer: 's' }));
    socket!.receive(encodeRecord({ type: 'lane-frame', ref: 'r', lane: 0 }, new Uint8Array([1, 2, 3])));
    expect(heard).toEqual([
      { type: 'hello', viewer: 's' },
      { type: 'lane-frame', ref: 'r', lane: 0, bytes: [1, 2, 3] },
    ]);
    socket!.close();
    expect(ended()).toBe(1);
    expect(fetched).toHaveLength(0);
  });

  test('reads the HTTP stream when the socket closes before it opened', async () => {
    setRunHubSocket('/api/desktop/runs/socket');
    const { heard, handlers: on, ended } = handlers();
    openDesktopRunStream('/api/desktop/runs/events', on);
    FakeSocket.opened[0]!.close();
    await vi.waitFor(() => expect(ended()).toBe(1));
    expect(fetched.map((call) => call.url)).toEqual(['/api/desktop/runs/events']);
    expect(heard).toEqual([{ type: 'hello', viewer: 'h' }]);
  });

  test('reads the HTTP stream once when the socket fails before it opened, with or without a close', async () => {
    setRunHubSocket('/api/desktop/runs/socket');
    const { heard, handlers: on, ended } = handlers();
    openDesktopRunStream('/api/desktop/runs/events', on);
    const [socket] = FakeSocket.opened;
    socket!.fail();
    await vi.waitFor(() => expect(ended()).toBe(1));
    socket!.onclose?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetched.map((call) => call.url)).toEqual(['/api/desktop/runs/events']);
    expect(heard).toEqual([{ type: 'hello', viewer: 'h' }]);
    expect(ended()).toBe(1);
  });

  test('ends once when an open socket fails, then closes', () => {
    setRunHubSocket('/api/desktop/runs/socket');
    const { handlers: on, ended } = handlers();
    openDesktopRunStream('/api/desktop/runs/events', on);
    const [socket] = FakeSocket.opened;
    socket!.open();
    socket!.fail();
    socket!.onclose?.();
    expect(ended()).toBe(1);
    expect(fetched).toHaveLength(0);
  });

  test('hears nothing and never ends once closed', () => {
    setRunHubSocket('/api/desktop/runs/socket');
    const { heard, handlers: on, ended } = handlers();
    const stream = openDesktopRunStream('/api/desktop/runs/events', on);
    const [socket] = FakeSocket.opened;
    socket!.open();
    stream.close();
    expect(socket!.closed).toBe(true);
    socket!.receive(line({ type: 'listed' }));
    expect(heard).toEqual([]);
    expect(ended()).toBe(0);
    expect(fetched).toHaveLength(0);
  });

  test('opens the socket on a secure page as wss', () => {
    vi.stubGlobal('window', { location: { href: 'https://localhost:3000/' } });
    setRunHubSocket('/api/desktop/runs/socket');
    openDesktopRunStream('/api/desktop/runs/events', handlers().handlers);
    expect(FakeSocket.opened[0]!.url).toBe('wss://localhost:3000/api/desktop/runs/socket');
  });
});
