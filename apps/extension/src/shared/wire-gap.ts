import { parseDashboardWire, WIRE_HEADER, WIRE_VERSION, wireGap, type WireGap } from '@piwitests/core/wire-version';

/**
 * The wire version between Piwi Picker and the dashboards it reaches: each request names the one it speaks, and each
 * answer that succeeded says the dashboard's, so a gap is kept by the dashboard's origin (`chrome.storage.local`, no
 * secret: an address and a gap), across the worker's restarts, for the popup to show.
 */

export const WIRE_GAPS_KEY = 'piwiWireGaps';

/** The header each request to a dashboard carries. */
export function wireHeaders(): Record<string, string> {
  return { [WIRE_HEADER]: String(WIRE_VERSION) };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function readGaps(): Promise<Record<string, WireGap>> {
  const stored = (await chrome.storage.local.get(WIRE_GAPS_KEY))[WIRE_GAPS_KEY] as unknown;
  if (!stored || typeof stored !== 'object') return {};
  return Object.fromEntries(
    Object.entries(stored as Record<string, unknown>).filter(
      (entry): entry is [string, WireGap] => entry[1] === 'tool-too-old' || entry[1] === 'dashboard-too-old',
    ),
  );
}

/** Keeps the gap a dashboard's answer that succeeded shows, or that it shows none: a write only when it changed. */
export async function noteWireAnswer(url: string, response: Response): Promise<void> {
  if (!response.ok) return;
  const origin = originOf(url);
  if (!origin) return;
  const gap = wireGap(parseDashboardWire(response.headers.get(WIRE_HEADER)));
  const gaps = await readGaps();
  if ((gaps[origin] ?? null) === gap) return;
  if (gap) gaps[origin] = gap;
  else delete gaps[origin];
  await chrome.storage.local.set({ [WIRE_GAPS_KEY]: gaps });
}

/** The gap last seen with the dashboard at `instanceUrl`, or null. */
export async function getWireGap(instanceUrl: string): Promise<WireGap | null> {
  const origin = originOf(instanceUrl);
  return origin ? ((await readGaps())[origin] ?? null) : null;
}
