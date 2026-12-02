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
/** The attribute holding a child frame's address, the base its relative references resolve against. */
export const FRAME_URL_ATTR = 'data-piwi-frame-url';

/** One child frame: its element's name and other attributes, its document and its address. */
export interface ChildFrame {
  /** `iframe` or `frame`, as written. */
  name: string;
  /** The element's other attributes, as written (each with its leading space). */
  attrs: string;
  html: string;
  url: string | null;
}

// A style element of rendered HTML, its text whole: CSS, raw, which may hold anything but its closing tag.
const STYLE_ELEMENT_RE = /<style(?=[\s/>])[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi;
// A frame's start tag. Every attribute value is written escaped, so none holds a `>`.
const FRAME_TAG_RE = /<(iframe|frame)(?=[\s/>])([^>]*)>/gi;
const HTML_ATTR_RE = /\sdata-piwi-frame-html="([^"]*)"/i;
const URL_ATTR_RE = /\sdata-piwi-frame-url="([^"]*)"/i;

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
 * `html` with the start tag of each child frame (one with a `data-piwi-frame-html` attribute, outside style elements)
 * replaced by what `write` returns for it, in document order. Pure.
 */
export function replaceChildFrames(html: string, write: (frame: ChildFrame, index: number) => string): string {
  let index = 0;
  return outsideStyles(html, (markup) =>
    markup.replace(FRAME_TAG_RE, (full, name: string, attrs: string) => {
      const doc = HTML_ATTR_RE.exec(attrs);
      if (!doc) return full;
      const url = URL_ATTR_RE.exec(attrs);
      const rest = attrs.replace(HTML_ATTR_RE, '').replace(URL_ATTR_RE, '');
      return write({ name, attrs: rest, html: decodeAttr(doc[1]!), url: url ? decodeAttr(url[1]!) : null }, index++);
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

/** A child frame's start tag as the renderer writes it, holding `html` and `url`. */
export function childFrameTag(frame: ChildFrame): string {
  const url = frame.url === null ? '' : ` ${FRAME_URL_ATTR}="${encodeFrameAttr(frame.url)}"`;
  return `<${frame.name}${frame.attrs}${url} ${FRAME_HTML_ATTR}="${encodeFrameAttr(frame.html)}">`;
}
