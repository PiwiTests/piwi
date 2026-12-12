/**
 * Trace-derived DOM snapshot: render Playwright's serialized `frame-snapshot`
 * node arrays back into sanitized HTML. The DOM is never captured by the
 * reporter — it is extracted lazily from the trace ZIPs already in storage,
 * so richer failure evidence costs zero extra upload bytes.
 *
 * Format (Playwright-internal, version-sensitive — everything here is
 * best-effort and degrades to placeholders/null, never throws):
 *  - element: `[TAGNAME, {attrs}, ...children]` (children always from index 2)
 *  - text: plain string
 *  - back-reference: `[[snapshotsAgo, nodeIndex]]` — the node at `nodeIndex`
 *    in the post-order node list of the snapshot `snapshotsAgo` earlier in the
 *    same frame's snapshot sequence
 *  - live state: `__playwright_*` attributes beside an element's own (a
 *    field's value, a checkbox's state, scroll offsets, an open dialog, the
 *    action's target), and `template` nodes for shadow roots and adopted
 *    stylesheets — the same in every version from 1.60 on, but for the target,
 *    which 1.60 marks with the action's call id and later versions leave empty
 *
 * Node-free (pure rendering over already-parsed trace data) so the browser
 * demo can render the committed demo trace with the same code the server
 * uses; the node-only trace loading lives in `dom-snapshot.ts`.
 */
import { cssUrls, replaceCssUrls } from '#shared/css-urls';
import { sanitizePageInteraction } from '#shared/page-interaction';
import { CHILD_FRAME_OWN_ATTRS, FRAME_HTML_ATTR, FRAME_URL_ATTR, childFrameUrls } from '#shared/snapshot-frames';
import {
  capturingAction,
  frameSnapshotMoment,
  momentSnapshotName,
  pageActionOf,
  snapshotCallIds,
  type ParsedTraceData,
  type TraceAction,
  type TraceFrameSnapshot,
  type TraceScreencastFrame,
} from './trace-events';

/**
 * Cap for the rendered snapshot HTML. Generous so a fully-styled snapshot
 * (inline CSS can run to a few hundred KB) fits; `extractDomSnapshot` drops
 * inline `<style>` only when a page exceeds it.
 */
export const DOM_SNAPSHOT_CAP_CHARS = 1_500_000;

/**
 * What one render of a snapshot may cost: the nodes it visits, the back-references it follows, and the characters it
 * writes, counted as it goes. A chain whose references name the same nodes again and again writes far more than it
 * holds: past any of these, the render gives up (null).
 */
export const MAX_RENDER_NODES = 500_000;
export const MAX_RENDER_REFERENCES = 250_000;
export const MAX_RENDER_CHARS = 16_000_000;

/** Thrown inside a render past its budget, and caught where it began. */
class RenderTooLarge extends Error {}

const VOID_ELEMENTS = new Set([
  'AREA',
  'BASE',
  'BR',
  'COL',
  'EMBED',
  'HR',
  'IMG',
  'INPUT',
  'LINK',
  'META',
  'SOURCE',
  'TRACK',
  'WBR',
]);

// A tag or attribute name holding whitespace, a quote, `<`, `>`, `/` or `=`
// can't be written back as markup without spilling into it.
const UNSAFE_NAME_RE = /[\s"'<>/=]/;

/**
 * `<link rel>` tokens that only ask the browser to fetch ahead — Vite's
 * `modulepreload` chunks, `preload`, `prefetch`, … Playwright's recorder drops
 * plain `preload`/`prefetch` links and keeps the rest; none is page content.
 */
const RESOURCE_HINT_RELS = new Set(['modulepreload', 'preload', 'prefetch', 'prerender', 'preconnect', 'dns-prefetch']);

/** A `<link>` whose `rel` is a resource hint and not also a stylesheet. */
function isResourceHint(attrs: unknown): boolean {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return false;
  const rel = (attrs as Record<string, unknown>).rel;
  const tokens = typeof rel === 'string' ? rel.toLowerCase().split(/\s+/) : [];
  return !tokens.includes('stylesheet') && tokens.some((token) => RESOURCE_HINT_RELS.has(token));
}

/** Options controlling how much of the DOM survives rendering. */
export interface RenderOptions {
  /**
   * Drop the text body of inline `<style>` elements (the tag stays as a
   * marker). Inline CSS is the single biggest source of bloat — a framework's
   * inlined styles can run to hundreds of KB and push the real `<body>` past
   * the endpoint cap, leaving the snapshot blank. Off by default (full
   * fidelity); `extractDomSnapshot` turns it on only when a styled render would
   * be truncated. `<link>` stylesheets and inline `style=` attrs are always
   * kept, so pages with external CSS still render styled either way.
   */
  dropStyles?: boolean;
  /**
   * Called for each back-reference that names a snapshot the list does not
   * hold: a list cut short of the frame's last full snapshot renders a
   * placeholder in its place.
   */
  onUnresolved?: () => void;
  /** Called when the render gives up past its budget (`MAX_RENDER_NODES` and the others), returning null. */
  onTooLarge?: () => void;
  /**
   * Render each child frame's snapshot into the `<iframe>` that shows it (`#shared/snapshot-frames`), for the rendered
   * page views. Off, an iframe keeps the address Playwright gave it, which nothing serves. A `<frame>` takes no inline
   * document, so it keeps its address either way.
   */
  childFrames?: boolean;
  /**
   * Called for each canvas rendered. With it, each canvas carries its recorded place in the page's viewport
   * (`CANVAS_RECT_ATTR`), shifted through the frames it sits in, for the rendered page views to draw it from a
   * screencast frame (`drawSnapshotCanvases`).
   */
  onCanvas?: () => void;
}

/** How deep child frames are rendered: a frame nested deeper shows empty. */
const MAX_FRAME_DEPTH = 4;

/** The frame id Playwright writes as a child frame's address in its parent's snapshot (`/snapshot/<frameId>`). */
function childFrameId(src: unknown): string | null {
  const id = typeof src === 'string' ? /^\/snapshot\/([^/?#]+)$/.exec(src)?.[1] : undefined;
  return id ?? null;
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

/**
 * CSS written into a `<style>` element, whose text is raw (entities are not
 * decoded there): only a closing tag could end it early, so that one is defanged.
 */
function rawStyleText(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

/** The `__playwright_*` attributes that carry an element's live state in a recorded snapshot. */
const LIVE = {
  value: '__playwright_value_',
  checked: '__playwright_checked_',
  selected: '__playwright_selected_',
  scrollTop: '__playwright_scroll_top_',
  scrollLeft: '__playwright_scroll_left_',
  target: '__playwright_target__',
  currentSrc: '__playwright_current_src__',
  popoverOpen: '__playwright_popover_open_',
  dialogOpen: '__playwright_dialog_open_',
  customElements: '__playwright_custom_elements__',
  shadowRoot: '__playwright_shadow_root_',
  styleSheet: '__playwright_style_sheet_',
  boundingRect: '__playwright_bounding_rect__',
} as const;

/** Where an element sat in its frame's viewport, in CSS pixels, as Playwright records a canvas's or an iframe's. */
interface RecordedRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A recorded bounding rect, or null when the value holds none (absent, not JSON, or a side not a finite number). */
function recordedRect(value: unknown): RecordedRect | null {
  if (typeof value !== 'string' || value.length > 400) return null;
  let rect: Record<string, unknown>;
  try {
    rect = JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!rect || typeof rect !== 'object') return null;
  const { left, top, right, bottom } = rect;
  const sides = [left, top, right, bottom];
  if (!sides.every((side) => typeof side === 'number' && Number.isFinite(side))) return null;
  return { left: left as number, top: top as number, right: right as number, bottom: bottom as number };
}

/** Where a frame's viewport sits in the page's, in CSS pixels; null for a frame whose place was not recorded. */
type FrameOffset = { x: number; y: number } | null;

/** The marker of a canvas's place in the page's viewport, `left,top,right,bottom`, which the frame script draws into. */
export const CANVAS_RECT_ATTR = 'data-piwi-canvas-rect';

/** What a password field shows: that it holds something, never what. */
export const PASSWORD_MASK = '••••••••';

/**
 * A URL that runs code when followed (`javascript:`, `vbscript:`), as a browser
 * reads it: ASCII whitespace and control characters ignored.
 */
function isScriptUrl(value: string): boolean {
  let read = '';
  for (const char of value) if (char > ' ') read += char;
  return /^(?:javascript|vbscript):/i.test(read);
}

/** The attributes that hold a URL, a script URL in one of which would run when followed or loaded. */
const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'xlink:href',
  'data',
  'poster',
  'background',
  'cite',
  // SVG animation, which can set `href` to its value.
  'to',
  'from',
  'by',
]);

/**
 * Whether an attribute holds a script URL: one of `URL_ATTRIBUTES`, a candidate of a `srcset`, or one of an SVG
 * animation's `values`. Any other attribute holds text, whatever it reads like.
 */
function holdsScriptUrl(name: string, value: string): boolean {
  const lower = name.toLowerCase();
  if (lower === 'srcset' || lower === 'imagesrcset') {
    return value.split(',').some((candidate) => isScriptUrl(candidate.trim().split(/\s+/)[0] ?? ''));
  }
  if (lower === 'values') return value.split(';').some(isScriptUrl);
  return URL_ATTRIBUTES.has(lower) && isScriptUrl(value);
}

/** Input types whose `value` is not what the field shows: a checkbox's or radio's submitted value, a file's fake path. */
const VALUELESS_INPUT_TYPES = new Set(['checkbox', 'radio', 'file']);

type Attrs = Record<string, unknown>;

/**
 * One element's attributes as the renderer writes them: its recorded ones,
 * less inline handlers, script URLs and unsafe names, with its live state applied. What
 * markup can say is written as markup: a field's value (masked in a password
 * field), a checkbox's or option's state, the image the page chose from a
 * `srcset`, an open dialog. The rest becomes a `data-piwi-*` marker the frame
 * script applies (`restoreSnapshotState` in `#shared/snapshot-picker-extras`):
 * scroll offsets, a modal dialog, an open popover, the action's target, the
 * custom elements the page had defined.
 */
function renderedAttributes(
  tagUpper: string,
  attrs: Attrs,
  isTargetMark: (value: unknown) => boolean,
  frameOffset: FrameOffset,
) {
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(attrs)) {
    if (name.startsWith('__playwright')) continue;
    // Only the renderer writes a child frame's document: a page's own would bypass every rule here.
    const lower = name.toLowerCase();
    if (lower === FRAME_HTML_ATTR || lower === FRAME_URL_ATTR) continue;
    // Inline handlers and script URLs are noise for diagnosis and unsafe to re-emit.
    if (/^on[a-z]/i.test(name) || UNSAFE_NAME_RE.test(name)) continue;
    if (holdsScriptUrl(name, String(value))) continue;
    out.set(name, String(value));
  }
  const live = (name: string): string | undefined => {
    const value = attrs[name];
    return typeof value === 'string' ? value : undefined;
  };
  const setFlag = (name: string, on: boolean) => {
    if (on) out.set(name, '');
    else out.delete(name);
  };

  if (tagUpper === 'INPUT') {
    const type = (out.get('type') ?? '').toLowerCase();
    const value = live(LIVE.value);
    if (type === 'password') {
      const held = value ?? out.get('value');
      if (held !== undefined) out.set('value', held ? PASSWORD_MASK : '');
    } else if (value !== undefined && !VALUELESS_INPUT_TYPES.has(type)) {
      out.set('value', value);
    }
    const checked = live(LIVE.checked);
    if (checked !== undefined) setFlag('checked', checked === 'true');
  }
  const selected = live(LIVE.selected);
  if (tagUpper === 'OPTION' && selected !== undefined) setFlag('selected', selected === 'true');
  const currentSrc = live(LIVE.currentSrc);
  if (tagUpper === 'IMG' && currentSrc) {
    out.set('src', currentSrc);
    out.delete('srcset');
  }
  // A dialog's `open` attribute is not recorded, only whether it was open and how.
  const dialog = live(LIVE.dialogOpen);
  if (tagUpper === 'DIALOG' && dialog) {
    out.set('open', '');
    if (dialog === 'modal') out.set('data-piwi-modal', '');
  }
  if (live(LIVE.popoverOpen) === 'true') out.set('data-piwi-popover-open', '');
  const scrollTop = live(LIVE.scrollTop);
  if (scrollTop) out.set('data-piwi-scroll-top', scrollTop);
  const scrollLeft = live(LIVE.scrollLeft);
  if (scrollLeft) out.set('data-piwi-scroll-left', scrollLeft);
  if (isTargetMark(attrs[LIVE.target])) out.set('data-piwi-target', '');
  const customElements = live(LIVE.customElements);
  if (tagUpper === 'BODY' && customElements) out.set('data-piwi-custom-elements', customElements);
  // A canvas's pixels are not in the snapshot: its place in the page's viewport says what to crop from a screencast frame.
  const rect = tagUpper === 'CANVAS' && frameOffset ? recordedRect(attrs[LIVE.boundingRect]) : null;
  if (rect && frameOffset) {
    const { x, y } = frameOffset;
    const sides = [rect.left + x, rect.top + y, rect.right + x, rect.bottom + y];
    out.set(CANVAS_RECT_ATTR, sides.map((side) => Math.round(side * 100) / 100).join(','));
  }
  return out;
}

/** An attribute's value, double-quoted: its angle brackets escaped too, so no context the browser reads it in ends early. */
function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Where a node is written, as the browser parses it there: HTML markup, SVG or MathML markup (`foreign`, where a
 * `style` holds markup rather than raw text), or the text of an element whose content the browser reads as text.
 */
type Place = 'html' | 'foreign' | 'text';

/** HTML elements whose content the browser reads as text: their markup would be text, so their text alone is written. */
const TEXT_ELEMENTS = new Set(['TITLE', 'TEXTAREA', 'XMP', 'IFRAME', 'NOEMBED', 'NOFRAMES', 'NOSCRIPT']);

/** A doctype the renderer writes: a plain name (`html`); anything else is left out. */
const DOCTYPE_RE = /^[a-z]+$/i;

/**
 * Post-order node list of one snapshot's tree — the indexing space that
 * back-references point into. Ref nodes are neither descended nor indexed
 * (mirrors Playwright's snapshotNodes).
 */
function collectNodes(html: unknown): unknown[] {
  const nodes: unknown[] = [];
  const visit = (n: unknown) => {
    if (typeof n === 'string') {
      nodes.push(n);
    } else if (Array.isArray(n) && typeof n[0] === 'string') {
      for (let i = 2; i < n.length; i++) visit(n[i]);
      nodes.push(n);
    }
  };
  visit(html);
  return nodes;
}

/**
 * Render one named snapshot to an HTML string, resolving back-references
 * against the earlier snapshots of the same frame. With `childFrames`, each
 * iframe showing a frame the trace snapshotted holds that frame's snapshot of
 * the same moment (else its latest one before it), rendered the same way, under
 * the same budget, `MAX_FRAME_DEPTH` deep at most and never inside itself.
 * Returns null when the snapshot is missing, the tree is entirely unrenderable,
 * or the render costs more than its budget (`onTooLarge`).
 */
export function renderSnapshotHtml(
  snapshots: TraceFrameSnapshot[],
  snapshotName: string,
  options: RenderOptions = {},
): string | null {
  const { dropStyles = false, onUnresolved, onTooLarge, childFrames = false, onCanvas } = options;
  const target =
    snapshots.find((s) => s.snapshotName === snapshotName && s.isMainFrame !== false) ??
    snapshots.find((s) => s.snapshotName === snapshotName);
  if (!target || target.html === undefined) return null;

  // What the render has spent, child frames included: past any budget, it gives up.
  let nodes = 0;
  let references = 0;
  let chars = 0;
  const visit = () => {
    if (++nodes > MAX_RENDER_NODES) throw new RenderTooLarge();
  };
  const write = (piece: string): string => {
    chars += piece.length;
    if (chars > MAX_RENDER_CHARS) throw new RenderTooLarge();
    return piece;
  };

  // Each frame's snapshots in trace order, where each snapshot sits in the trace and in its frame's list, and the node
  // lists of the snapshots a render has read: built once, whatever number of child frames the render meets.
  const frameLists = new Map<string | undefined, TraceFrameSnapshot[]>();
  const tracePosition = new Map<TraceFrameSnapshot, number>();
  const framePosition = new Map<TraceFrameSnapshot, number>();
  snapshots.forEach((s, i) => {
    let list = frameLists.get(s.frameId);
    if (!list) frameLists.set(s.frameId, (list = []));
    tracePosition.set(s, i);
    framePosition.set(s, list.length);
    list.push(s);
  });
  const nodeLists = new Map<string | undefined, Map<number, unknown[]>>();

  /** A frame's snapshots that hold a page, in trace order, and the first of each name: what its iframes can show. */
  const shownOf = new Map<
    string,
    { list: TraceFrameSnapshot[]; byName: Map<string | undefined, TraceFrameSnapshot> }
  >();
  const shownSnapshots = (frameId: string) => {
    let shown = shownOf.get(frameId);
    if (!shown) {
      const list = (frameLists.get(frameId) ?? []).filter((s) => s.html !== undefined);
      const byName = new Map<string | undefined, TraceFrameSnapshot>();
      for (const s of list) if (!byName.has(s.snapshotName)) byName.set(s.snapshotName, s);
      shownOf.set(frameId, (shown = { list, byName }));
    }
    return shown;
  };

  /** The snapshot of the frame an iframe of `parent` shows: of the same moment, else its latest one before it. */
  const childSnapshotOf = (parent: TraceFrameSnapshot, src: unknown): TraceFrameSnapshot | null => {
    const frameId = childFrameId(src);
    if (!frameId) return null;
    const { list, byName } = shownSnapshots(frameId);
    const same = byName.get(parent.snapshotName);
    if (same) return same;
    // The last one recorded before the parent, found by halving.
    const parentAt = tracePosition.get(parent)!;
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (tracePosition.get(list[mid]!)! < parentAt) low = mid + 1;
      else high = mid;
    }
    return list[low - 1] ?? null;
  };

  /**
   * One frame's snapshot as a document; '' when it renders nothing. `ancestors` are the frames it is nested in, `offset`
   * where its viewport sits in the page's.
   */
  const renderFrame = (frame: TraceFrameSnapshot, ancestors: readonly string[], offset: FrameOffset): string => {
    const frameList = frameLists.get(frame.frameId)!;
    const frameIndex = framePosition.get(frame)!;

    const nodeListCache = nodeLists.get(frame.frameId) ?? new Map<number, unknown[]>();
    nodeLists.set(frame.frameId, nodeListCache);
    const nodesOf = (snapshotIndex: number): unknown[] => {
      let cached = nodeListCache.get(snapshotIndex);
      if (!cached) {
        cached = collectNodes(frameList[snapshotIndex]!.html);
        nodeListCache.set(snapshotIndex, cached);
      }
      return cached;
    };

    // 1.60 marks the action's target with its call id, later versions with an
    // empty value; an id of another action is a mark an earlier snapshot left.
    const isTargetMark = (value: unknown) => value === '' || (!!frame.callId && value === frame.callId);

    /**
     * The node a back-reference names, in the earlier snapshot's node space —
     * rendering continues in THAT snapshot's context, whose own refs go further
     * back. Null when it can't be resolved.
     */
    const deref = (ref: unknown[], snapshotIndex: number): { node: unknown; snapshotIndex: number } | null => {
      if (++references > MAX_RENDER_REFERENCES) throw new RenderTooLarge();
      const delta = typeof ref[0] === 'number' ? ref[0] : NaN;
      const nodeIndex = typeof ref[1] === 'number' ? ref[1] : NaN;
      const refSnapshotIndex = snapshotIndex - delta;
      if (!Number.isInteger(refSnapshotIndex) || refSnapshotIndex < 0 || refSnapshotIndex >= snapshotIndex) return null;
      const refNodes = nodesOf(refSnapshotIndex);
      if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= refNodes.length) return null;
      return { node: refNodes[nodeIndex], snapshotIndex: refSnapshotIndex };
    };

    /** The text a child node stands for, following back-references; null for an element. */
    const textOf = (n: unknown, snapshotIndex: number): string | null => {
      visit();
      if (typeof n === 'string') return n;
      if (!Array.isArray(n) || !Array.isArray(n[0])) return null;
      const ref = deref(n[0], snapshotIndex);
      if (!ref) onUnresolved?.();
      return ref ? textOf(ref.node, ref.snapshotIndex) : null;
    };

    /** The child frame an iframe shows, rendered as a document; null when there is none to render. */
    const childDocument = (attrs: Attrs): { html: string; url: string | undefined } | null => {
      if (!childFrames || ancestors.length + 1 >= MAX_FRAME_DEPTH) return null;
      const child = childSnapshotOf(frame, attrs.src);
      if (!child || !child.frameId || child.frameId === frame.frameId || ancestors.includes(child.frameId)) return null;
      if (++references > MAX_RENDER_REFERENCES) throw new RenderTooLarge();
      const at = offset ? recordedRect(attrs[LIVE.boundingRect]) : null;
      const childOffset = at && offset ? { x: offset.x + at.left, y: offset.y + at.top } : null;
      const html = renderFrame(child, [...ancestors, frame.frameId ?? ''], childOffset);
      const url = typeof child.frameUrl === 'string' && /^https?:/i.test(child.frameUrl) ? child.frameUrl : undefined;
      return html ? { html, url } : null;
    };

    /** A node written at `place`: a reference is written where it is named, whatever it was in its own snapshot. */
    const render = (n: unknown, snapshotIndex: number, place: Place): string => {
      visit();
      if (typeof n === 'string') return write(escapeText(n));
      if (!Array.isArray(n) || n.length === 0) return '';

      if (Array.isArray(n[0])) {
        const ref = deref(n[0], snapshotIndex);
        if (!ref) onUnresolved?.();
        return ref ? render(ref.node, ref.snapshotIndex, place) : write('<!-- [unresolved snapshot reference] -->');
      }

      // An element where the browser reads text would be text: it goes.
      if (place === 'text') return '';
      if (typeof n[0] !== 'string' || !n[0] || UNSAFE_NAME_RE.test(n[0])) return '';
      // HTML tags are recorded upper case, SVG ones as authored (`svg`, `script`).
      const tagUpper = (n[0] as string).toUpperCase();
      // `plaintext` would read the rest of the document, the frame's own script included, as text.
      const tag = tagUpper === 'PLAINTEXT' ? 'pre' : tagUpper.toLowerCase();
      const attrs: Attrs = n[1] && typeof n[1] === 'object' && !Array.isArray(n[1]) ? (n[1] as Attrs) : {};

      // A script is an empty marker — no `src`, no body — so nothing the page
      // shipped ever runs in the rendered frame. Playwright drops HTML scripts when
      // recording but keeps SVG ones, whose tag is lower case.
      if (tagUpper === 'SCRIPT') return write('<script></script>');
      if (tagUpper === 'LINK' && isResourceHint(attrs)) return '';

      // An adopted stylesheet (the document's or a shadow root's) is recorded as a
      // `template` holding its CSS, where it applies: written there as a `<style>`.
      const adopted = attrs[LIVE.styleSheet];
      if (tagUpper === 'TEMPLATE' && typeof adopted === 'string') {
        if (dropStyles) return write('<style></style>');
        return write(`<style>${place === 'html' ? rawStyleText(adopted) : escapeText(adopted)}</style>`);
      }

      const child = place === 'html' && tagUpper === 'IFRAME' ? childDocument(attrs) : null;
      let open = `<${tag}`;
      // A shadow root is recorded as a `template` first in its host; as a
      // declarative shadow root, the browser attaches it while parsing.
      if (tagUpper === 'TEMPLATE' && attrs[LIVE.shadowRoot] !== undefined) open += ' shadowrootmode="open"';
      if (tagUpper === 'CANVAS') onCanvas?.();
      for (const [name, value] of renderedAttributes(tagUpper, attrs, isTargetMark, offset)) {
        if (child && CHILD_FRAME_OWN_ATTRS.has(name.toLowerCase())) continue;
        open += ` ${name}="${escapeAttr(value)}"`;
      }
      if (child?.url) open += ` ${FRAME_URL_ATTR}="${escapeAttr(child.url)}"`;
      if (child) open += ` ${FRAME_HTML_ATTR}="${escapeAttr(child.html)}"`;
      let out = write(`${open}>`);
      if (VOID_ELEMENTS.has(tagUpper)) return out;

      const value = attrs[LIVE.value];
      if (tagUpper === 'TEXTAREA' && typeof value === 'string') {
        // The parser drops one newline right after `<textarea>`.
        return out + write(`${value.startsWith('\n') ? '\n' : ''}${escapeText(value)}</${tag}>`);
      }

      // `<style>` bodies are dropped only under the lean fallback; the tag stays
      // as a marker. An HTML `<style>` holds raw text, so its CSS is written as
      // is, anything else in it left out; inside SVG or MathML a `style` is parsed
      // as markup, whatever case it was recorded in, and stays escaped.
      if (dropStyles && tagUpper === 'STYLE') return out + write(`</${tag}>`);
      if (tagUpper === 'STYLE' && place === 'html') {
        for (let i = 2; i < n.length; i++) {
          const text = textOf(n[i], snapshotIndex);
          if (text !== null) out += write(rawStyleText(text));
        }
        return out + write(`</${tag}>`);
      }
      const inner: Place =
        place === 'foreign' || tagUpper === 'SVG' || tagUpper === 'MATH'
          ? 'foreign'
          : TEXT_ELEMENTS.has(tagUpper)
            ? 'text'
            : 'html';
      for (let i = 2; i < n.length; i++) out += render(n[i], snapshotIndex, inner);
      return out + write(`</${tag}>`);
    };

    const body = render(frame.html, frameIndex, 'html');
    if (!body) return '';
    const doctype = typeof frame.doctype === 'string' && DOCTYPE_RE.test(frame.doctype) ? frame.doctype : null;
    return (doctype ? `<!DOCTYPE ${doctype}>\n` : '') + body;
  };

  try {
    return renderFrame(target, [], onCanvas ? { x: 0, y: 0 } : null) || null;
  } catch (error) {
    if (error instanceof RenderTooLarge) onTooLarge?.();
    return null;
  }
}

const DATA_URI_RE = /\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const JWT_RE = /\beyJ[\w-]{10,}\.[\w-]{5,}\.[\w-]{5,}\b/g;
const LONG_HEX_RE = /\b[0-9a-f]{32,}\b/gi;

/**
 * Mask token-shaped strings (base64 data URIs, JWTs, long hex blobs) in any
 * user-visible text extracted from a trace. Single masking source of truth,
 * shared by the DOM snapshot, network headers/bodies and AI-context sections.
 */
export function maskSensitiveText(text: string): string {
  return text
    .replace(DATA_URI_RE, 'data:[masked]')
    .replace(JWT_RE, '[masked-token]')
    .replace(LONG_HEX_RE, '[masked-hex]');
}

// Stands in for a `data:` URI set aside while the text around it is masked. NUL
// never survives into rendered HTML or CSS, so a marker can't collide with text.
const SET_ASIDE_RE = /\u0000(\d+)\u0000/g;

/**
 * Set aside the `data:` URIs `keep` accepts behind markers, so masking (and a
 * cap) runs on the text around them and never inside one — a run of zero bytes
 * encodes as `AAAA…`, which the hex mask would shred. `restore` puts them back
 * and drops a marker the cap cut in half.
 */
function setAsideDataUris(text: string, keep: (uri: string) => boolean) {
  const kept: string[] = [];
  const marked = text.replace(DATA_URI_RE, (uri) => {
    if (!keep(uri)) return uri;
    kept.push(uri);
    return `\u0000${kept.length - 1}\u0000`;
  });
  const restore = (masked: string): string =>
    kept.length ? masked.replace(SET_ASIDE_RE, (_, i: string) => kept[Number(i)]!).replace(/\u0000\d*/g, '') : masked;
  return { marked, restore };
}

/**
 * Mask secrets in a CSS body destined for an inlined `<style>`, but leave
 * `data:` URIs alone — unlike {@link maskSensitiveText}. The picker deliberately
 * embeds fonts/images as base64 data URIs, so blanket data-URI masking would
 * wipe them out; token-shaped secrets (JWTs, long hex) are still scrubbed around
 * them. Run this AFTER assets are inlined so the fresh data URIs survive. Pure.
 */
export function maskCssText(css: string): string {
  const { marked, restore } = setAsideDataUris(css, () => true);
  return restore(marked.replace(JWT_RE, '[masked-token]').replace(LONG_HEX_RE, '[masked-hex]'));
}

// The largest inline `data:image/*` URI a rendered page keeps, and the most all
// of them may add up to — in characters.
const MAX_INLINE_IMAGE_CHARS = 200_000;
const INLINE_IMAGES_MAX_CHARS = 2_000_000;

/** Options for {@link sanitizeDomSnapshot}. */
export interface SanitizeOptions {
  /**
   * Keep inline `data:image/*` URIs — within `MAX_INLINE_IMAGE_CHARS` each and
   * `INLINE_IMAGES_MAX_CHARS` in all — for the rendered page views, where an
   * image is content rather than a blob of text. Every other `data:` URI and
   * token-shaped string is still masked, and kept images don't count against
   * the cap.
   */
  keepInlineImages?: boolean;
}

/** Options for a rendered page view: what to keep through sanitizing, and whether to render child frames. */
export interface SnapshotViewOptions extends SanitizeOptions {
  /** Render each child frame into the iframe that shows it (`RenderOptions.childFrames`). */
  childFrames?: boolean;
  /** Called for each canvas rendered, which then carries its place (`RenderOptions.onCanvas`). */
  onCanvas?: () => void;
}

/** A rendered snapshot after sanitizing. */
export interface SanitizedSnapshot {
  html: string;
  truncated: boolean;
  /**
   * Each child frame's address as recorded, in `childFrameUrls` order: the base its relative references resolve
   * against. Present only when masking changed one of them in the markup.
   */
  childFrameUrls?: (string | null)[];
}

/**
 * Mask token-shaped strings and cap the rendered HTML. Pure and unit-testable.
 * The renderer already masks password fields and drops inline handlers and
 * script bodies — this pass handles secrets baked into ordinary markup.
 */
export function sanitizeDomSnapshot(html: string, capChars: number, options: SanitizeOptions = {}): SanitizedSnapshot {
  const frameUrls = html.includes(FRAME_HTML_ATTR) ? childFrameUrls(html) : [];
  let budget = INLINE_IMAGES_MAX_CHARS;
  const { marked, restore } = setAsideDataUris(html, (uri) => {
    const keep =
      !!options.keepInlineImages &&
      /^data:image\//i.test(uri) &&
      uri.length <= MAX_INLINE_IMAGE_CHARS &&
      uri.length <= budget;
    if (keep) budget -= uri.length;
    return keep;
  });
  let out = maskSensitiveText(marked);
  let truncated = false;
  if (capChars > 0 && out.length > capChars) {
    out = cutRenderedMarkup(out, capChars) + '\n<!-- [truncated] -->';
    truncated = true;
  }
  const sanitized = restore(out);
  // The recorded addresses go beside the markup only when masking changed one of them.
  const masked = frameUrls.length ? childFrameUrls(sanitized) : [];
  const changed = masked.some((url, i) => url !== frameUrls[i]);
  return { html: sanitized, truncated, ...(changed ? { childFrameUrls: frameUrls } : {}) };
}

/**
 * HTML elements whose content the parser reads as text up to their end tag: a `<style>`, the `TEXT_ELEMENTS` and the
 * empty `<script>` the renderer leaves.
 */
const RAW_TEXT_ELEMENTS = new Set(['style', 'script', ...[...TEXT_ELEMENTS].map((name) => name.toLowerCase())]);

/** SVG elements whose content the parser reads as HTML (HTML integration points). */
const SVG_HTML_POINTS = new Set(['foreignobject', 'desc', 'title']);
/** MathML elements whose content the parser reads as HTML (text integration points; `annotation-xml` below). */
const MATH_HTML_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);
/** The `encoding` values that make a MathML `annotation-xml` an HTML integration point. */
const HTML_ENCODINGS = new Set(['text/html', 'application/xhtml+xml']);
/** HTML start tags that end the SVG or MathML content they appear in (`font` only with `color`, `face` or `size`). */
const FOREIGN_BREAKOUT_TAGS = new Set(
  'b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var'.split(
    ' ',
  ),
);
const FONT_BREAKOUT_ATTRIBUTES = ['color', 'face', 'size'];

const TAG_NAME_RE = /^<(\/?)([a-zA-Z][^\s/>]*)/;
/** One attribute of a start tag: its name, and its value, quoted or not. */
const ATTRIBUTE_RE = /\s([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** A start tag's attributes by lower-case name, read past its name: a name inside a quoted value is no attribute. */
function tagAttributes(tagText: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const nameEnd = TAG_NAME_RE.exec(tagText)?.[0].length ?? 0;
  for (const [, name, double, single, bare] of tagText.slice(nameEnd).matchAll(ATTRIBUTE_RE)) {
    attributes.set(name!.toLowerCase(), double ?? single ?? bare ?? '');
  }
  return attributes;
}

/**
 * An element the cut closes, and how the parser reads its content: as HTML (a `template`, an integration point) or as
 * SVG or MathML, where a script written after the cut would not run as one.
 */
interface CutContext {
  tag: string;
  content: 'html' | 'svg' | 'math';
}

/** The context a start tag opens inside `top` (the document's HTML without one), or null when it opens none tracked. */
function openedContext(tag: string, tagText: string, top: CutContext | undefined): CutContext | null {
  const content = top?.content ?? 'html';
  if (content === 'html') {
    if (tag === 'template') return { tag, content: 'html' };
    return tag === 'svg' || tag === 'math' ? { tag, content: tag } : null;
  }
  if (content === 'svg') {
    if (SVG_HTML_POINTS.has(tag)) return { tag, content: 'html' };
  } else if (MATH_HTML_POINTS.has(tag)) {
    return { tag, content: 'html' };
  } else if (tag === 'annotation-xml') {
    const encoding = (tagAttributes(tagText).get('encoding') ?? '').trim().toLowerCase();
    return { tag, content: HTML_ENCODINGS.has(encoding) ? 'html' : 'math' };
  } else if (tag === 'svg' && top?.tag === 'annotation-xml') {
    // An `svg` right inside an `annotation-xml` is SVG, its integration points too.
    return { tag, content: 'svg' };
  }
  // A nested element of the same name keeps the end tags paired.
  return tag === 'svg' || tag === 'math' ? { tag, content } : null;
}

/**
 * The renderer's markup cut to at most `capChars`, where the parser reads what follows as markup: never inside a tag,
 * a comment or a character reference, an open raw-text element closed (wherever the parser reads HTML, inside an SVG
 * or MathML integration point too), then every open `template`, `svg`, `math`, `annotation-xml` and integration point.
 * Markup appended after it (a frame document's scripts) is read as HTML and runs. Reads markup as the renderer writes
 * it: every non-void element closed, attribute values and text escaped. Each tag is read once; an end tag looks back
 * only past the SVG and MathML elements open above the nearest element that holds HTML, where the parser stops too. A
 * cap of 0 or less cuts it all.
 */
export function cutRenderedMarkup(html: string, capChars: number): string {
  if (capChars <= 0) return '';
  if (html.length <= capChars) return html;
  const open: CutContext[] = [];
  const openCount = new Map<string, number>();
  const push = (context: CutContext) => {
    open.push(context);
    openCount.set(context.tag, (openCount.get(context.tag) ?? 0) + 1);
  };
  const popTo = (length: number) => {
    while (open.length > length) {
      const { tag } = open.pop()!;
      openCount.set(tag, openCount.get(tag)! - 1);
    }
  };
  const close = (markup: string): string => {
    let out = markup;
    for (let at = open.length - 1; at >= 0; at--) out += `</${open[at]!.tag}>`;
    return out;
  };
  let i = 0;
  while (i < capChars) {
    const lt = html.indexOf('<', i);
    if (lt < 0 || lt >= capChars) return close(html.slice(0, textCut(html, i, capChars)));
    const comment = html.startsWith('<!--', lt);
    const end = comment ? html.indexOf('-->', lt + 4) : html.indexOf('>', lt + 1);
    const after = end < 0 ? -1 : end + (comment ? 3 : 1);
    if (after < 0 || after > capChars) return close(html.slice(0, lt));
    i = after;
    const name = comment ? null : TAG_NAME_RE.exec(html.slice(lt, Math.min(after, lt + 64)));
    if (!name) continue;
    const tag = name[2]!.toLowerCase();
    if (name[1]) {
      if (!openCount.get(tag)) continue;
      // A template's end tag closes the last template whatever is open in it; any other stops at what holds HTML.
      for (let at = open.length - 1; at >= 0; at--) {
        if (open[at]!.tag === tag) {
          popTo(at);
          break;
        }
        if (tag !== 'template' && open[at]!.content === 'html') break;
      }
      continue;
    }
    const top = open.at(-1);
    const content = top?.content ?? 'html';
    const tagText = tag === 'font' || tag === 'annotation-xml' ? html.slice(lt, after) : '';
    const breaksOut =
      FOREIGN_BREAKOUT_TAGS.has(tag) ||
      (tag === 'font' && FONT_BREAKOUT_ATTRIBUTES.some((attribute) => tagAttributes(tagText).has(attribute)));
    if (content !== 'html' && breaksOut) {
      // The parser closes the SVG or MathML elements up to the nearest that holds HTML, and reads this tag as HTML.
      while (open.length > 0 && open.at(-1)!.content !== 'html') popTo(open.length - 1);
      continue;
    }
    const opened = openedContext(tag, tagText, top);
    if (opened) {
      push(opened);
      continue;
    }
    // Inside SVG or MathML no element holds raw text, and the renderer escapes every text there.
    if (content !== 'html' || !RAW_TEXT_ELEMENTS.has(tag)) continue;
    const endTag = new RegExp(`</${tag}[\\s/>]`, 'gi');
    endTag.lastIndex = i;
    const found = endTag.exec(html);
    const textEnd = found ? found.index : html.length;
    const endTagEnd = found ? html.indexOf('>', textEnd) + 1 : 0;
    if (!found || endTagEnd <= 0 || endTagEnd > capChars) {
      const cut = tag === 'style' ? capChars : textCut(html, i, capChars);
      return close(`${html.slice(0, Math.min(cut, textEnd))}</${tag}>`);
    }
    i = endTagEnd;
  }
  return close(html.slice(0, capChars));
}

/** Where text from `start` is cut at `capChars`: before a character reference the cut would split. */
function textCut(html: string, start: number, capChars: number): number {
  const amp = html.lastIndexOf('&', capChars - 1);
  if (amp < start || amp <= capChars - 12) return capChars;
  const semi = html.indexOf(';', amp);
  return semi < 0 || semi >= capChars ? amp : capChars;
}

// One media feature real stylesheets split on: `(min-width: 700px)`, `(max-height: 40em)`.
const MEDIA_BOUND_RE = /^\(\s*(min|max)-(width|height)\s*:\s*([\d.]+)(px|r?em)?\s*\)$/;

/**
 * Whether one media query (no commas) can apply at `viewport`: `null` when it
 * uses anything beyond media types and min/max width/height bounds.
 */
function mediaQueryMatches(query: string, viewport: { width: number; height: number }): boolean | null {
  let q = query.trim().toLowerCase();
  const negate = q.startsWith('not ');
  q = q.replace(/^(not|only)\s+/, '');
  let matches = true;
  for (const part of q.split(/\s+and\s+/)) {
    if (part === 'screen' || part === 'all') continue;
    if (part === 'print' || part === 'speech') {
      matches = false;
      continue;
    }
    const bound = MEDIA_BOUND_RE.exec(part);
    if (!bound) return null;
    const px = Number(bound[3]) * (bound[4]?.endsWith('em') ? 16 : 1);
    const actual = bound[2] === 'width' ? viewport.width : viewport.height;
    if (bound[1] === 'min' ? actual < px : actual > px) matches = false;
  }
  return negate ? !matches : matches;
}

/**
 * Whether a stylesheet's `media` attribute can apply to a page rendered at
 * `viewport` — the rendered frame always has the recorded viewport's width, so
 * a sheet for another viewport never applies there. Reads media types and
 * min/max width/height bounds; a query it can't read counts as applying, as
 * does any query when the viewport is unknown. Pure.
 */
export function mediaMatchesViewport(media: string, viewport?: { width: number; height: number }): boolean {
  if (!viewport || !media.trim()) return true;
  return media.split(',').some((query) => mediaQueryMatches(query, viewport) ?? true);
}

/**
 * A `<link rel="stylesheet">` parsed out of rendered snapshot HTML: its original
 * `href` (the key a resource map is looked up by) and any `media` attribute.
 */
function parseStylesheetLink(tag: string): { href: string; media: string | null } | null {
  // rel may be quoted or bare and carry several tokens (`rel="preload stylesheet"`).
  if (!/\brel\s*=\s*("|')?[^"'>]*\bstylesheet\b/i.test(tag)) return null;
  const quoted = /\bhref\s*=\s*("|')(.*?)\1/i.exec(tag);
  const href = quoted ? quoted[2]! : (/\bhref\s*=\s*([^\s"'>]+)/i.exec(tag)?.[1] ?? null);
  if (!href) return null;
  const media = /\bmedia\s*=\s*("|')(.*?)\1/i.exec(tag)?.[2] ?? null;
  // The values as the browser reads them, their characters escaped by the renderer put back.
  return { href: unescapeAttr(href), media: media === null ? null : unescapeAttr(media) };
}

// A style element of rendered HTML, its text whole: CSS, raw, which may hold
// anything but its closing tag, and which a pattern for markup must pass over.
const STYLE_ELEMENT_RE = /<style(?=[\s/>])[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi;

/**
 * `html` with `edit` applied to its markup between its style elements, their
 * text kept as it is: out of a style, the renderer writes no `<` but a tag's,
 * so a pattern for tags reads each once.
 */
function editMarkup(html: string, edit: (markup: string) => string): string {
  let out = '';
  let last = 0;
  for (const style of html.matchAll(STYLE_ELEMENT_RE)) {
    out += edit(html.slice(last, style.index)) + style[0];
    last = style.index + style[0].length;
  }
  return out + edit(html.slice(last));
}

/** Every `<link rel="stylesheet">` in the HTML, unique by original `href`, with its `media`. Pure. */
export function collectStylesheetLinks(html: string): { href: string; media: string | null }[] {
  const out: { href: string; media: string | null }[] = [];
  const seen = new Set<string>();
  editMarkup(html, (markup) => {
    for (const m of markup.matchAll(/<link\b[^>]*>/gi)) {
      const link = parseStylesheetLink(m[0]);
      if (link && !seen.has(link.href)) {
        seen.add(link.href);
        out.push(link);
      }
    }
    return markup;
  });
  return out;
}

/**
 * Replace external `<link rel="stylesheet">` elements whose CSS we have with an
 * inline `<style>`, so the snapshot renders styled inside the opaque-origin
 * picker iframe — where the original href (pointing at the long-gone test
 * server) can never load. `cssByHref` is keyed by each link's ORIGINAL href
 * attribute; links with no entry are left untouched (their href might still
 * resolve, and a broken link is no worse than before). `<style>` bodies are raw
 * text to the HTML parser, so a stray `</style` in the CSS is defanged here.
 *
 * The caller is responsible for scrubbing secrets from the CSS first (see
 * `maskCssText`): masking must run BEFORE any `url(...)` assets are embedded, or
 * it would shred the base64 data URIs it can't tell from real tokens.
 *
 * Inlining stops once `maxTotalChars` of CSS has been emitted; the remaining
 * links stay as-is rather than emit a half sheet. A `{ value }` budget is
 * spent in place, so several documents share it. Pure and unit-testable.
 */
export function inlineStylesheets(
  html: string,
  cssByHref: Record<string, string>,
  maxTotalChars: number | { value: number } = 8_000_000,
): string {
  if (!html || Object.keys(cssByHref).length === 0) return html;
  const budget = typeof maxTotalChars === 'number' ? { value: maxTotalChars } : maxTotalChars;
  return editMarkup(html, (markup) =>
    markup.replace(/<link\b[^>]*>/gi, (tag) => {
      const link = parseStylesheetLink(tag);
      if (!link) return tag;
      const css = cssByHref[link.href];
      if (typeof css !== 'string' || css.length === 0 || css.length > budget.value) return tag;
      budget.value -= css.length;
      const media = link.media ? ` media="${escapeAttr(link.media)}"` : '';
      return `<style${media}>${rawStyleText(css)}</style>`;
    }),
  );
}

/**
 * Every `url(...)` target in a CSS body worth resolving — quotes stripped, and
 * already-inline (`data:`) / in-document (`#id`) refs skipped — with how many
 * times the CSS uses it: each use embeds its own copy. Pure; the caller
 * resolves each against the stylesheet's own URL.
 */
export function collectCssUrls(css: string): Map<string, number> {
  const uses = new Map<string, number>();
  for (const url of cssUrls(css)) {
    const raw = url.target.trim();
    // Skip already-inline data: URIs and in-document refs (`#blur` filters).
    // One addressed by a fragment is resolved without it (`font.eot?#iefix`),
    // and an SVG one is left as it is (`assetDataUri`).
    if (!raw || raw.startsWith('data:') || raw.startsWith('#')) continue;
    uses.set(raw, (uses.get(raw) ?? 0) + 1);
  }
  return uses;
}

/**
 * Rewrite every `url(...)` whose target appears in `replacements` (keyed by the
 * raw target) to the replacement, double-quoted. Used to swap external asset
 * refs for `data:` URIs so fonts / background images render offline. Targets
 * with no replacement are left untouched. Pure.
 */
export function inlineCssUrls(css: string, replacements: Record<string, string>): string {
  if (!css || Object.keys(replacements).length === 0) return css;
  return replaceCssUrls(css, (url) => {
    const repl = replacements[url.target.trim()];
    return repl ? `url("${repl}")` : null;
  });
}

// The `src` of an `<img>` start tag as the renderer writes it (double-quoted).
// Quoted values are skipped whole, so a `>` inside one never ends the tag early.
const IMG_SRC_RE = /(<img(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?\ssrc=")([^"]*)(")/gi;

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Every `<img src>` URL in rendered snapshot HTML (`data:` URIs skipped), with
 * how many images use it — each use embeds its own copy. Pure.
 */
export function collectImageSources(html: string): Map<string, number> {
  const uses = new Map<string, number>();
  editMarkup(html, (markup) => {
    for (const m of markup.matchAll(IMG_SRC_RE)) {
      const src = unescapeAttr(m[2]!).trim();
      if (src && !/^data:/i.test(src)) uses.set(src, (uses.get(src) ?? 0) + 1);
    }
    return markup;
  });
  return uses;
}

/**
 * Point every `<img src>` whose URL appears in `replacements` at its
 * replacement — a `data:` URI of the image captured in the trace. Others are
 * left untouched. Pure.
 */
export function inlineImageSources(html: string, replacements: Record<string, string>): string {
  if (!html || Object.keys(replacements).length === 0) return html;
  return editMarkup(html, (markup) =>
    markup.replace(IMG_SRC_RE, (full, open: string, value: string, close: string) => {
      const repl = replacements[unescapeAttr(value).trim()];
      return repl ? `${open}${escapeAttr(repl)}${close}` : full;
    }),
  );
}

/** The two representations a case can be viewed as: trace-derived DOM or the ARIA tree. */
export type DomSnapshotSource = 'dom' | 'aria';

export interface DomSnapshotResult {
  status: 'ok' | 'no-trace' | 'no-snapshot';
  html?: string;
  truncated?: boolean;
  /** Which snapshot was rendered (e.g. `before@call@12`). */
  snapshotName?: string;
  /**
   * The rendered snapshot is the failure-time one, the one rendered when no
   * other moment is asked for: the page the reporter read its page state from.
   */
  atFailure?: boolean;
  /** The failing action the snapshot belongs to, when identified. */
  action?: string;
  /** The recorded page viewport, for proportion-preserving scaled rendering. */
  viewport?: { width: number; height: number };
  /**
   * The rendered frame's document URL, the base for resolving `<link href>` when inlining stylesheets: unmasked, so
   * it is for the inliner alone, and `withoutFrameUrls` drops it before a result is served.
   */
  frameUrl?: string;
  /**
   * Each child frame's address as recorded (`SanitizedSnapshot.childFrameUrls`), the base its references resolve
   * against: unmasked, so it is for the inliner alone, and `withoutFrameUrls` drops it before a result is served.
   */
  childFrameUrls?: (string | null)[];
  /**
   * The archive entry of the screencast frame of the rendered page nearest its moment, when the page holds a canvas
   * whose place was recorded: what `withCanvasScreencast` draws the canvases from.
   */
  screencastFrame?: string;
  /** Which representation `html` is — the trace DOM (`dom`) or the ARIA tree (`aria`). */
  source?: DomSnapshotSource;
  /**
   * Which representations exist for this case, so the UI can offer a toggle
   * (e.g. view the ARIA tree even when a trace was uploaded).
   */
  availableSources?: DomSnapshotSource[];
}

/** One action's snapshot moment: the page before it ran, at its input, or after it. */
export interface SnapshotMoment {
  callId: string;
  /** Before the action, at its input, or after it. */
  phase: 'before' | 'action' | 'after';
  /** Render this moment's snapshot or none: never the failure-time page in its place. */
  exact?: boolean;
}

/** Longest `callId` a snapshot request may name. */
const MAX_CALL_ID_CHARS = 200;

/**
 * The snapshot moment a request names with `callId` and `phase` query
 * parameters (`exact=1`: that moment or none), or undefined when it names none
 * (or a malformed one). A moment asked for exactly that the query cannot name
 * names no action, so it renders none rather than the failure-time page.
 */
export function snapshotMomentFromQuery(query: Record<string, unknown>): SnapshotMoment | undefined {
  const { callId, phase } = query;
  const exact = query.exact === '1' || query.exact === 'true';
  const named = typeof callId === 'string' && !!callId && callId.length <= MAX_CALL_ID_CHARS;
  if (!named || (phase !== 'before' && phase !== 'action' && phase !== 'after')) {
    return exact ? { callId: '', phase: 'after', exact: true } : undefined;
  }
  return exact ? { callId, phase, exact: true } : { callId, phase };
}

/**
 * Where the mouse was when a snapshot was taken, in viewport pixels: the point
 * of the last pointer action on the snapshot's page up to that moment — its
 * own action included, unless the snapshot is from before it. An action's page
 * is the one its snapshots were taken on, the only place a 1.63 trace records
 * it. Null when nothing had moved the mouse yet.
 */
export function pointerAt(
  data: Pick<ParsedTraceData, 'actions' | 'frameSnapshots'>,
  snapshot: TraceFrameSnapshot,
): { x: number; y: number } | null {
  const moment = frameSnapshotMoment(snapshot);
  if (!moment) return null;
  const { callId, phase } = moment;
  const own = capturingAction(data.actions, callId);
  const index = own ? data.actions.indexOf(own) : -1;
  if (index < 0) return null;
  const pageOf = (a: TraceAction) => a.pageId ?? data.frameSnapshots.find((s) => s.callId === a.callId)?.pageId;
  for (let i = phase === 'before' ? index - 1 : index; i >= 0; i--) {
    const action = data.actions[i]!;
    if (!action.point) continue;
    const page = pageOf(action);
    if (!snapshot.pageId || !page || page === snapshot.pageId) return action.point;
  }
  return null;
}

/**
 * Render one named snapshot and sanitize it within `capChars`: full fidelity
 * first (inline `<style>` kept), and, when keeping styles blows the cap and
 * would cut the real `<body>` away, lean (inline CSS dropped), which reliably
 * fits and keeps the whole DOM; lean too when the styled render costs more
 * than its budget. With `childFrames`, a page that fits neither way with its
 * child frames is rendered again without them: the page comes first. Null when
 * the snapshot does not render, or costs more than its budget lean too
 * (`onTooLarge`). `onUnresolved` hears each back-reference the list cannot
 * resolve.
 */
export function renderSanitizedSnapshot(
  snapshots: TraceFrameSnapshot[],
  snapshotName: string,
  capChars: number,
  options: SnapshotViewOptions = {},
  onUnresolved?: () => void,
  onTooLarge?: () => void,
): SanitizedSnapshot | null {
  if (!options.childFrames)
    return renderStyledOrLean(snapshots, snapshotName, capChars, options, onUnresolved, onTooLarge);
  let framesTooLarge = false;
  const framed = renderStyledOrLean(snapshots, snapshotName, capChars, options, onUnresolved, () => {
    framesTooLarge = true;
  });
  if (framed && !framed.truncated) return framed;
  if (!framed && !framesTooLarge) return null;
  const unframed = { ...options, childFrames: false };
  return renderStyledOrLean(snapshots, snapshotName, capChars, unframed, onUnresolved, onTooLarge);
}

/** `renderSanitizedSnapshot` for one choice of child frames: styled, else lean. */
function renderStyledOrLean(
  snapshots: TraceFrameSnapshot[],
  snapshotName: string,
  capChars: number,
  options: SnapshotViewOptions,
  onUnresolved?: () => void,
  onTooLarge?: () => void,
): SanitizedSnapshot | null {
  let tooLarge = false;
  const { childFrames, onCanvas } = options;
  const styled = renderSnapshotHtml(snapshots, snapshotName, {
    onUnresolved,
    onTooLarge: () => (tooLarge = true),
    childFrames,
    onCanvas,
  });
  if (!styled && !tooLarge) return null;
  const result = styled ? sanitizeDomSnapshot(styled, capChars, options) : null;
  if (result && !result.truncated) return result;
  const lean = renderSnapshotHtml(snapshots, snapshotName, {
    dropStyles: true,
    onUnresolved,
    onTooLarge,
    childFrames,
    onCanvas,
  });
  return lean ? sanitizeDomSnapshot(lean, capChars, options) : result;
}

/** A snapshot result as it is served: without its frames' recorded addresses, which hold what masking hid. */
export function withoutFrameUrls(result: DomSnapshotResult): DomSnapshotResult {
  if (result.frameUrl === undefined && !result.childFrameUrls) return result;
  const { frameUrl: _page, childFrameUrls: _children, ...rest } = result;
  return rest;
}

/**
 * Pick and render the failure-time DOM from parsed trace data: the failing
 * action's after-snapshot (the page when the error was raised, the moment the
 * failure screenshot and the failing aria tree show), falling back to the
 * snapshot an older trace names on the action itself, then its before-snapshot. A runner action (`Test.*`) records
 * none, so the page-side action it drove stands in, in the same order. Finally
 * the frame's last recorded snapshot (final page state). `at` names one
 * action's snapshot to render first — the DOM beside a screenshot of the same
 * moment; with `exact`, that one or none. With `canvases`, each canvas carries its place, and a page holding one names
 * the screencast frame to draw it from (`screencastFrame`).
 */
export function extractDomSnapshot(
  data: ParsedTraceData,
  capChars: number,
  options: Omit<SnapshotViewOptions, 'onCanvas'> & { canvases?: boolean } = {},
  at?: SnapshotMoment,
): DomSnapshotResult {
  if (data.frameSnapshots.length === 0) return { status: 'no-snapshot' };

  const fa = data.failingAction;
  const pageAction = pageActionOf(data, fa);
  const named = at?.callId ? capturingAction(data.actions, at.callId) : undefined;
  // A moment of a runner step is any of the step's calls': the trace model lists it so.
  const momentOf = (phase: SnapshotMoment['phase']) =>
    at?.callId
      ? momentSnapshotName(
          data.frameSnapshots,
          [...new Set([named?.callId ?? at.callId, ...snapshotCallIds(data.actions, at.callId)])],
          phase,
        )
      : undefined;
  const failureCandidates = [
    fa?.afterSnapshot,
    fa?.snapshotName,
    fa?.beforeSnapshot,
    pageAction?.afterSnapshot,
    pageAction?.snapshotName,
    pageAction?.beforeSnapshot,
  ].filter((name): name is string => !!name);
  // Final fallback: the last main-frame snapshot in the trace.
  const mains = data.frameSnapshots.filter((s) => s.isMainFrame !== false && s.snapshotName);
  const last = mains[mains.length - 1];
  if (last?.snapshotName && !failureCandidates.includes(last.snapshotName)) failureCandidates.push(last.snapshotName);
  const failureName = failureCandidates.find((name) => data.frameSnapshots.some((s) => s.snapshotName === name));
  const asked =
    at?.phase === 'before'
      ? (named?.beforeSnapshot ?? momentOf('before'))
      : at?.phase === 'action'
        ? momentOf('action')
        : (named?.afterSnapshot ?? named?.snapshotName ?? momentOf('after'));
  const fallback = at?.exact ? [] : failureCandidates;
  const candidates = asked ? [asked, ...fallback] : fallback;

  const { canvases, ...view } = options;
  let canvas = false;
  const onCanvas = canvases ? () => (canvas = true) : undefined;
  for (const name of candidates) {
    canvas = false;
    const result = renderSanitizedSnapshot(data.frameSnapshots, name, capChars, { ...view, onCanvas });
    if (!result) continue;
    // The viewport of the snapshot we rendered (main frame preferred, mirroring
    // renderSnapshotHtml) so the client can render it at its true proportions.
    const rendered =
      data.frameSnapshots.find((s) => s.snapshotName === name && s.isMainFrame !== false) ??
      data.frameSnapshots.find((s) => s.snapshotName === name);
    // Where the mouse was, for the frame script to mark it and what it hovered.
    const pointer = rendered ? pointerAt(data, rendered) : null;
    const html = pointer
      ? result.html.replace(/<html\b/i, `<html data-piwi-pointer="${pointer.x},${pointer.y}"`)
      : result.html;
    const screencastFrame = rendered && canvas ? nearestScreencastFrame(data.screencastFrames, rendered) : null;
    return {
      status: 'ok',
      html,
      truncated: result.truncated,
      snapshotName: name,
      atFailure: name === failureName,
      action: fa?.apiName,
      viewport: rendered?.viewport,
      frameUrl: rendered?.frameUrl,
      ...(result.childFrameUrls ? { childFrameUrls: result.childFrameUrls } : {}),
      ...(screencastFrame ? { screencastFrame } : {}),
    };
  }
  return { status: 'no-snapshot' };
}

/**
 * The screencast frame of a snapshot's page nearest the moment it was taken, by its archive entry: the image a canvas
 * of that page is drawn from, chosen as Playwright's trace viewer chooses it. The snapshot's wall-clock time is matched
 * with each frame's swap time when it has one and the page's first frame has one too, else its monotonic time with each
 * frame's; of two frames as near, the later one in the trace. Null when the snapshot names no page or no time, or the
 * trace holds no frame of that page.
 */
export function nearestScreencastFrame(
  frames: readonly TraceScreencastFrame[],
  snapshot: Pick<TraceFrameSnapshot, 'pageId' | 'timestamp' | 'wallTime'>,
): string | null {
  const { pageId } = snapshot;
  if (!pageId) return null;
  const ofPage = frames.filter((frame) => frame.pageId === pageId);
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const byWallTime = finite(snapshot.wallTime) && finite(ofPage[0]?.frameSwapWallTime);
  const at = byWallTime ? snapshot.wallTime : snapshot.timestamp;
  if (!finite(at)) return null;
  let nearest: TraceScreencastFrame | null = null;
  let distance = Infinity;
  for (const frame of ofPage) {
    const time = byWallTime ? frame.frameSwapWallTime : frame.timestamp;
    if (!finite(time) || Math.abs(time - at) > distance) continue;
    nearest = frame;
    distance = Math.abs(time - at);
  }
  return nearest?.file ?? null;
}

/** The longest screencast image a rendered page carries, as a `data:` URI. */
export const MAX_SCREENCAST_URI_CHARS = 3_000_000;

/**
 * A rendered page with the screencast frame its canvases are drawn from (`screencastFrame`, read by the caller as a
 * `data:` URI) and the viewport that frame shows, on `<html>` (`data-piwi-screencast`, `data-piwi-viewport`), for the
 * frame script to crop each canvas from (`drawSnapshotCanvases`). Returned as is without an image, a viewport, or with
 * an image longer than `MAX_SCREENCAST_URI_CHARS`.
 */
export function withCanvasScreencast(result: DomSnapshotResult, dataUri: string | null): DomSnapshotResult {
  const { width, height } = result.viewport ?? {};
  if (result.status !== 'ok' || !result.html || !dataUri || dataUri.length > MAX_SCREENCAST_URI_CHARS) return result;
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUri)) return result;
  if (!(typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0)) return result;
  const attrs = `data-piwi-screencast="${dataUri}" data-piwi-viewport="${Math.round(width)}x${Math.round(height)}"`;
  return { ...result, html: result.html.replace(/<html\b/i, `<html ${attrs}`) };
}

/**
 * The failure-time snapshot with what the page was doing at test end, as the
 * reporter read it into its page state (focus, hover, a text selection,
 * indeterminate checkboxes), handed to the frame script as JSON on `<html>`
 * (`data-piwi-page-state`): element paths only, which the script resolves in
 * the rendered page. Any other snapshot, the ARIA view, or a page state
 * without them is returned as is.
 */
export function withPageInteraction(result: DomSnapshotResult, pageState: unknown): DomSnapshotResult {
  if (result.status !== 'ok' || !result.html || !result.atFailure || result.source === 'aria') return result;
  const { focus, hover, selection, indeterminate } = sanitizePageInteraction(pageState);
  const forFrame = {
    ...(focus ? { focus: { path: focus.element.path, visible: focus.visible } } : {}),
    ...(hover ? { hover: hover.path } : {}),
    ...(selection ? { selection: { start: selection.start, end: selection.end } } : {}),
    ...(indeterminate ? { indeterminate: indeterminate.map((box) => box.path) } : {}),
  };
  if (Object.keys(forFrame).length === 0) return result;
  const attr = `data-piwi-page-state="${escapeAttr(JSON.stringify(forFrame))}"`;
  return { ...result, html: result.html.replace(/<html\b/i, `<html ${attr}`) };
}

/**
 * The AI context's section of the failure-time DOM, from text whose child frames are written inside their iframes
 * (`childFramesAsText`): the server's and the demo's alike.
 */
export function domSnapshotSectionMarkdown(html: string, snapshotName?: string, truncated = false): string {
  const origin = snapshotName ? ` (trace snapshot \`${snapshotName}\`)` : '';
  return `## DOM Snapshot (failure time, from trace)\nSanitized HTML of the page as Playwright recorded it around the failing action${origin} — field values as typed, password fields masked, handlers and script bodies removed, each frame's page written inside its \`<iframe>\`; \`data-piwi-target\` marks the element the action targeted:\n\`\`\`html\n${html}${truncated ? '\n[truncated]' : ''}\n\`\`\``;
}
