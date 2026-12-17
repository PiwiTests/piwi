/**
 * Desktop shell: every window of the app reads its runs' hub on the server's WebSocket (`setRunHubSocket`,
 * `server/api/desktop/runs/socket.ts`), which takes none of the six HTTP connections the webview keeps to the server
 * for all the windows together: a few windows' long-lived HTTP streams would hold them all, and every other request of
 * the app would wait. It runs before any other plugin opens the stream.
 */
import { DESKTOP_RUN_SOCKET_PATH } from '#shared/desktop-runs';

export default defineNuxtPlugin(() => {
  if (tauriCore()) setRunHubSocket(DESKTOP_RUN_SOCKET_PATH);
});
