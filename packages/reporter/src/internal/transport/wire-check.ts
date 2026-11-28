import { parseDashboardWire, WIRE_HEADER, WIRE_VERSION, wireGap, wireGapWarning } from '@piwitests/core/wire-version';

/** The header each request of the reporter and its commands carries: the wire version they speak. */
export function wireHeaders(): Record<string, string> {
  return { [WIRE_HEADER]: String(WIRE_VERSION) };
}

const checked = new Set<string>();

function originOf(serverUrl: string): string {
  try {
    return new URL(serverUrl).origin;
  } catch {
    return serverUrl;
  }
}

/**
 * The warning for a gap between this reporter and a dashboard, read from the dashboard's first answer that succeeded,
 * once per dashboard in a process: null when they agree, for an answer that did not succeed (which a proxy may have
 * given), and for a dashboard already read.
 */
export function wireWarningFor(
  serverUrl: string,
  status: number,
  header: string | string[] | null | undefined,
): string | null {
  if (status < 200 || status >= 300) return null;
  const origin = originOf(serverUrl);
  if (checked.has(origin)) return null;
  checked.add(origin);
  const gap = wireGap(parseDashboardWire(Array.isArray(header) ? header[0] : header));
  return gap ? wireGapWarning(gap, '@piwitests/reporter', origin) : null;
}
