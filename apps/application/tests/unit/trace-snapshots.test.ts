import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { openTempDb } from './temp-db';
import { registerPoolFiles } from './trace-pool-rows';

// In-memory storage so the whole trace-snapshot path (ZIP read → parse → entry
// read → aria conversion) runs without disk. `vi.hoisted` shares the map.
const { storageFiles, storageReads, holder } = vi.hoisted(() => ({
  storageFiles: new Map<string, Buffer>(),
  storageReads: [] as string[],
  holder: { db: null as unknown },
}));
vi.mock('../../server/database', () => ({ getDatabase: async () => holder.db }));
vi.mock('../../server/storage', () => ({
  getStorage: () => ({
    readFile: async (path: string) => {
      storageReads.push(path);
      const bytes = storageFiles.get(path);
      if (!bytes) throw new Error(`ENOENT: ${path}`);
      return bytes;
    },
    fileSize: async (path: string) => storageFiles.get(path)?.length ?? null,
  }),
}));

import {
  getTraceCallStackFromBlob,
  getTraceSnapshotsFromBlob,
  getTraceSnapshotResourceFromBlob,
  getTraceFallbackAriaTextFromBlob,
  getTraceNetworkFromBlob,
  getTraceNetworkBodyFromBlob,
  loadTraceEvidenceStreams,
} from '~~/server/utils/trace-evidence';
import { buildCompressedZip, buildZip } from '~~/server/utils/trace-zip';
import { sha1Hex } from '~~/server/utils/trace-insights';

let close: () => Promise<void>;
beforeAll(async () => {
  const temp = await openTempDb();
  holder.db = temp.db;
  close = temp.close;
  await registerPoolFiles(temp.db, 1, ['abc.json', 'small.json', 'big.json', 'upload.bin']);
});
afterAll(() => close());

const ariaBefore = JSON.stringify([{ role: 'dialog', name: 'Pay', children: [{ role: 'button', name: 'Confirm' }] }]);
const ariaAfter = JSON.stringify([
  { role: 'dialog', name: 'Pay', children: [{ role: 'button', name: 'Confirm', disabled: true }] },
]);

/** A slim trace ZIP: two actions (the second failing), each with before/after aria + screen snapshots. */
function buildSnapshotTrace(): Buffer {
  const events = [
    { type: 'before', callId: 'c1', startTime: 100, class: 'Frame', method: 'goto', pageId: 'p1' },
    { type: 'aria-snapshot', callId: 'c1', phase: 'before', file: 'aria/c1-before.json' },
    { type: 'screenshot', callId: 'c1', phase: 'before', file: 'screenshots/c1-before.png' },
    { type: 'after', callId: 'c1', endTime: 200 },
    { type: 'before', callId: 'c2', startTime: 300, class: 'Frame', method: 'click', pageId: 'p1' },
    { type: 'aria-snapshot', callId: 'c2', phase: 'before', file: 'aria/c2-before.json' },
    { type: 'screenshot', callId: 'c2', phase: 'before', file: 'screenshots/c2-before.png' },
    { type: 'aria-snapshot', callId: 'c2', phase: 'after', file: 'aria/c2-after.json' },
    { type: 'after', callId: 'c2', endTime: 1800, error: { message: 'Timeout 1500ms exceeded.' } },
  ];
  const traceText = events.map((e) => JSON.stringify(e)).join('\n');
  return buildZip([
    { name: 'trace.trace', data: Buffer.from(traceText, 'utf8') },
    { name: 'aria/c1-before.json', data: Buffer.from(JSON.stringify([{ role: 'document' }]), 'utf8') },
    { name: 'aria/c2-before.json', data: Buffer.from(ariaBefore, 'utf8') },
    { name: 'aria/c2-after.json', data: Buffer.from(ariaAfter, 'utf8') },
    { name: 'screenshots/c1-before.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
    { name: 'screenshots/c2-before.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]) },
  ]);
}

const BLOB = 'project-1/blobs/snap.zip';

beforeEach(() => {
  storageFiles.clear();
  storageReads.length = 0;
  storageFiles.set(BLOB, buildSnapshotTrace());
});

describe('getTraceSnapshotsFromBlob', () => {
  test('lists per-action aria/screen availability, marks the failing step, and diffs before→failure', async () => {
    const res = await getTraceSnapshotsFromBlob(BLOB);
    expect(res.status).toBe('ok');
    expect(res.failingCallId).toBe('c2');
    expect(res.hasAria).toBe(true);
    expect(res.hasScreen).toBe(true);
    expect(res.steps).toHaveLength(2);

    const [s1, s2] = res.steps;
    expect(s1).toMatchObject({
      callId: 'c1',
      failed: false,
      aria: { before: true, after: false },
      screen: { before: true, after: false },
    });
    expect(s2).toMatchObject({
      callId: 'c2',
      failed: true,
      aria: { before: true, after: true },
      screen: { before: true, after: false },
    });

    // The failing action's dialog button flips to disabled between before and after.
    expect(res.pageDiff?.summary.changed).toBe(1);
    expect(res.pageDiff?.hunks[0]).toMatchObject({ role: 'button', name: 'Confirm' });

    // The failing step's aria tree (after phase preferred) — the page at the failure.
    expect(res.failingAriaText).toBe(['- dialog "Pay"', '  - button "Confirm" [disabled]'].join('\n'));
  });

  test('reports no-trace for a missing blob and no-snapshots when nothing was recorded', async () => {
    expect((await getTraceSnapshotsFromBlob('nope.zip')).status).toBe('no-trace');

    const plain = buildZip([
      { name: 'trace.trace', data: Buffer.from(JSON.stringify({ type: 'before', callId: 'x', startTime: 1 }), 'utf8') },
    ]);
    storageFiles.set('plain.zip', plain);
    expect((await getTraceSnapshotsFromBlob('plain.zip')).status).toBe('no-snapshots');
  });
});

describe('getTraceSnapshotResourceFromBlob', () => {
  test('serves the aria JSON and the PNG for a phase, addressed by callId', async () => {
    const aria = await getTraceSnapshotResourceFromBlob(BLOB, 'c2', 'aria', 'before');
    expect(aria?.contentType).toBe('application/json');
    expect(aria!.bytes.toString('utf8')).toBe(ariaBefore);

    const png = await getTraceSnapshotResourceFromBlob(BLOB, 'c1', 'screen', 'before');
    expect(png?.contentType).toBe('image/png');
    expect([...png!.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('returns null for a phase that was not captured or an unknown callId', async () => {
    expect(await getTraceSnapshotResourceFromBlob(BLOB, 'c1', 'screen', 'after')).toBeNull();
    expect(await getTraceSnapshotResourceFromBlob(BLOB, 'ghost', 'aria', 'before')).toBeNull();
  });
});

// The views of one failed execution read the same trace at once; a
// content-addressed blob is read from storage once and shared.
describe('shared trace loads', () => {
  const hashed = (n: number) => `project-1/blobs/${String(n).repeat(64).slice(0, 64)}.zip`;
  const blobReads = (path: string) => storageReads.filter((p) => p === path).length;

  test('concurrent views of a content-addressed blob read it once', async () => {
    const path = hashed(1);
    storageFiles.set(path, buildSnapshotTrace());

    const [snapshots, png, aria, network] = await Promise.all([
      getTraceSnapshotsFromBlob(path),
      getTraceSnapshotResourceFromBlob(path, 'c1', 'screen', 'before'),
      getTraceSnapshotResourceFromBlob(path, 'c2', 'aria', 'after'),
      getTraceNetworkFromBlob(path),
    ]);
    expect(snapshots.failingCallId).toBe('c2');
    expect([...png!.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(aria!.bytes.toString('utf8')).toBe(ariaAfter);
    expect(network.status).not.toBe('no-trace');

    // A later view reuses the loaded trace and still reads its snapshots.
    const later = await getTraceSnapshotResourceFromBlob(path, 'c2', 'aria', 'before');
    expect(later!.bytes.toString('utf8')).toBe(ariaBefore);
    expect(blobReads(path)).toBe(1);
  });

  test('a failed read is not kept: the next view reads storage again', async () => {
    const path = hashed(2);
    expect((await getTraceSnapshotsFromBlob(path)).status).toBe('no-trace');

    storageFiles.set(path, buildSnapshotTrace());
    expect((await getTraceSnapshotsFromBlob(path)).status).toBe('ok');
    expect(blobReads(path)).toBe(2);
  });

  test('a hash in capitals names a content-addressed blob too', async () => {
    const path = `project-1/blobs/${'AB'.repeat(32)}.zip`;
    storageFiles.set(path, buildSnapshotTrace());
    await getTraceSnapshotsFromBlob(path);
    await getTraceNetworkFromBlob(path);
    expect(blobReads(path)).toBe(1);
  });

  test('ingestion reads the trace afresh and leaves nothing for the views', async () => {
    const path = hashed(3);
    storageFiles.set(path, buildSnapshotTrace());

    expect((await loadTraceEvidenceStreams(path))?.parsed?.failingAction?.callId).toBe('c2');
    expect(await getTraceFallbackAriaTextFromBlob(path)).toBe(['- dialog "Pay"', '  - button "Confirm"'].join('\n'));
    expect(blobReads(path)).toBe(2);

    await getTraceSnapshotsFromBlob(path);
    await getTraceSnapshotsFromBlob(path);
    expect(blobReads(path)).toBe(3);
  });

  test('a manifest that could not be read is read again by the next view', async () => {
    const path = hashed(4);
    const response = { status: 200, content: { _sha1: 'abc', mimeType: 'application/json' } };
    const network = {
      type: 'resource-snapshot',
      snapshot: { request: { method: 'GET', url: 'http://shop/api' }, response },
    };
    storageFiles.set(
      path,
      buildZip([
        {
          name: 'trace.trace',
          data: Buffer.from(JSON.stringify({ type: 'before', callId: 'x', startTime: 1 }), 'utf8'),
        },
        { name: 'trace.network', data: Buffer.from(JSON.stringify(network), 'utf8') },
      ]),
    );
    // The pool stores the body under its extension; only the manifest names that spelling.
    storageFiles.set('project-1/trace-resources/abc.json', Buffer.from('{"ok":true}', 'utf8'));

    expect((await getTraceNetworkBodyFromBlob(path, 'abc')).status).toBe('not-found');
    storageFiles.set(
      path.replace(/\.zip$/, '.manifest.json'),
      Buffer.from(JSON.stringify({ resources: ['abc.json'] })),
    );
    expect((await getTraceNetworkBodyFromBlob(path, 'abc')).status).not.toBe('not-found');
    expect(blobReads(path)).toBe(1);
  });

  test('a path that is not content-addressed is read for every view', async () => {
    await getTraceSnapshotsFromBlob(BLOB);
    await getTraceSnapshotsFromBlob(BLOB);
    expect(blobReads(BLOB)).toBe(2);
  });
});

describe('getTraceFallbackAriaTextFromBlob', () => {
  test("renders the failing action's before-phase aria tree as text", async () => {
    const text = await getTraceFallbackAriaTextFromBlob(BLOB);
    expect(text).toBe(['- dialog "Pay"', '  - button "Confirm"'].join('\n'));
  });
});

// An assertion failure keys the error to a runner step that carries no snapshot,
// while the page mutation lives on the preceding click. The diff must still find
// it by walking back from the failure page to the last page that differs.
describe('getTraceSnapshotsFromBlob — assertion failure (mutation on a prior step)', () => {
  const loaded = JSON.stringify([
    {
      role: 'dialog',
      name: 'Pay',
      children: [
        { role: 'button', name: 'Pay now' },
        { role: 'button', name: 'Cancel' },
      ],
    },
  ]);
  const mutated = JSON.stringify([
    { role: 'dialog', name: 'Pay', children: [{ role: 'button', name: 'Pay now', disabled: true }] },
  ]);

  beforeEach(() => {
    const events = [
      { type: 'before', callId: 'g1', startTime: 100, class: 'Frame', method: 'goto' },
      { type: 'aria-snapshot', callId: 'g1', phase: 'before', file: 'aria/g1-before.json' },
      { type: 'aria-snapshot', callId: 'g1', phase: 'after', file: 'aria/g1-after.json' },
      { type: 'after', callId: 'g1', endTime: 150 },
      { type: 'before', callId: 'k1', startTime: 200, class: 'Frame', method: 'click' },
      { type: 'aria-snapshot', callId: 'k1', phase: 'before', file: 'aria/k1-before.json' },
      { type: 'screenshot', callId: 'k1', phase: 'before', file: 'screenshots/k1-before.png' },
      { type: 'aria-snapshot', callId: 'k1', phase: 'after', file: 'aria/k1-after.json' },
      { type: 'screenshot', callId: 'k1', phase: 'after', file: 'screenshots/k1-after.png' },
      { type: 'after', callId: 'k1', endTime: 250 },
      // The assertion fails and carries the error, but no aria/screen snapshot.
      { type: 'before', callId: 'e1', startTime: 300, class: 'Frame', method: 'expect' },
      { type: 'after', callId: 'e1', endTime: 1800, error: { message: 'Timed out' } },
    ];
    const traceText = events.map((e) => JSON.stringify(e)).join('\n');
    storageFiles.set(
      'assert.zip',
      buildZip([
        { name: 'trace.trace', data: Buffer.from(traceText, 'utf8') },
        { name: 'aria/g1-before.json', data: Buffer.from(JSON.stringify([]), 'utf8') },
        { name: 'aria/g1-after.json', data: Buffer.from(loaded, 'utf8') },
        { name: 'aria/k1-before.json', data: Buffer.from(loaded, 'utf8') },
        { name: 'aria/k1-after.json', data: Buffer.from(mutated, 'utf8') },
        { name: 'screenshots/k1-before.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
        { name: 'screenshots/k1-after.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      ]),
    );
  });

  test('marks the last snapshotted step and diffs the mutation the failing assertion revealed', async () => {
    const res = await getTraceSnapshotsFromBlob('assert.zip');
    expect(res.status).toBe('ok');
    // The error is on the assertion (e1), which carries no snapshot, so the last
    // snapshotted step (the click) is the marked failure point.
    expect(res.failingCallId).toBe('k1');
    expect(res.steps.find((s) => s.failed)?.callId).toBe('k1');

    // Cancel removed and Pay disabled between the loaded page and the failure.
    expect(res.pageDiff?.summary).toMatchObject({ removed: 1, changed: 1 });

    // The marked step's after-phase aria is the failing-step page structure.
    expect(res.failingAriaText).toBe(['- dialog "Pay"', '  - button "Pay now" [disabled]'].join('\n'));
  });
});

// A real trace recorded with Playwright 1.63 `snapshots: { dom, aria, screen }`,
// the same fixture the E2E spec ingests. Guards that the recorder's real event
// and file shapes flow through the parser, storage and builders unchanged.
describe('getTraceSnapshotsFromBlob — real 1.63 fixture', () => {
  const FIXTURE = 'project-1/blobs/fixture.zip';

  beforeEach(() => {
    const path = fileURLToPath(new URL('../fixtures/trace-aria-screen-1.63.zip', import.meta.url));
    storageFiles.set(FIXTURE, readFileSync(path));
  });

  test('lists steps, marks the failing step and produces a non-empty page diff', async () => {
    const res = await getTraceSnapshotsFromBlob(FIXTURE);
    expect(res.status).toBe('ok');
    expect(res.hasAria).toBe(true);
    expect(res.hasScreen).toBe(true);
    expect(res.steps.length).toBeGreaterThanOrEqual(3);
    expect(res.steps.some((s) => s.failed)).toBe(true);

    const s = res.pageDiff?.summary;
    expect(s).toBeTruthy();
    expect(s!.added + s!.removed + s!.changed + s!.renamed + s!.moved).toBeGreaterThan(0);
  });

  test('serves an aria JSON and a screen PNG for a step', async () => {
    const res = await getTraceSnapshotsFromBlob(FIXTURE);
    const withScreen = res.steps.find((step) => step.screen.before)!;
    const png = await getTraceSnapshotResourceFromBlob(FIXTURE, withScreen.callId, 'screen', 'before');
    expect(png?.contentType).toBe('image/png');
    expect([...png!.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const withAria = res.steps.find((step) => step.aria.before)!;
    const aria = await getTraceSnapshotResourceFromBlob(FIXTURE, withAria.callId, 'aria', 'before');
    expect(aria?.contentType).toBe('application/json');
    expect(() => JSON.parse(aria!.bytes.toString('utf8'))).not.toThrow();
  });
});

describe('getTraceCallStackFromBlob — sources a 1.63+ trace embeds', () => {
  const spec = '/work/app/tests/checkout.spec.ts';
  const dependency = '/work/app/node_modules/lib/index.js';

  async function buildSourceTrace(compress: boolean): Promise<Buffer> {
    const events = [{ type: 'before', callId: 'call@6', startTime: 1, class: 'Frame', method: 'click' }];
    const stacks = {
      files: [spec, dependency],
      stacks: [
        [
          6,
          [
            [1, 3, 1, 'lib'],
            [0, 2, 5, 'test'],
          ],
        ],
      ],
    };
    const entries = [
      { name: 'trace.trace', data: Buffer.from(events.map((e) => JSON.stringify(e)).join('\n'), 'utf8') },
      { name: 'trace.stacks', data: Buffer.from(JSON.stringify(stacks), 'utf8') },
      { name: `src/${await sha1Hex(spec)}.ts`, data: Buffer.from('line 1\nawait page.click()\nline 3\n', 'utf8') },
    ];
    return compress ? buildCompressedZip(entries) : buildZip(entries);
  }

  for (const compress of [false, true]) {
    test(`reads the source from the blob's src/ entry (${compress ? 'compressed' : 'stored'}), and looks for no other`, async () => {
      const path = `project-1/blobs/sources-${compress}.zip`;
      storageFiles.set(path, await buildSourceTrace(compress));
      const result = await getTraceCallStackFromBlob(path, 'tests/checkout.spec.ts');
      expect(result.status).toBe('ok');
      expect(result.hasSources).toBe(true);
      const testFrame = result.frames!.find((frame) => frame.file.endsWith('checkout.spec.ts'));
      expect(testFrame?.source?.lines).toContain('await page.click()');
      expect(result.frames!.find((frame) => frame.file.includes('node_modules'))?.source).toBeNull();
      expect(storageReads.filter((read) => read.includes('src@'))).toEqual([]);
    });
  }
});

describe('getTraceNetworkFromBlob — request bodies the pool keeps', () => {
  const path = `project-1/blobs/${'cd'.repeat(32)}.zip`;
  const post = (file: string, mimeType = 'application/json') => ({
    type: 'resource-snapshot',
    snapshot: {
      request: {
        method: 'POST',
        url: `http://shop/api/${file}`,
        postData: { mimeType, text: '', _file: `resources/${file}` },
      },
      response: { status: 200, content: { mimeType: 'application/json' } },
    },
  });

  beforeEach(() => {
    const network = [post('small.json'), post('big.json'), post('upload.bin', 'application/octet-stream')];
    storageFiles.set(
      path,
      buildZip([
        { name: 'trace.trace', data: Buffer.from(JSON.stringify({ type: 'before', callId: 'x', startTime: 1 })) },
        { name: 'trace.network', data: Buffer.from(network.map((line) => JSON.stringify(line)).join('\n')) },
      ]),
    );
    storageFiles.set(
      path.replace(/\.zip$/, '.manifest.json'),
      Buffer.from(JSON.stringify({ resources: ['small.json', 'big.json', 'upload.bin'] })),
    );
    storageFiles.set('project-1/trace-resources/small.json', Buffer.from('{"item":3}'));
    storageFiles.set('project-1/trace-resources/big.json', Buffer.alloc(2 * 1024 * 1024, 'a'));
    storageFiles.set('project-1/trace-resources/upload.bin', Buffer.from('not read'));
  });

  test('reads a small text body when asked, never one stored over the bound or one that is not text', async () => {
    storageReads.length = 0;
    const network = await getTraceNetworkFromBlob(path, { requestBodies: true });
    expect(network.requests!.map((request) => request.requestPostData)).toEqual(['{"item":3}', null, null]);
    expect(storageReads).toContain('project-1/trace-resources/small.json');
    expect(storageReads).not.toContain('project-1/trace-resources/big.json');
    expect(storageReads).not.toContain('project-1/trace-resources/upload.bin');
  });

  test('reads no body for a caller that does not ask for them, as the AI context', async () => {
    storageReads.length = 0;
    const network = await getTraceNetworkFromBlob(path);
    expect(network.requests!.map((request) => request.requestPostData)).toEqual([null, null, null]);
    expect(storageReads.filter((read) => read.includes('trace-resources'))).toEqual([]);
  });
});
