import { parseDashboardWire, WIRE_HEADER, WIRE_VERSION, wireGap, wireGapWarning } from '@piwitests/core/wire-version';

/** The header each request of the reporter and its commands carries: the wire version they speak. */
export function wireHeaders(): Record<string, string> {
  return { [WIRE_HEADER]: String(WIRE_VERSION) };
}

// The dashboards read in this process, shared by the reporter's bundle and its global setup's, which each hold a copy
// of this module.
const CHECKED = Symbol.for('piwitests.reporter.wireChecked');
const checked = ((globalThis as Record<symbol, unknown>)[CHECKED] ??= new Set<string>()) as Set<string>;

function originOf(serverUrl: string): string {
  try {
    return new URL(serverUrl).origin;
  } catch {
    return serverUrl;
  }
}

/**
 * The warning for a gap between this reporter and a dashboard, read from the dashboard's first answer that succeeded,
 * once per dashboard in a process: null when they agree, for an answer that did not succeed or came through a
 * redirect (which a proxy or a sign-in page may have given), and for a dashboard already read.
 */
export function wireWarningFor(
  serverUrl: string,
  status: number,
  header: string | string[] | null | undefined,
  redirected = false,
): string | null {
  if (status < 200 || status >= 300 || redirected) return null;
  const origin = originOf(serverUrl);
  if (checked.has(origin)) return null;
  checked.add(origin);
  const gap = wireGap(parseDashboardWire(Array.isArray(header) ? header[0] : header));
  return gap ? wireGapWarning(gap, '@piwitests/reporter', origin) : null;
}
