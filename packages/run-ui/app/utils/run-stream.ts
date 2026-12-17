/**
 * The window's stream of its runs (`/api/desktop/runs/events`), read as it arrives. It is framed as a worker's run
 * connection is (`@piwitests/core/run-channel`): each message a line of JSON (`line`), each frame a run record of its
 * message without the image and the JPEG's bytes (`record`), a blank line now and then. A page that names its hub's
 * WebSocket (`setRunHubSocket`) reads the same stream there, each binary message a line or a record, and the HTTP
 * stream only when the socket fails or closes before it opened. `ended` runs once, as the stream ends, fails, is refused or
 * holds what no run connection may; never after `close`.
 */
import { runChannelReader } from '@piwitests/core/run-channel';
import { runHubHeaders, runHubSocket } from './run-hub-access';

export interface DesktopRunStreamHandlers {
  line(text: string): void;
  record(header: Record<string, unknown>, data: Uint8Array): void;
  ended(): void;
}

/** The `ws:` or `wss:` address of the page's own origin at `path`. */
function socketAddress(path: string): string {
  const address = new URL(path, window.location.href);
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  return address.href;
}

/** Opens the stream at `url`, or on the page's hub socket; `close` ends it. */
export function openDesktopRunStream(url: string, handlers: DesktopRunStreamHandlers): { close(): void } {
  let over = false;
  let stop = () => {};
  const end = () => {
    if (over) return;
    over = true;
    handlers.ended();
  };
  const readerOf = (cancel: () => void) =>
    runChannelReader(
      (text) => !over && handlers.line(text),
      (header, data) => !over && handlers.record(header, data),
      cancel,
    );
  const readHttp = () => {
    const abort = new AbortController();
    stop = () => abort.abort();
    void (async () => {
      try {
        const response = await fetch(url, { signal: abort.signal, cache: 'no-store', headers: runHubHeaders() });
        const body = response.ok ? response.body : null;
        if (!body) {
          void response.body?.cancel();
          return;
        }
        const reader = body.getReader();
        const read = readerOf(() => void reader.cancel());
        for (;;) {
          const { done, value } = await reader.read();
          if (done || over) break;
          read(value);
        }
      } catch {
        // Closed, cut or refused: the stream ends.
      } finally {
        end();
      }
    })();
  };
  const readSocket = (path: string) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(socketAddress(path));
    } catch {
      readHttp();
      return;
    }
    socket.binaryType = 'arraybuffer';
    let opened = false;
    const read = readerOf(() => socket.close());
    stop = () => socket.close();
    socket.onopen = () => {
      opened = true;
    };
    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (!over && event.data instanceof ArrayBuffer) read(new Uint8Array(event.data));
    };
    let failed = false;
    socket.onerror = socket.onclose = () => {
      if (over || failed) return;
      failed = true;
      if (opened) end();
      else readHttp();
    };
  };
  const socketPath = runHubSocket();
  if (socketPath) readSocket(socketPath);
  else readHttp();
  return {
    close() {
      over = true;
      stop();
    },
  };
}
