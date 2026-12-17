// Desktop-only: the window's stream of its runs (`runs/events.get.ts`) on a WebSocket, as each window of the desktop
// app reads it, since a WebSocket takes none of the six HTTP connections the webview keeps to this server for all its
// windows together. Each message is binary, framed as a chunk of the HTTP stream (a line of JSON, or a run record of a
// frame); the window sends nothing on it, its commands going to `POST /api/desktop/runs/commands`. The desktop build
// alone listens for upgrades (`plugins/desktop-runs.ts`), on `DESKTOP_RUN_SOCKET_PATH` alone: a request to any other
// path is served as a plain request, whatever it asks to upgrade to.
import { STATUS_CODES, Server, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { serveRunSocket } from '@piwitests/editor/shell-runs-socket';
import { DESKTOP_RUN_SOCKET_PATH } from '#shared/desktop-runs';
import { desktopRunSocketRefusal } from './desktop-access';

/** The runs' hub, as `serveRunSocket` serves a window's stream of it. */
type RunWindows = Parameters<typeof serveRunSocket>[1];

/** The largest message a window may send, which sends none: a larger one closes its socket. */
const MAX_WINDOW_MESSAGE = 1024;

export interface DesktopRunSocketOptions {
  /** The desktop access token the window presents (its `piwi_token` cookie). */
  token: string;
  /** Whether sign-in is on, when the upgrade is refused and the window reads the HTTP stream. */
  signIn(): boolean;
  /** The runs' hub, or null while it does not listen. */
  runs(): Promise<RunWindows | null> | null;
}

/** Whether a request names the run socket's path, whatever its query. */
function isRunSocketUrl(url: string | undefined): boolean {
  return (url ?? '').split('?', 1)[0] === DESKTOP_RUN_SOCKET_PATH;
}

/** A request's headers, one string each. */
function headersOf(request: IncomingMessage): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]),
  );
}

/** Answers an upgrade with `status` and closes its connection. */
function refuse(socket: Duplex, status: number): void {
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Serves the window's stream on an accepted socket, once the hub answers, unless the socket closed first. */
function serve(socket: WebSocket, options: DesktopRunSocketOptions): void {
  socket.on('error', () => {});
  let closed = false;
  let stream: { left(): void } | null = null;
  socket.once('close', () => {
    closed = true;
    stream?.left();
  });
  void Promise.resolve(options.runs())
    .catch(() => null)
    .then((runs) => {
      if (closed) return;
      stream = serveRunSocket(
        {
          send: (data) => socket.send(data),
          buffered: () => socket.bufferedAmount,
          close: (code, reason) => socket.close(code, reason),
          terminate: () => socket.terminate(),
        },
        runs,
      );
    });
}

/**
 * Listens on `server` for the windows' WebSockets to the runs' hub. Only `DESKTOP_RUN_SOCKET_PATH` upgrades (the
 * server's `shouldUpgradeCallback`), checked by `desktopRunSocketRefusal`, since no middleware sees an upgrade; on a
 * Node without that callback, an upgrade to any other path answers 404.
 */
export function listenForRunSockets(server: Server, options: DesktopRunSocketOptions): void {
  const sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: MAX_WINDOW_MESSAGE,
  });
  const upgrades = server as Server & { shouldUpgradeCallback?: (request: IncomingMessage) => boolean };
  if (typeof upgrades.shouldUpgradeCallback === 'function') {
    upgrades.shouldUpgradeCallback = (request) => isRunSocketUrl(request.url);
  }
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {});
    const refusal = isRunSocketUrl(request.url)
      ? desktopRunSocketRefusal(headersOf(request), { token: options.token, signIn: options.signIn() })
      : 404;
    if (refusal !== null) refuse(socket, refusal);
    else sockets.handleUpgrade(request, socket, head, (accepted) => serve(accepted, options));
  });
}

/** The HTTP server a request reached, or null for one no server accepted (a request the app made of itself). */
export function serverOfRequest(request: IncomingMessage): Server | null {
  const server = (request.socket as { server?: unknown } | undefined)?.server;
  return server instanceof Server ? server : null;
}
