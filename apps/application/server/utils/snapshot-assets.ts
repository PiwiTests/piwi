/**
 * A rendered snapshot's captured resources inlined into it: its external stylesheets, their fonts and images, and its
 * images, as `data:` URIs, so the page renders in an opaque-origin frame with nothing fetched. Node-free, so the
 * browser inlines a local trace's or the demo's snapshot the way the server inlines a stored one.
 */
import type { TraceResource } from './trace-events';
import {
  collectStylesheetLinks,
  inlineStylesheets,
  collectCssUrls,
  inlineCssUrls,
  collectImageSources,
  inlineImageSources,
  mediaMatchesViewport,
  maskCssText,
  type DomSnapshotResult,
  withoutFrameUrls,
} from './dom-snapshot-render';
import { bytesToBase64 } from './trace-insights';
import { childFrames, childFrameTag, replaceChildFrames } from '#shared/snapshot-frames';

// Budgets — a broken app can ship huge bundles, and base64 inflates by a third,
// so cap both the text and the embedded binary.
const MAX_STYLESHEET_BYTES = 4_000_000; // per external stylesheet
const INLINE_ASSET_BUDGET = 2_500_000; // total raw bytes embedded as data: URIs across the snapshot
const MAX_ASSET_BYTES = 512_000; // per font/image
const INLINE_STYLES_MAX_CHARS = 8_000_000; // ceiling on total inlined CSS text (incl. data: URIs), child frames included

/** File-extension → MIME fallback when the trace didn't record a usable Content-Type. */
const EXT_MIME: Record<string, string> = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
};

/**
 * Resolve a `<link href>` / CSS `url(...)` (possibly relative) against a base URL, as the browser requests it: its
 * fragment left out, as a trace's resources and a live worker's name them.
 */
function resolveResourceUrl(href: string, base: string | undefined): string | null {
  try {
    const url = new URL(href, base);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/**
 * The MIME type to stamp on a `data:` URI for a captured asset: the recorded
 * Content-Type when it's a real type, else inferred from the stored file's or
 * the reference's extension. Null when nothing plausible is known — the caller
 * then leaves the reference alone rather than emit a mis-typed data URI.
 */
function assetMimeType(res: TraceResource, ref: string): string | null {
  const recorded = res.mimeType?.split(';')[0]?.trim();
  if (recorded && recorded.includes('/') && !/x-unknown|octet-stream/i.test(recorded)) return recorded;
  const ext = (
    /\.([a-z0-9]+)(?:[?#]|$)/i.exec(res.sha1)?.[1] ?? /\.([a-z0-9]+)(?:[?#]|$)/i.exec(ref)?.[1]
  )?.toLowerCase();
  return (ext && EXT_MIME[ext]) || null;
}

/**
 * Where a snapshot's captured resources come from: the resource each URL names, and its bytes, decoded (null when it
 * is gone or unreadable). A stored trace reads them from the project's resource pool, a live snapshot from the run's
 * resources the live view holds in memory.
 */
export interface SnapshotAssets {
  byUrl: Map<string, TraceResource>;
  read(resource: TraceResource): Promise<Uint8Array | null>;
}

/**
 * A snapshot's captured resources, the binary and CSS budgets its frames share, and each stylesheet read once for all
 * of them (by its absolute URL; null for one that is not inlined).
 */
interface AssetSource {
  urlToRes: Map<string, TraceResource>;
  read: SnapshotAssets['read'];
  budget: { value: number };
  cssBudget: { value: number };
  sheets: Map<string, string | null>;
  /** Each child frame's address as recorded (`DomSnapshotResult.childFrameUrls`), and the next one to read. */
  frameUrls: (string | null)[];
  nextFrame: number;
}

/**
 * A captured asset (font, image) as a base64 `data:` URI, charged to the shared
 * budget once per use — every use embeds its own copy. `ref` resolves against
 * `baseUrl`, then looks up the stored body. Null when the trace didn't capture
 * it, its type is unknown, it is too large for what's left of the budget, or it
 * can't be read.
 */
async function assetDataUri(
  ref: string,
  baseUrl: string | undefined,
  assets: AssetSource,
  uses = 1,
): Promise<string | null> {
  const abs = resolveResourceUrl(ref, baseUrl);
  const res = (abs ? assets.urlToRes.get(abs) : undefined) ?? assets.urlToRes.get(ref);
  if (!res) return null;
  const mime = assetMimeType(res, ref);
  // A `data:` URI can't carry the fragment that names an element of an SVG (`sprite.svg#icon`).
  if (!mime || (ref.includes('#') && /svg/i.test(mime))) return null;
  const bytes = await assets.read(res);
  const cost = (bytes?.length ?? 0) * uses;
  if (!bytes || bytes.length === 0 || bytes.length > MAX_ASSET_BYTES || cost > assets.budget.value) return null;
  assets.budget.value -= cost;
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

/**
 * Embed a stylesheet's own `url(...)` assets (fonts, background images) as
 * base64 `data:` URIs so they render in the offline, opaque-origin iframe. Each
 * ref resolves against the stylesheet's URL (not the document's). Returns the
 * CSS with resolvable refs rewritten; the rest untouched.
 */
async function inlineCssAssets(css: string, styleBaseUrl: string, assets: AssetSource): Promise<string> {
  if (assets.budget.value <= 0) return css;
  const replacements: Record<string, string> = {};
  for (const [ref, uses] of collectCssUrls(css)) {
    if (assets.budget.value <= 0) break;
    const dataUri = await assetDataUri(ref, styleBaseUrl, assets, uses);
    if (dataUri) replacements[ref] = dataUri;
  }
  return Object.keys(replacements).length ? inlineCssUrls(css, replacements) : css;
}

/**
 * Embed every `<img src>` the trace captured as a `data:` URI, resolved against
 * the frame's URL, so the page's images render in the offline iframe. Images
 * the trace lacks keep their `src`.
 */
async function inlineImages(html: string, frameUrl: string | undefined, assets: AssetSource): Promise<string> {
  const replacements: Record<string, string> = {};
  for (const [src, uses] of collectImageSources(html)) {
    if (assets.budget.value <= 0) break;
    const dataUri = await assetDataUri(src, frameUrl, assets, uses);
    if (dataUri) replacements[src] = dataUri;
  }
  return inlineImageSources(html, replacements);
}

/**
 * Inline the snapshot's external stylesheets, then its images, from its captured
 * resources. Each reference maps → absolute URL (via the frame's base) → the
 * resource it names (`assets.byUrl`) → its bytes (`assets.read`). Stylesheets go
 * first, so their fonts and backgrounds take the shared budget before images
 * do. Each child frame the snapshot holds (`#shared/snapshot-frames`) is inlined
 * the same way after its parent, against its own address. Purely additive: any
 * missing piece leaves that `<link>` or `<img>` untouched.
 */
export async function inlineSnapshotAssets(
  result: DomSnapshotResult,
  snapshotAssets: SnapshotAssets,
): Promise<DomSnapshotResult> {
  if (result.status !== 'ok' || !result.html) return withoutFrameUrls(result);
  const urlToRes = snapshotAssets.byUrl;
  if (urlToRes.size === 0) return withoutFrameUrls(result);
  const assets: AssetSource = {
    urlToRes,
    read: snapshotAssets.read,
    budget: { value: INLINE_ASSET_BUDGET },
    cssBudget: { value: INLINE_STYLES_MAX_CHARS },
    sheets: new Map(),
    frameUrls: result.childFrameUrls ?? [],
    nextFrame: 0,
  };
  const html = await inlineDocumentAssets(result.html, result.frameUrl, result.viewport, assets);
  return withoutFrameUrls(html === result.html ? result : { ...result, html });
}

/**
 * A stylesheet's text with its own `url()` assets embedded, then its token-shaped secrets masked — masking last leaves
 * the fresh base64 data URIs (and this sheet's content-hashed filenames) intact. Null when the trace lacks it or it is
 * too large.
 */
async function readStylesheet(href: string, abs: string | null, assets: AssetSource): Promise<string | null> {
  const res = (abs ? assets.urlToRes.get(abs) : undefined) ?? assets.urlToRes.get(href);
  if (!res) return null;
  const bytes = await assets.read(res);
  if (!bytes || bytes.length === 0 || bytes.length > MAX_STYLESHEET_BYTES) return null;
  return maskCssText(await inlineCssAssets(new TextDecoder().decode(bytes), abs ?? href, assets));
}

/** One frame's document with its stylesheets, its images and its child frames' inlined. */
async function inlineDocumentAssets(
  html: string,
  frameUrl: string | undefined,
  viewport: DomSnapshotResult['viewport'],
  assets: AssetSource,
): Promise<string> {
  const cssByHref: Record<string, string> = {};
  for (const { href, media } of collectStylesheetLinks(html)) {
    // A sheet for another viewport never applies in the frame, which renders at
    // the recorded one.
    if (media && !mediaMatchesViewport(media, viewport)) continue;
    const abs = resolveResourceUrl(href, frameUrl);
    const key = abs ?? href;
    if (!assets.sheets.has(key)) assets.sheets.set(key, await readStylesheet(href, abs, assets));
    const css = assets.sheets.get(key);
    if (css) cssByHref[href] = css;
  }
  const styled = inlineStylesheets(html, cssByHref, assets.cssBudget);
  const withImages = await inlineImages(styled, frameUrl, assets);
  const frames = childFrames(withImages);
  if (frames.length === 0) return withImages;
  // A child frame's own media queries read its size, which the snapshot does not record: every sheet applies there.
  const inlined: string[] = [];
  for (const frame of frames) {
    // The address as recorded: the markup's may hold a masked segment.
    const recorded = assets.frameUrls.length > 0 ? assets.frameUrls[assets.nextFrame++] : undefined;
    const url = recorded === undefined ? frame.url : recorded;
    inlined.push(await inlineDocumentAssets(frame.html, url ?? frameUrl, undefined, assets));
  }
  return replaceChildFrames(withImages, (frame, i) => childFrameTag({ ...frame, html: inlined[i]! }));
}
