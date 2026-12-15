/**
 * The window's stream of its runs (`/api/desktop/runs/events`), read as it arrives. It is framed as a worker's run
 * connection is (`@piwitests/core/run-channel`): each message a line of JSON (`line`), each frame a run record of its
 * message without the image and the JPEG's bytes (`record`), a blank line now and then. `ended` runs once, as the
 * stream ends, fails, is refused or holds what no run connection may; never after `close`.
 */
import { runChannelReader } from '@piwitests/core/run-channel';
import { runHubHeaders } from './run-hub-access';

export interface DesktopRunStreamHandlers {
  line(text: string): void;
  record(header: Record<string, unknown>, data: Uint8Array): void;
  ended(): void;
}

/** Opens the stream at `url`; `close` ends it. */
export function openDesktopRunStream(url: string, handlers: DesktopRunStreamHandlers): { close(): void } {
  const abort = new AbortController();
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    handlers.ended();
  };
  void (async () => {
    try {
      const response = await fetch(url, { signal: abort.signal, cache: 'no-store', headers: runHubHeaders() });
      const body = response.ok ? response.body : null;
      if (!body) {
        void response.body?.cancel();
        return;
      }
      const reader = body.getReader();
      const read = runChannelReader(
        (text) => !over && handlers.line(text),
        (header, data) => !over && handlers.record(header, data),
        () => void reader.cancel(),
      );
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
  return {
    close() {
      over = true;
      abort.abort();
    },
  };
}
