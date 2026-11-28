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

// The reads and writes of this context, one after another, so two answers at once do not drop either's gap.
let writing: Promise<void> = Promise.resolve();

/**
 * Keeps the gap a dashboard's answer that succeeded shows, or that it shows none: a write only when it changed. An
 * answer that came through a redirect is no dashboard's, and is not read.
 */
export function noteWireAnswer(url: string, response: Response): Promise<void> {
  if (!response.ok || response.redirected) return Promise.resolve();
  const origin = originOf(url);
  if (!origin) return Promise.resolve();
  const gap = wireGap(parseDashboardWire(response.headers.get(WIRE_HEADER)));
  writing = writing.then(async () => {
    const gaps = await readGaps();
    if ((gaps[origin] ?? null) === gap) return;
    if (gap) gaps[origin] = gap;
    else delete gaps[origin];
    await chrome.storage.local.set({ [WIRE_GAPS_KEY]: gaps });
  });
  return writing;
}

/** The gap last seen with the dashboard at `instanceUrl`, or null. */
export async function getWireGap(instanceUrl: string): Promise<WireGap | null> {
  const origin = originOf(instanceUrl);
  return origin ? ((await readGaps())[origin] ?? null) : null;
}
