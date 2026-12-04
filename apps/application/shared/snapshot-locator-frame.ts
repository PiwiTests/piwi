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
  /** The attribute `getByTestId` reads, as the trace recorded it: several are separated by commas. */
  testIdAttribute?: string;
  /** The match chosen, from 0. */
  index?: number;
}

/** The matches outlined, the one chosen among them, and the host of their outlines. */
let shown: { matches: Element[]; chosen: number; host: HTMLElement; root: ShadowRoot } | null = null;

/** What Piwi added to the page, which no locator matches: the outlines, the action's target box, the pointer, its scripts. */
function addedByPiwi(element: Element): boolean {
  if (element.id === OUTLINE_HOST || element.id === '__piwi_pointer') return true;
  if (element.hasAttribute('data-piwi-target-mark')) return true;
  return element.localName === 'script' && !!(element as HTMLScriptElement).nonce;
}

/** An engine for one query: it keeps what it read of the page, which the frame's own scripts change between queries. */
function engineFor(attribute: string): LocatorEngine {
  return createLocatorEngine(document, { testIdAttributes: attribute.split(','), ignore: addedByPiwi });
}

/** The boxes scrolled to show a match, with the offsets the snapshot gave them. */
let scrolled: Array<{ box: Element; top: number; left: number }> = [];

function restoreScrollers(): void {
  for (const { box, top, left } of scrolled.reverse()) {
    box.scrollTop = top;
    box.scrollLeft = left;
  }
  scrolled = [];
}

/** Takes the outlines off and scrolls the boxes a match was shown in back to where the snapshot had them. */
function clearOutlines(): void {
  shown?.host.remove();
  shown = null;
  restoreScrollers();
}

/** The outline layer's backdrop stays clear whatever the page's own `::backdrop` rules say. */
function clearBackdrop(): void {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`#${OUTLINE_HOST}::backdrop{background:none!important;backdrop-filter:none!important}`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } catch {
    // Without constructed style sheets, a page's backdrop rule reaches the outline layer.
  }
}
clearBackdrop();

/** Each outline placed over its match as the page lays out now, in the viewport: a hidden match has none. */
function placeOutlines(): void {
  if (!shown) return;
  const { matches, chosen, root } = shown;
  root.replaceChildren();
  matches.forEach((element, index) => {
    const rect = element.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const box = document.createElement('div');
    const strong = index === chosen;
    box.style.cssText = [
      'position:fixed',
      'box-sizing:border-box',
      'pointer-events:none',
      'border-radius:3px',
      `left:${rect.left}px`,
      `top:${rect.top}px`,
      `width:${rect.width}px`,
      `height:${rect.height}px`,
      strong ? 'border:2px solid #7c3aed' : 'border:1px dashed #7c3aed',
      strong ? 'background:rgba(124,58,237,.18)' : 'background:rgba(124,58,237,.06)',
      strong ? 'box-shadow:0 0 0 3px rgba(124,58,237,.3)' : '',
    ].join(';');
    root.appendChild(box);
  });
}

/**
 * Outlines the visible matches over the page, in a closed shadow root the page's own styles never reach, in the top
 * layer so a modal dialog or a popover the page showed does not cover them, and placed again whenever the layout or a
 * scroll moves them.
 */
function drawOutlines(matches: Element[], chosen: number): void {
  shown?.host.remove();
  const host = document.createElement('div');
  host.id = OUTLINE_HOST;
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText =
    'all:initial;position:fixed;inset:0;margin:0;padding:0;border:0;background:transparent;overflow:visible;' +
    'pointer-events:none;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  document.documentElement.appendChild(host);
  try {
    host.setAttribute('popover', 'manual');
    host.showPopover();
  } catch {
    // A browser without popovers keeps the outlines under the page's top layer.
  }
  shown = { matches, chosen, host, root };
  placeOutlines();
}

let placing = 0;
function placeSoon(): void {
  cancelAnimationFrame(placing);
  placing = requestAnimationFrame(placeOutlines);
}
document.addEventListener('scroll', placeSoon, true);
window.addEventListener('resize', placeSoon);
window.addEventListener('load', placeSoon);
try {
  new ResizeObserver(placeSoon).observe(document.documentElement);
} catch {
  // Without a ResizeObserver, the outlines follow scrolls and resizes alone.
}

/** Scrolls each scrolling box around `element`, inside the page, until it shows it, keeping where each was. */
function revealInScrollers(element: Element): void {
  const page = document.scrollingElement;
  for (let box = parentOf(element); box && box !== page && box !== document.body; box = parentOf(box)) {
    if (box.scrollHeight <= box.clientHeight && box.scrollWidth <= box.clientWidth) continue;
    const outer = box.getBoundingClientRect();
    const inner = element.getBoundingClientRect();
    const hidden =
      inner.top < outer.top || inner.bottom > outer.bottom || inner.left < outer.left || inner.right > outer.right;
    if (hidden) scrolled.push({ box, top: box.scrollTop, left: box.scrollLeft });
    if (inner.top < outer.top || inner.bottom > outer.bottom) {
      box.scrollTop += inner.top - outer.top - Math.max(0, (outer.height - inner.height) / 2);
    }
    if (inner.left < outer.left || inner.right > outer.right) {
      box.scrollLeft += inner.left - outer.left - Math.max(0, (outer.width - inner.width) / 2);
    }
  }
}

/** An element's parent, crossing out of a shadow root to its host. */
function parentOf(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

function describe(located: LocatorEngine, element: Element) {
  const role = located.model.role(element);
  const text = located.model.text(element).normalized;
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
    const described = matches.map((element) => describe(located, element));
    const chosen = Math.min(Math.max(message.index ?? 0, 0), Math.max(matches.length - 1, 0));
    const current = matches[chosen];
    const visibleChosen = !!current && described[chosen]!.visible;
    restoreScrollers();
    if (current && visibleChosen) revealInScrollers(current);
    drawOutlines(
      matches.filter((_, i) => described[i]!.visible),
      visibleChosen ? matches.filter((_, i) => described[i]!.visible).indexOf(current) : -1,
    );
    reply({
      ok: true,
      count: found.length,
      index: current ? chosen : -1,
      matches: described,
      aria: current ? ariaSnapshotOf(located.model, current) : '',
    });
    if (current && visibleChosen) {
      const rect = current.getBoundingClientRect();
      parent.postMessage({ type: 'piwiScrollTo', y: rect.top + window.scrollY }, '*');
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
