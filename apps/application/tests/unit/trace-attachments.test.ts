import { describe, expect, it } from 'vitest';
import type { AttachmentInfo, TraceModelAction } from '../../types/api';
import { actionAttachments, attachmentEntries, TEXT_PREVIEW_BYTES } from '../../app/utils/trace-attachments';

const action = (id: string, parentId?: string, names: string[] = []): TraceModelAction => ({
  id,
  parentId,
  kind: 'step',
  title: id,
  start: 0,
  has: { log: false, stack: false, dom: [], aria: [], screen: [] },
  ...(names.length ? { attachments: names.map((name) => ({ name, contentType: 'image/png' })) } : {}),
});

/** Attachments each the first of its name in the trace. */
const first = (made: Array<{ name: string; contentType: string }>) => made.map((a) => ({ ...a, nth: 0 }));

/** Where a stored file and a body the trace keeps open. */
const URLS = {
  file: (f: AttachmentInfo) => `/files/${f.id}`,
  trace: (sha1: string, limit?: number) => `/trace/${sha1}${limit === undefined ? '' : `?limit=${limit}`}`,
};
const SHA1 = 'c3b0c04f6922bcd08e18859670facf5fd71a6b6b';

let nextId = 1;
const file = (name: string, contentType: string, size: number | null = 100): AttachmentInfo => ({
  id: nextId++,
  name,
  contentType,
  path: `project-1/run-1/7/${name}`,
  size,
});

describe('the attachments shown under an action', () => {
  it('reads those the action made, then those of the actions under it, at any depth', () => {
    const actions = [
      action('step', undefined, ['notes']),
      action('expect', 'step'),
      action('attach-1', 'expect', ['cart-expected.png']),
      action('attach-2', 'expect', ['cart-actual.png']),
      action('other', undefined, ['elsewhere']),
    ];
    expect(actionAttachments(actions, 'step').map((a) => a.name)).toEqual([
      'notes',
      'cart-expected.png',
      'cart-actual.png',
    ]);
    expect(actionAttachments(actions, 'attach-2').map((a) => a.name)).toEqual(['cart-actual.png']);
    expect(actionAttachments(actions, 'missing')).toEqual([]);
  });

  it('pairs the nth attachment of a name in the trace with the nth stored file of that name', () => {
    const actions = [
      action('first', undefined, ['state']),
      action('second', undefined, ['state']),
      action('third', 'second', ['state']),
    ];
    const files = [file('state', 'image/png'), file('other', 'image/png'), file('state', 'image/png')];
    const shownFile = (id: string) =>
      attachmentEntries(actionAttachments(actions, id), files, URLS).map((e) =>
        e.kind === 'file' ? (e.attachment.body?.key ?? null) : null,
      );
    expect(shownFile('first')).toEqual([`f:${files[0]!.id}`]);
    expect(shownFile('second')).toEqual([`f:${files[2]!.id}`, null]);
    expect(shownFile('third')).toEqual([null]);
  });

  it('pairs each with its stored file, and previews images and short texts only', () => {
    const made = [
      { name: 'shot', contentType: 'image/png' },
      { name: 'notes', contentType: 'text/plain' },
      { name: 'big', contentType: 'application/json' },
      { name: 'drawing', contentType: 'image/svg+xml' },
      { name: 'archive', contentType: 'application/zip' },
      { name: 'kept in the trace', contentType: 'text/plain' },
    ];
    const files = [
      file('shot', 'image/png'),
      file('notes', 'text/plain'),
      file('big', 'application/json', TEXT_PREVIEW_BYTES + 1),
      file('drawing', 'image/svg+xml'),
      file('archive', 'application/zip'),
    ];
    const entries = attachmentEntries(first(made), files, URLS);
    expect(entries.map((e) => (e.kind === 'file' ? [e.attachment.name, e.attachment.preview] : null))).toEqual([
      ['shot', 'image'],
      ['notes', 'text'],
      ['big', null],
      ['drawing', null],
      ['archive', null],
      ['kept in the trace', null],
    ]);
    expect(entries[5]).toMatchObject({ kind: 'file', attachment: { body: null } });
  });

  it('opens one the execution did not keep from the trace, an image and a text in place, where the source serves it', () => {
    const made = [
      { name: 'shot', contentType: 'image/png', sha1: SHA1 },
      { name: 'notes', contentType: 'text/plain', sha1: SHA1 },
      { name: 'drawing', contentType: 'image/svg+xml', sha1: SHA1 },
      { name: 'stored', contentType: 'text/plain', sha1: SHA1 },
    ];
    const entries = attachmentEntries(first(made), [file('stored', 'text/plain')], URLS);
    const trace = (name: string) => ({
      url: `/trace/${SHA1}`,
      textUrl: `/trace/${SHA1}?limit=${TEXT_PREVIEW_BYTES}`,
      key: `t:${name}#0:${SHA1}`,
      size: null,
      stored: false,
    });
    expect(entries.map((e) => (e.kind === 'file' ? [e.attachment.preview, e.attachment.body] : null))).toEqual([
      ['image', trace('shot')],
      ['text', trace('notes')],
      [null, trace('drawing')],
      ['text', expect.objectContaining({ stored: true })],
    ]);
    const none = attachmentEntries(first(made), [], { ...URLS, trace: () => null });
    expect(none.map((e) => (e.kind === 'file' ? e.attachment.body : undefined))).toEqual([null, null, null, null]);
  });

  it('shows the images of a screenshot assertion as one comparison, where the first of them was', () => {
    const made = [
      { name: 'before', contentType: 'text/plain' },
      { name: 'cart-actual.png', contentType: 'image/png' },
      { name: 'cart-expected.png', contentType: 'image/png' },
      { name: 'cart-diff.png', contentType: 'image/png' },
      { name: 'header-expected.png', contentType: 'image/png' },
    ];
    const files = made.map((m) => file(m.name, m.contentType));
    const entries = attachmentEntries(first(made), files, URLS);
    expect(entries.map((e) => e.kind)).toEqual(['file', 'comparison', 'file']);
    const compared = entries[1]!.kind === 'comparison' ? entries[1]!.comparison : null;
    expect(compared?.name).toBe('cart');
    expect([compared?.expected.name, compared?.actual.name, compared?.diff?.name]).toEqual([
      'cart-expected.png',
      'cart-actual.png',
      'cart-diff.png',
    ]);
    // An expected image with nothing to compare it with stays a file of its own.
    expect(entries[2]).toMatchObject({ kind: 'file', attachment: { name: 'header-expected.png' } });
  });

  it('compares only images it can show: an expected image the execution did not keep stays a file', () => {
    const made = [
      { name: 'cart-expected.png', contentType: 'image/png' },
      { name: 'cart-actual.png', contentType: 'image/png' },
    ];
    const entries = attachmentEntries(first(made), [file('cart-actual.png', 'image/png')], URLS);
    expect(entries.map((e) => e.kind)).toEqual(['file', 'file']);
  });
});
