/**
 * The child frames of a rendered DOM snapshot, as the renderer hands them on. Playwright records each frame of a page
 * on its own; `renderSnapshotHtml` renders a child frame's snapshot into the `<iframe>` that shows it, as the child's
 * document in `data-piwi-frame-html` and its address in `data-piwi-frame-url`. The renderer alone writes them: it drops
 * a page's own. The server inlines each child's stylesheets and images there (`inlineSnapshotAssets`), and the frame's
 * document builder writes each child as the iframe's `srcdoc` once the page's network references are stripped
 * (`expandSnapshotFrames`). Node-free: the server, the demo and the browser read them alike.
 */

/** The attribute holding a child frame's rendered document. */
export const FRAME_HTML_ATTR = 'data-piwi-frame-html';
/**
 * The attribute holding a child frame's address, the base its relative references resolve against: only an `http` or
 * `https` one. A child without it (`about:srcdoc`, `about:blank`) resolves against its parent's, as the browser does.
 */
export const FRAME_URL_ATTR = 'data-piwi-frame-url';

/** One child frame: its iframe's other attributes, its document and its address. */
export interface ChildFrame {
  /** The iframe's other attributes, as written (each with its leading space). */
  attrs: string;
  html: string;
  url: string | null;
}

/** What a child frame's own document decides: never kept from the page on an iframe that shows one. */
export const CHILD_FRAME_OWN_ATTRS: ReadonlySet<string> = new Set(['src', 'srcdoc', 'sandbox', 'allow']);

// A style element of rendered HTML, its text whole: CSS, raw, which may hold anything but its closing tag.
const STYLE_ELEMENT_RE = /<style(?=[\s/>])[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi;
// An iframe's start tag. Every attribute value is written escaped, so none holds a `>`.
const FRAME_TAG_RE = /<iframe(?=[\s/>])([^>]*)>/gi;
// One attribute of a start tag the renderer wrote, read where the one before it ended: a name, which holds no space,
// quote, `<`, `>`, `/` or `=`, then its double-quoted value, which holds no quote.
const ATTR_RE = /\s+([^\s"'<>/=]+)(?:="([^"]*)")?/y;

function decodeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** A value written as a double-quoted attribute's. */
export function encodeFrameAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** `html` with `edit` applied to its markup between its style elements, their text kept as it is. */
function outsideStyles(html: string, edit: (markup: string) => string): string {
  let out = '';
  let last = 0;
  for (const style of html.matchAll(STYLE_ELEMENT_RE)) {
    out += edit(html.slice(last, style.index)) + style[0];
    last = style.index + style[0].length;
  }
  return out + edit(html.slice(last));
}

/**
 * The child frame an iframe's attributes hold, read attribute by attribute, so a value never reads as a name; null
 * unless they are all as the renderer writes them and one holds a document.
 */
function readChildFrame(attrs: string): ChildFrame | null {
  let html: string | null = null;
  let url: string | null = null;
  let rest = '';
  let end = 0;
  ATTR_RE.lastIndex = 0;
  for (let m = ATTR_RE.exec(attrs); m; m = ATTR_RE.exec(attrs)) {
    end = ATTR_RE.lastIndex;
    const name = m[1]!.toLowerCase();
    if (name === FRAME_HTML_ATTR) html = decodeAttr(m[2] ?? '');
    else if (name === FRAME_URL_ATTR) url = decodeAttr(m[2] ?? '');
    else if (!CHILD_FRAME_OWN_ATTRS.has(name)) rest += m[0];
  }
  return html !== null && end === attrs.length ? { attrs: rest, html, url } : null;
}

/**
 * `html` with the start tag of each child frame (an iframe holding a `data-piwi-frame-html` attribute, outside style
 * elements) replaced by what `write` returns for it, in document order. Pure.
 */
export function replaceChildFrames(html: string, write: (frame: ChildFrame, index: number) => string): string {
  let index = 0;
  return outsideStyles(html, (markup) =>
    markup.replace(FRAME_TAG_RE, (full, attrs: string) => {
      const frame = readChildFrame(attrs);
      return frame ? write(frame, index++) : full;
    }),
  );
}

/** The child frames of `html`, in document order. Pure. */
export function childFrames(html: string): ChildFrame[] {
  const frames: ChildFrame[] = [];
  replaceChildFrames(html, (frame) => {
    frames.push(frame);
    return '';
  });
  return frames;
}

/**
 * The address of every child frame of `html`, its own frames' after it (document order, each frame before the frames
 * it holds), null for one without an address. Read before a pass rewrites the markup's text, the list names each frame
 * the pass leaves, in the same order. Pure.
 */
export function childFrameUrls(html: string): (string | null)[] {
  const urls: (string | null)[] = [];
  for (const frame of childFrames(html)) urls.push(frame.url, ...childFrameUrls(frame.html));
  return urls;
}

/** A child frame's start tag as the renderer writes it, holding `html` and `url`. */
export function childFrameTag(frame: ChildFrame): string {
  const url = frame.url === null ? '' : ` ${FRAME_URL_ATTR}="${encodeFrameAttr(frame.url)}"`;
  return `<iframe${frame.attrs}${url} ${FRAME_HTML_ATTR}="${encodeFrameAttr(frame.html)}">`;
}

/**
 * `html` for a reader of its text, such as a language model: each child frame's document written inside the iframe
 * that shows it, its own frames the same way, and its address as the iframe's `src`, so the page reads as one. Not a
 * document a browser shows. Pure.
 */
export function childFramesAsText(html: string): string {
  return replaceChildFrames(html, (frame) => {
    const src = frame.url === null ? '' : ` src="${encodeFrameAttr(frame.url)}"`;
    return `<iframe${frame.attrs}${src}>${childFramesAsText(frame.html)}`;
  });
}
