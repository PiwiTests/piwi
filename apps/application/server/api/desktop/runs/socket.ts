// Desktop-only: the window's stream of its runs (`events.get.ts`) on a WebSocket, as each window of the desktop app
// reads it: the webview keeps six HTTP connections to this server for all its windows together, and a WebSocket takes
// none of them. Each message is binary, framed as a chunk of the HTTP stream (a line of JSON, or a run record of a
// frame); the window sends nothing on it, its commands going to `POST /api/desktop/runs/commands`. The upgrade is
// checked by `desktopRunSocketRefusal`, since no middleware runs for it; a refused or failed socket leaves the window
// on the HTTP stream.
import { defineWebSocketHandler } from 'h3';
import { serveRunSocket } from '@piwitests/editor/shell-runs-socket';
import { isAuthEnabled } from '../../../utils/auth';
import { desktopRunSocketRefusal } from '../../../utils/desktop-access';
import { desktopRuns } from '../../../utils/desktop-runs';

defineRouteMeta({
  openAPI: {
    tags: ['Stream'],
    summary: 'The desktop window’s stream of its runs, on a WebSocket (desktop app)',
    description:
      'Desktop build only — the upgrade is refused with 404 on the server build. The stream of `GET /api/desktop/runs/events` on a WebSocket, which the desktop app’s windows read: the same messages, each a binary message holding a line of JSON or a run record. The upgrade needs the desktop access token (the window’s `piwi_token` cookie), a loopback `Host` and an `Origin` of that host: 403 otherwise, 401 without the token, and 403 while sign-in is on, when the window reads the HTTP stream. A refused stream closes with 4000 plus the status the HTTP route answers (4503 while the hub does not listen, or with 16 streams open). A plain request answers 426.',
  },
});

/** The stream of each open socket, by its peer, and the peers that closed before their stream opened. */
const streams = new WeakMap<object, { left(): void }>();
const closed = new WeakSet<object>();

export default defineWebSocketHandler({
  upgrade(request) {
    const refusal = desktopRunSocketRefusal(Object.fromEntries(request.headers), {
      token: process.env.PIWI_DESKTOP_TOKEN,
      signIn: isAuthEnabled(),
    });
    if (refusal !== null) throw new Response(null, { status: refusal });
  },
  async open(peer) {
    const runs = await desktopRuns();
    if (closed.has(peer)) return;
    streams.set(
      peer,
      serveRunSocket(
        {
          send: (data) => peer.send(data),
          buffered: () => peer.websocket.bufferedAmount ?? 0,
          close: (code, reason) => peer.close(code, reason),
          terminate: () => peer.terminate(),
        },
        runs,
      ),
    );
  },
  close(peer) {
    closed.add(peer);
    streams.get(peer)?.left();
    streams.delete(peer);
  },
});
