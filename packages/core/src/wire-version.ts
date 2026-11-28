/**
 * The wire version: one number for the contract between a dashboard and Piwi's tools that talk to it (the reporter
 * and the `piwi` commands, the editor service, Piwi Picker, Piwi Runner and the desktop app). A tool names the one it
 * speaks on each request (`Piwi-Wire: 1`); the dashboard names its own, and the oldest it still reads, on each
 * response (`Piwi-Wire: 1; min=1`). A gap is only warned of, never refused.
 *
 * The version moves when a tool of the version before it would lose something against the new dashboard, or the other
 * way round. The oldest version a dashboard reads moves no sooner than three months after the release that replaced
 * it, so a tool keeps working for at least three months after its version was replaced.
 */

/** The wire version this code speaks. */
export const WIRE_VERSION = 1;

/** The oldest wire version a dashboard of this code still reads. */
export const OLDEST_WIRE_VERSION = 1;

/** The header that carries a wire version, in both directions. */
export const WIRE_HEADER = 'Piwi-Wire';

/** What a dashboard says of its wire versions. */
export interface DashboardWire {
  version: number;
  min: number;
}

/** The header value a dashboard answers with. */
export function dashboardWireHeader(version: number = WIRE_VERSION, min: number = OLDEST_WIRE_VERSION): string {
  return `${version}; min=${min}`;
}

/**
 * A dashboard's `Piwi-Wire` header read: its version, then its parameters, of which `min` is read (in any letter
 * case) and the others are left for a later version. Null when it has none, which a dashboard released before the
 * header answers, or when its version cannot be read.
 */
export function parseDashboardWire(value: string | null | undefined): DashboardWire | null {
  const [first = '', ...parameters] = (value ?? '').split(';');
  const version = parseClientWire(first);
  if (version === null) return null;
  let min = version;
  for (const parameter of parameters) {
    const match = /^\s*min\s*=\s*(\d{1,6})\s*$/i.exec(parameter);
    if (match) min = Math.min(Number(match[1]), version);
  }
  return { version, min };
}

/** A tool's `Piwi-Wire` header read: the version it speaks, or null for none or one that cannot be read. */
export function parseClientWire(value: string | null | undefined): number | null {
  const match = /^\s*(\d{1,6})\s*$/.exec(value ?? '');
  return match ? Number(match[1]) : null;
}

/**
 * How a tool stands with a dashboard: `tool-too-old` below the oldest version the dashboard reads, `dashboard-too-old`
 * above the dashboard's own version, null when they agree. A dashboard that names none was released before the
 * header, and speaks the first wire version.
 */
export type WireGap = 'tool-too-old' | 'dashboard-too-old';

/** What a dashboard released before the header speaks. */
const FIRST_WIRE: DashboardWire = { version: 1, min: 1 };

export function wireGap(dashboard: DashboardWire | null, tool: number = WIRE_VERSION): WireGap | null {
  const { version, min } = dashboard ?? FIRST_WIRE;
  if (tool < min) return 'tool-too-old';
  if (tool > version) return 'dashboard-too-old';
  return null;
}

/**
 * The warning a tool gives once for a gap. `tool` is its name (`@piwitests/reporter`, `Piwi Picker`), and `dashboard`
 * the dashboard's address.
 */
export function wireGapWarning(gap: WireGap, tool: string, dashboard: string): string {
  return gap === 'tool-too-old'
    ? `The dashboard at ${dashboard} expects a newer ${tool}: update ${tool}, or the dashboard may not read all of what is sent to it.`
    : `The dashboard at ${dashboard} is older than this ${tool}: update the dashboard, or it may not read all of what is sent to it.`;
}
