/**
 * Desktop shell: every window of the app reads its runs' hub on the server's WebSocket (`setRunHubSocket`,
 * `server/utils/desktop-run-socket.ts`), which takes none of the six HTTP connections the webview keeps to the server
 * for all the windows together, and the HTTP stream while the server refuses it (sign-in on). It runs before any other
 * plugin opens the stream.
 */
import { DESKTOP_RUN_SOCKET_PATH } from '#shared/desktop-runs';

export default defineNuxtPlugin(() => {
  if (tauriCore()) setRunHubSocket(DESKTOP_RUN_SOCKET_PATH);
});
