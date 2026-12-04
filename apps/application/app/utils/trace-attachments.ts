/**
 * The attachments the trace view shows under an action: the ones it made and the ones made by the actions it holds
 * (an assertion's `Attach` steps), each with the execution's stored file of the same name (the nth attachment of a
 * name in the trace is the nth stored file of that name), else the body the trace keeps, and the expected, actual and
 * diff images of a screenshot assertion as one comparison.
 */
import type { AttachmentInfo, TraceActionAttachment, TraceModelAction } from '~~/types/api';
import { isImageFile } from '~/utils/text-format';

/** The largest text attachment previewed in place; a larger one opens on its own. */
export const TEXT_PREVIEW_BYTES = 64 * 1024;

/** An attachment an action made, with how many of the same name the trace's earlier actions made. */
export interface ActionAttachment extends TraceActionAttachment {
  nth: number;
}

/** Where an attachment's body opens: the execution's stored file, else the trace's own copy. */
export interface AttachmentBody {
  url: string;
  /** Where its text is read to show in place: refused past `TEXT_PREVIEW_BYTES` when its size is not known. */
  textUrl: string;
  /** Its identity among the attachments shown: `f:<file id>`, or `t:<name>#<nth>:<sha1>` for the trace's copy. */
  key: string;
  /** Its size in bytes; null when only the trace knows it. */
  size: number | null;
  /** Whether it is the execution's stored file. */
  stored: boolean;
}

export interface ShownAttachment {
  name: string;
  contentType: string;
  /** Its body; null for one neither the execution nor the trace keeps. */
  body: AttachmentBody | null;
  /** How it previews in place: as an image, as text, or not at all. */
  preview: 'image' | 'text' | null;
}

/**
 * The URLs of an attachment's body: of a stored file, and of a body the trace keeps, refused past `limit` bytes when one
 * is given (none where it serves none).
 */
export interface AttachmentUrls {
  file: (file: AttachmentInfo) => string;
  trace: (sha1: string, limit?: number) => string | null;
}

/** The images a screenshot assertion attached: what it expected, what it got and where they differ. */
export interface ImageComparison {
  /** The name the images share (`cart` for `cart-expected.png`). */
  name: string;
  expected: ShownAttachment;
  actual: ShownAttachment;
  diff: ShownAttachment | null;
}

export type AttachmentEntry =
  | { kind: 'file'; attachment: ShownAttachment }
  | { kind: 'comparison'; comparison: ImageComparison };

/** The attachments an action made, then those of the actions under it, in the model's order. */
export function actionAttachments(actions: readonly TraceModelAction[], id: string): ActionAttachment[] {
  const under = new Map<string, TraceModelAction[]>();
  const counted = new Map<string, number>();
  const numbered = new Map<string, ActionAttachment[]>();
  for (const action of actions) {
    numbered.set(
      action.id,
      (action.attachments ?? []).map((attachment) => {
        const nth = counted.get(attachment.name) ?? 0;
        counted.set(attachment.name, nth + 1);
        return { ...attachment, nth };
      }),
    );
    if (!action.parentId) continue;
    const siblings = under.get(action.parentId);
    if (siblings) siblings.push(action);
    else under.set(action.parentId, [action]);
  }
  const made: ActionAttachment[] = [];
  const seen = new Set<string>();
  const visit = (action: TraceModelAction | undefined): void => {
    if (!action || seen.has(action.id)) return;
    seen.add(action.id);
    made.push(...(numbered.get(action.id) ?? []));
    for (const child of under.get(action.id) ?? []) visit(child);
  };
  visit(actions.find((a) => a.id === id));
  return made;
}

/** The images a trace's body shows as: the raster types its route serves as images. */
const TRACE_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function previewOf(
  attachment: TraceActionAttachment,
  file: AttachmentInfo | null,
  body: AttachmentBody | null,
): ShownAttachment['preview'] {
  if (!body) return null;
  const type = attachment.contentType.split(';')[0]!.trim().toLowerCase();
  const image = file
    ? type.startsWith('image/') && type !== 'image/svg+xml' && isImageFile(file.path, file.contentType)
    : TRACE_IMAGE_TYPES.has(type);
  if (image) return 'image';
  const text = type.startsWith('text/') || type === 'application/json' || type.endsWith('+json');
  // A body the trace keeps has no size known here: its text URL refuses one too long to show.
  return text && (body.size === null ? !body.stored : body.size <= TEXT_PREVIEW_BYTES) ? 'text' : null;
}

const COMPARED = /^(.+)-(expected|actual|diff)(\.[a-z0-9]+)?$/i;

/**
 * What the Attachments tab lists: each attachment with its stored file and its preview, the images a screenshot
 * assertion attached as one comparison, at the place of the first of them.
 */
export function attachmentEntries(
  made: readonly ActionAttachment[],
  files: readonly AttachmentInfo[],
  urls: AttachmentUrls,
): AttachmentEntry[] {
  const shown = made.map(({ nth, sha1, ...attachment }): ShownAttachment => {
    const named = files.filter((f) => f.name === attachment.name).sort((a, b) => a.id - b.id);
    const file = named[nth] ?? null;
    const traced = !file && sha1 ? urls.trace(sha1) : null;
    const stored = file ? urls.file(file) : null;
    const body: AttachmentBody | null = file
      ? { url: stored!, textUrl: stored!, key: `f:${file.id}`, size: file.size ?? null, stored: true }
      : traced
        ? {
            url: traced,
            textUrl: urls.trace(sha1!, TEXT_PREVIEW_BYTES) ?? traced,
            key: `t:${attachment.name}#${nth}:${sha1}`,
            size: null,
            stored: false,
          }
        : null;
    return { ...attachment, body, preview: previewOf(attachment, file, body) };
  });
  const groups = new Map<string, Partial<Record<'expected' | 'actual' | 'diff', ShownAttachment>>>();
  for (const attachment of shown) {
    const match = attachment.preview === 'image' ? COMPARED.exec(attachment.name) : null;
    if (!match) continue;
    const key = match[1]!;
    const group = groups.get(key) ?? {};
    group[match[2]!.toLowerCase() as 'expected' | 'actual' | 'diff'] ??= attachment;
    groups.set(key, group);
  }
  const entries: AttachmentEntry[] = [];
  const placed = new Set<string>();
  for (const attachment of shown) {
    const key = attachment.preview === 'image' ? COMPARED.exec(attachment.name)?.[1] : undefined;
    const group = key ? groups.get(key) : undefined;
    if (key && group?.expected && group.actual) {
      if (placed.has(key)) continue;
      placed.add(key);
      const { expected, actual, diff } = group;
      entries.push({ kind: 'comparison', comparison: { name: key, expected, actual, diff: diff ?? null } });
      continue;
    }
    entries.push({ kind: 'file', attachment });
  }
  return entries;
}
