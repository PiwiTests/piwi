/**
 * The token a host's page sends its hub's routes as `Authorization: Bearer` (`/api/desktop/runs/events`, `/commands`):
 * the editors' Runs window, which trades the pass its address carries for it. None by default: the
 * desktop app's window and Piwi Runner's are let in by their cookie.
 */
let hubToken: string | null = null;

/** The page's hub token, or none. */
export function setRunHubToken(token: string | null): void {
  hubToken = token;
}

/** The headers a request to the hub's routes carries. */
export function runHubHeaders(): Record<string, string> {
  return hubToken ? { Authorization: `Bearer ${hubToken}` } : {};
}

/**
 * The path of the WebSocket a host serves its hub's stream on as well, which the page reads in place of the HTTP stream
 * (`openDesktopRunStream`): the desktop app's windows, which the webview gives six HTTP connections to the server for
 * all of them together. None by default: Piwi Runner's window and the editors' Runs window read the HTTP stream. A
 * socket carries no header, so a page with a hub token (`setRunHubToken`) names none.
 */
let hubSocket: string | null = null;

/** The page's hub socket path, or none. */
export function setRunHubSocket(path: string | null): void {
  hubSocket = path;
}

/** The path of the hub's WebSocket the page reads, or null for the HTTP stream. */
export function runHubSocket(): string | null {
  return hubSocket;
}
