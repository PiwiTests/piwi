import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

/**
 * A trace file read in the browser answers the trace view as the stored trace's routes answer it: the same model, the
 * same action details, network, bodies and frames, built by the same builders from the archive's entries.
 */

const fixture = readFileSync(new URL('../fixtures/trace-evidence-1.65.zip', import.meta.url));
const blobPath = 'legacy/trace.zip';
vi.mock('../../server/storage', () => ({
  getStorage: () => ({
    async readFile(path: string) {
      if (path !== 'legacy/trace.zip') throw new Error(`ENOENT: ${path}`);
      return readFileSync(new URL('../fixtures/trace-evidence-1.65.zip', import.meta.url));
    },
  }),
}));

const stored = await import('../../server/utils/trace-evidence');
const { openZipBlob } = await import('../../app/utils/trace-zip');
const { openTraceArchive } = await import('../../server/utils/trace-archive');
const { archiveCase, archiveTimeline, archiveTraceSource } = await import('../../app/utils/local-trace-source');

async function openFixture() {
  const archive = await openTraceArchive(await openZipBlob(new Blob([new Uint8Array(fixture)])));
  return { archive, source: archiveTraceSource(archive) };
}

describe('handOverImport', () => {
  it("hands a file to its project's import page alone, once", async () => {
    const { handOverImport, takeHandedImport } = await import('../../app/utils/import-handover');
    const file = new File([new Uint8Array([1])], 'trace.zip');
    handOverImport(file, 4);
    expect(takeHandedImport('4')).toBe(file);
    expect(takeHandedImport(4)).toBeNull();
    handOverImport(file, 4);
    expect(takeHandedImport(5)).toBeNull();
    expect(takeHandedImport(4)).toBeNull();
  });
});

describe('openZipBlob', () => {
  it("tells an entry's inflated size from its directory, without reading it", async () => {
    const zip = await openZipBlob(new Blob([new Uint8Array(fixture)]));
    const name = 'resources/1d652473407e891e14d6ddd4e63df7c93b82aaa1.json';
    expect(zip.entrySize(name)).toBe((await zip.readEntry(name))!.byteLength);
    expect(zip.entrySize('missing')).toBeNull();
  });
});

describe('archiveTraceSource', () => {
  it('answers the model, actions, network and bodies as the stored readers do', async () => {
    const { archive, source } = await openFixture();
    const model = await source.model();
    expect(model).toEqual(await stored.getTraceModelFromBlob(blobPath));
    expect(model.status).toBe('ok');
    const actions = model.status === 'ok' ? (model.model?.actions ?? []) : [];
    expect(actions.length).toBeGreaterThan(0);

    const known = archiveCase(archive)?.filePath ?? null;
    for (const action of actions.slice(0, 12)) {
      expect(await source.action(action.id), action.id).toEqual(
        await stored.getTraceActionFromBlob(blobPath, action.id, known),
      );
    }

    const network = await source.network();
    expect(network).toEqual(await stored.getTraceNetworkFromBlob(blobPath, { messages: true, requestBodies: true }));
    expect(network.requests?.find((e) => e.requestPostData === '{"item":3}')).toBeTruthy();
    const withBody = network.requests?.find((e) => e.bodySha1);
    expect(withBody?.bodySha1).toBeTruthy();
    if (withBody?.bodySha1) {
      expect(await source.body(withBody.bodySha1)).toEqual(
        await stored.getTraceNetworkBodyFromBlob(blobPath, withBody.bodySha1),
      );
    }
    expect(await source.body('../../etc/passwd')).toEqual({ status: 'not-found' });
    source.close();
  });

  it('makes every listed frame an object URL before it answers, and lets them go on close', async () => {
    const { source } = await openFixture();
    const frames = await source.frames();
    expect(frames).toEqual(await stored.getTraceFramesFromBlob(blobPath));
    const names = frames.pages.flatMap((page) => page.frames.map((frame) => frame.name));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(source.image(name)).toMatch(/^blob:/);

    const urls = new Set(names.map((name) => source.image(name)));
    const revoked = vi.spyOn(URL, 'revokeObjectURL');
    source.close();
    expect(new Set(revoked.mock.calls.map(([url]) => url))).toEqual(urls);
    expect(source.image(names[0]!)).toBe('');
    revoked.mockRestore();
  });

  it('makes no image address once closed, for a read still under way', async () => {
    const { source } = await openFixture();
    const created = vi.spyOn(URL, 'createObjectURL');
    const reading = source.frames();
    source.close();
    const frames = await reading;
    expect(created).not.toHaveBeenCalled();
    const name = frames.pages[0]?.frames[0]?.name;
    expect(name && source.image(name)).toBeFalsy();
    created.mockRestore();
  });

  it('renders a captured page inline, with its policy and the locate script', async () => {
    const { archive, source } = await openFixture();
    const action = archive.model()!.actions.find((a) => a.has.dom.length > 0)!;
    const doc = await source.snapshotDocument(action.id, action.has.dom[0]!);
    const html = doc && 'html' in doc ? doc.html : '';
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toMatch(/<script nonce="[^"]+"/);
    expect(await source.snapshotDocument(action.id, 'nowhere' as never)).toBeNull();
    source.close();
  });

  it('places the trace on a time axis, its steps joined to its actions', async () => {
    const { archive } = await openFixture();
    const timeline = archiveTimeline(archive);
    expect(timeline).not.toBeNull();
    expect(timeline!.lanes.steps.some((step) => step.actionId)).toBe(true);
  });
});
