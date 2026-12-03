/**
 * The snapshot frame's locator tool: the host sends a locator (`piwiLocate`), and the frame finds its matches with
 * Playwright's matching rules (`@piwitests/locator-engine`, the engine Piwi Picker uses), outlines them on the page,
 * scrolls the host to the one chosen, and answers how many it found, what each is, and the chosen one's accessibility
 * tree as `ariaSnapshot()` writes it (`piwiLocateResult`). `piwiLocateClear` takes the outlines off.
 *
 * Browser code only: `scripts/generate-locator-script.mjs` bundles it into `snapshot-locator-script.ts`, which the
 * frame documents of `mode=locate` carry (`snapshot-picker-document.ts`). Nothing imports it at run time.
 */
import { parseLocatorChain, type LocatorChain } from '@piwitests/core/locator-chain';
import { createLocatorEngine, type LocatorEngine } from '@piwitests/locator-engine';
import { normalizeWhiteSpace } from '@piwitests/locator-engine/aria';
import { ariaSnapshotOf } from '@piwitests/locator-engine/aria-snapshot';

/** How many matches the answer lists and the page outlines. */
const MAX_MATCHES = 50;
/** How much of a match's text the answer gives. */
const MAX_TEXT = 80;
const OUTLINE_HOST = 'piwi-locator-outlines';

interface LocateMessage {
  type: 'piwiLocate';
  /** Echoed in the answer, so the host keeps only the answer to its latest question. */
  id: number;
  expression: string;
  /** The attribute `getByTestId` reads, as the trace recorded it. */
  testIdAttribute?: string;
  /** The match chosen, from 0. */
  index?: number;
}

let engine: { attribute: string; engine: LocatorEngine } | null = null;
let outlines: HTMLElement | null = null;

function engineFor(attribute: string): LocatorEngine {
  if (engine?.attribute !== attribute) {
    const created = createLocatorEngine(document, {
      testIdAttributes: [attribute],
      ignore: (element) => element.id === OUTLINE_HOST,
    });
    engine = { attribute, engine: created };
  }
  return engine.engine;
}

function clearOutlines(): void {
  outlines?.remove();
  outlines = null;
}

/** Outlines the matches over the page, in a closed shadow root the page's own styles never reach. */
function drawOutlines(matches: readonly Element[], chosen: number): void {
  clearOutlines();
  const host = document.createElement('div');
  host.id = OUTLINE_HOST;
  host.style.cssText = 'all:initial;position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  const left = window.scrollX;
  const top = window.scrollY;
  matches.forEach((element, index) => {
    const rect = element.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const box = document.createElement('div');
    const strong = index === chosen;
    box.style.cssText = [
      'position:absolute',
      'box-sizing:border-box',
      'pointer-events:none',
      'border-radius:3px',
      `left:${rect.left + left}px`,
      `top:${rect.top + top}px`,
      `width:${rect.width}px`,
      `height:${rect.height}px`,
      strong ? 'border:2px solid #7c3aed' : 'border:1px dashed #7c3aed',
      strong ? 'background:rgba(124,58,237,.18)' : 'background:rgba(124,58,237,.06)',
      strong ? 'box-shadow:0 0 0 3px rgba(124,58,237,.3)' : '',
    ].join(';');
    root.appendChild(box);
  });
  document.documentElement.appendChild(host);
  outlines = host;
}

function describe(located: LocatorEngine, element: Element) {
  const role = located.model.role(element);
  const text = normalizeWhiteSpace(element.textContent ?? '');
  return {
    tag: element.localName,
    role: role && role !== 'generic' ? role : null,
    name: located.model.normalizedAccessibleName(element, false),
    text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text,
    visible: located.model.isVisible(element),
  };
}

function locate(message: LocateMessage): void {
  const reply = (answer: Record<string, unknown>) =>
    parent.postMessage({ type: 'piwiLocateResult', id: message.id, ...answer }, '*');
  try {
    let chain: LocatorChain;
    try {
      chain = parseLocatorChain(message.expression);
    } catch (error) {
      clearOutlines();
      reply({ ok: false, error: `Not a locator expression: ${error instanceof Error ? error.message : error}` });
      return;
    }
    const located = engineFor(message.testIdAttribute || 'data-testid');
    const found = located.queryAll(chain);
    const matches = found.slice(0, MAX_MATCHES);
    const chosen = Math.min(Math.max(message.index ?? 0, 0), Math.max(matches.length - 1, 0));
    drawOutlines(matches, chosen);
    const current = matches[chosen];
    reply({
      ok: true,
      count: found.length,
      index: current ? chosen : -1,
      matches: matches.map((element) => describe(located, element)),
      aria: current ? ariaSnapshotOf(located.model, current) : '',
    });
    if (current) {
      const rect = current.getBoundingClientRect();
      if (rect.width || rect.height) parent.postMessage({ type: 'piwiScrollTo', y: rect.top + window.scrollY }, '*');
    }
  } catch (error) {
    clearOutlines();
    reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== parent) return;
  const data = event.data as Partial<LocateMessage> | { type?: unknown } | null;
  if (data?.type === 'piwiLocateClear') {
    clearOutlines();
    return;
  }
  if (data?.type !== 'piwiLocate') return;
  const message = data as Partial<LocateMessage>;
  if (typeof message.expression !== 'string' || typeof message.id !== 'number') return;
  locate({
    type: 'piwiLocate',
    id: message.id,
    expression: message.expression,
    testIdAttribute: typeof message.testIdAttribute === 'string' ? message.testIdAttribute : undefined,
    index: typeof message.index === 'number' ? message.index : undefined,
  });
});

parent.postMessage({ type: 'piwiLocatorReady' }, '*');
