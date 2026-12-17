/**
 * A window's stream of a desktop shell's run hub (`openRunWindow`) on a WebSocket, as the desktop app's windows read
 * it: a WebSocket takes none of the six HTTP connections a webview keeps to one origin, which the windows' long-lived
 * responses would otherwise fill. Each message is binary and framed as a chunk of the HTTP stream is
 * (`serveRunEvents`): a line of JSON, or a run record of a frame (`encodeRecord`). The host checks the upgrade with
 * `runSocketRefusal` before it accepts the socket; the window sends nothing on it, its commands going to
 * `DESKTOP_RUN_COMMANDS_PATH`.
 */
import { encodeRecord } from '@piwitests/core/run-channel';
import { presentsToken, type HostRequest } from './host-guard';
import type { RunWindows } from './hub-windows';
import { messageOf, openRunWindow } from './shell-runs-routes';

/** A refused stream closes its socket with this code plus the status its HTTP route answers (4503). */
export const RUN_SOCKET_REFUSED = 4000;

/** The longest reason a WebSocket close carries, in bytes. */
const MAX_CLOSE_REASON = 123;

const LOOPBACK_HOST = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\])(?::\d{1,5})?$/i;

/** A window's socket, as the host's WebSocket server gives it. */
export interface RunSocket {
  /** Sends one binary message. */
  send(data: Uint8Array): void;
  /** The bytes sent and not yet written to the connection. */
  buffered(): number;
  close(code: number, reason: string): void;
  /** Cuts the connection, dropping what it holds unsent. */
  terminate(): void;
}

/** Whether `origin` is a page of the host `host` names. */
function isOriginOf(origin: string, host: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.host === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Why a host refuses a window's WebSocket upgrade, as the status of its answer, or null to accept it: 403 unless it
 * names a loopback `Host` and comes from a page of that origin (the `Origin` a browser sends on every WebSocket), so
 * no other page, and no site resolved to this machine, opens one; 401 without the access token `token`.
 */
export function runSocketRefusal(request: HostRequest, token: string): 401 | 403 | null {
  const host = request.headers.host ?? '';
  const origin = request.headers.origin;
  if (!LOOPBACK_HOST.test(host) || origin === undefined || !isOriginOf(origin, host)) return 403;
  return presentsToken(request, token) ? null : 401;
}

/**
 * Serves a window's stream on `socket`, accepted once `runSocketRefusal` let it in. Past 1 MB the socket holds unsent a
 * frame waits, and past 32 MB the socket is cut, as with the HTTP stream. The host calls `left` as the socket closes.
 */
export function serveRunSocket(socket: RunSocket, runs: RunWindows | null, forwarded = false): { left(): void } {
  const encoder = new TextEncoder();
  let gone = false;
  let window: { close(): void } | null = null;
  const refuse = (status: number, reason: string) => {
    if (gone) return;
    gone = true;
    socket.close(RUN_SOCKET_REFUSED + status, Buffer.byteLength(reason) > MAX_CLOSE_REASON ? '' : reason);
  };
  openRunWindow(
    runs,
    {
      send: (payload) => {
        if (!gone) socket.send(encoder.encode(`${JSON.stringify(payload)}\n`));
      },
      image: (head, data) => {
        if (!gone) socket.send(encodeRecord(head, data));
      },
      buffered: () => socket.buffered(),
      close: () => {
        if (gone) return;
        gone = true;
        window = null;
        // What a window left unread would never be read: its socket is cut; one that read everything is closed.
        if (socket.buffered() > 0) socket.terminate();
        else socket.close(1000, '');
      },
    },
    forwarded,
  ).then(
    (opened) => {
      if ('status' in opened) refuse(opened.status, messageOf(opened));
      else if (gone) opened.close();
      else window = opened;
    },
    () => refuse(500, 'The runs’ hub failed to open the stream'),
  );
  return {
    left() {
      gone = true;
      const open = window;
      window = null;
      open?.close();
    },
  };
}
