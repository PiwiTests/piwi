/**
 * The token a host's page sends its hub's routes as `Authorization: Bearer` (`/api/desktop/runs/events`, `/commands`):
 * the editors' Runs window, which reads it from its address's fragment, where no server sees it. None by default: the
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
