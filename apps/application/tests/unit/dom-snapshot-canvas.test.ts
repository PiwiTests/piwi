import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import {
  CANVAS_RECT_ATTR,
  extractDomSnapshot,
  nearestScreencastFrame,
  renderSnapshotHtml,
  withCanvasScreencast,
  type DomSnapshotResult,
} from '../../server/utils/dom-snapshot-render';
import { parseTraceTexts, type TraceFrameSnapshot } from '../../server/utils/trace-events';
import { screencastImageDataUri } from '../../server/utils/trace-insights';
import { buildReadonlyDocument } from '#shared/snapshot-picker-document';
import { childFrames } from '#shared/snapshot-frames';
import { parseZipSync } from '../utils/zip';

/** A trace of a page holding a canvas and an iframe with another, recorded with its screencast, then a click. */
const FIXTURE = parseZipSync(readFileSync(join(__dirname, '../fixtures/trace-canvas-1.65.zip')));
const parsed = parseTraceTexts(FIXTURE.filter((e) => e.name.endsWith('.trace')).map((e) => e.data.toString('utf8')));
const click = parsed.actions.find((a) => a.method === 'click')!;

function snapshot(html: unknown, extra: Partial<TraceFrameSnapshot> = {}): TraceFrameSnapshot {
  return { frameId: 'frame@main', snapshotName: 'after@c1', html, isMainFrame: true, ...extra };
}

describe('a canvas in a rendered snapshot', () => {
  test('carries its place in the viewport, and one in a child frame its place in the page’s', () => {
    const result = extractDomSnapshot(
      parsed,
      1_500_000,
      { childFrames: true, canvases: true },
      { callId: click.callId, phase: 'before' },
    );
    expect(result.status).toBe('ok');
    expect(result.html).toMatch(new RegExp(`<canvas id="chart"[^>]* ${CANVAS_RECT_ATTR}="20,69,220,169"`));
    const [frame] = childFrames(result.html!);
    // The iframe sits at 20,181 in the page: the canvas at 0,0 in it is there too.
    expect(frame!.html).toContain(`${CANVAS_RECT_ATTR}="20,181,220,281"`);
    expect(result.html).not.toContain('__playwright_bounding_rect__');
  });

  test('names the screencast frame of its page shown nearest the moment the snapshot was taken', () => {
    const result = extractDomSnapshot(
      parsed,
      1_500_000,
      { childFrames: true, canvases: true },
      { callId: click.callId, phase: 'before' },
    );
    const taken = parsed.frameSnapshots.find((s) => s.snapshotName === result.snapshotName && s.isMainFrame)!;
    // Chromium records when each frame was shown: the trace viewer matches that with the snapshot's wall-clock time.
    expect(parsed.screencastFrames.every((f) => typeof f.frameSwapWallTime === 'number')).toBe(true);
    const gap = (f: (typeof parsed.screencastFrames)[number]) => Math.abs(f.frameSwapWallTime! - taken.wallTime!);
    const nearest = parsed.screencastFrames.reduce((best, f) => (gap(f) <= gap(best) ? f : best));
    expect(result.screencastFrame).toBe(nearest.file);
    expect(result.screencastFrame).toMatch(/^screencast\/page@.+\.jpeg$/);
  });

  test('names a screencast frame for any canvas, placed or not, only when canvases are asked for', () => {
    const html = ['HTML', {}, ['BODY', {}, ['CANVAS', { width: '10', height: '10' }]]];
    const data = { ...parsed, frameSnapshots: [snapshot(html, { pageId: parsed.screencastFrames[0]!.pageId })] };
    data.frameSnapshots[0]!.timestamp = 5;
    const drawn = extractDomSnapshot(data, 1_500_000, { canvases: true }, { callId: 'c1', phase: 'after' });
    expect(drawn.screencastFrame).toBe(parsed.screencastFrames[0]!.file);
    expect(drawn.html).not.toContain(CANVAS_RECT_ATTR);
    const text = extractDomSnapshot(data, 1_500_000, {}, { callId: 'c1', phase: 'after' });
    expect(text.html).toContain('<canvas');
    expect(text.screencastFrame).toBeUndefined();
  });

  test('writes no place for a reader of the page’s text, and names no frame for a page without a canvas', () => {
    const text = extractDomSnapshot(parsed, 1_500_000, {}, { callId: click.callId, phase: 'before' });
    expect(text.html).toContain('<canvas');
    expect(text.html).not.toContain(CANVAS_RECT_ATTR);
    const html = ['HTML', {}, ['BODY', { title: CANVAS_RECT_ATTR }, `<canvas ${CANVAS_RECT_ATTR}="0,0,1,1">`]];
    const data = { ...parsed, frameSnapshots: [snapshot(html, { pageId: parsed.screencastFrames[0]!.pageId })] };
    data.frameSnapshots[0]!.timestamp = 5;
    const page = extractDomSnapshot(data, 1_500_000, { canvases: true }, { callId: 'c1', phase: 'after' });
    expect(page.html).toContain(CANVAS_RECT_ATTR);
    expect(page.screencastFrame).toBeUndefined();
  });

  test('keeps no place that is not four finite numbers', () => {
    for (const rect of [
      '{"left":1,"top":2,"right":3}',
      '{"left":1,"top":2,"right":3,"bottom":"4"}',
      'not json',
      '[]',
    ]) {
      const html = ['HTML', {}, ['BODY', {}, ['CANVAS', { __playwright_bounding_rect__: rect }]]];
      expect(renderSnapshotHtml([snapshot(html)], 'after@c1', { onCanvas: () => {} })).not.toContain(CANVAS_RECT_ATTR);
    }
  });

  test('places no canvas inside a frame whose own place was not recorded', () => {
    const page = snapshot(['HTML', {}, ['BODY', {}, ['IFRAME', { src: '/snapshot/frame@child' }]]]);
    const inner = snapshot(
      [
        'HTML',
        {},
        ['BODY', {}, ['CANVAS', { __playwright_bounding_rect__: '{"left":0,"top":0,"right":5,"bottom":5}' }]],
      ],
      { frameId: 'frame@child', isMainFrame: false },
    );
    const html = renderSnapshotHtml([page, inner], 'after@c1', { childFrames: true, onCanvas: () => {} })!;
    expect(childFrames(html)[0]!.html).toContain('<canvas');
    expect(html).not.toContain(CANVAS_RECT_ATTR);
  });
});

describe('nearestScreencastFrame', () => {
  const frames = [
    { pageId: 'page@1', file: 'screencast/a.jpeg', width: 8, height: 6, timestamp: 100 },
    { pageId: 'page@2', file: 'screencast/other.jpeg', width: 8, height: 6, timestamp: 190 },
    { pageId: 'page@1', file: 'screencast/b.jpeg', width: 8, height: 6, timestamp: 260 },
  ];

  test('picks the frame of the same page nearest in time, before or after', () => {
    expect(nearestScreencastFrame(frames, { pageId: 'page@1', timestamp: 170 })).toBe('screencast/a.jpeg');
    expect(nearestScreencastFrame(frames, { pageId: 'page@1', timestamp: 200 })).toBe('screencast/b.jpeg');
  });

  test('matches the wall clock when the snapshot and the page’s first frame carry it, and keeps the later of two ties', () => {
    const shown = [
      { pageId: 'page@1', file: 'screencast/a.jpeg', width: 8, height: 6, timestamp: 100, frameSwapWallTime: 1000 },
      { pageId: 'page@1', file: 'screencast/b.jpeg', width: 8, height: 6, timestamp: 110, frameSwapWallTime: 1020 },
      { pageId: 'page@1', file: 'screencast/c.jpeg', width: 8, height: 6, timestamp: 130, frameSwapWallTime: 1040 },
    ];
    // By the monotonic clock `a` is nearest; the frames were shown later than recorded, and `b` is nearest by wall time.
    expect(nearestScreencastFrame(shown, { pageId: 'page@1', timestamp: 102, wallTime: 1022 })).toBe(
      'screencast/b.jpeg',
    );
    expect(nearestScreencastFrame(shown, { pageId: 'page@1', timestamp: 102, wallTime: 1030 })).toBe(
      'screencast/c.jpeg',
    );
    expect(nearestScreencastFrame(shown, { pageId: 'page@1', timestamp: 102 })).toBe('screencast/a.jpeg');
    expect(nearestScreencastFrame(frames, { pageId: 'page@1', timestamp: 180 })).toBe('screencast/b.jpeg');
  });

  test('picks none without a page, a time or a frame of that page', () => {
    expect(nearestScreencastFrame(frames, { pageId: 'page@1' })).toBeNull();
    expect(nearestScreencastFrame(frames, { timestamp: 100 })).toBeNull();
    expect(nearestScreencastFrame(frames, { pageId: 'page@3', timestamp: 100 })).toBeNull();
  });
});

describe('withCanvasScreencast', () => {
  const page: DomSnapshotResult = {
    status: 'ok',
    html: `<html><body><canvas ${CANVAS_RECT_ATTR}="0,0,10,10"></canvas></body></html>`,
    viewport: { width: 800, height: 600 },
  };
  const jpeg = FIXTURE.find((e) => e.name.startsWith('screencast/'))!.data;

  test('writes the image and the viewport it shows on the page', () => {
    const uri = screencastImageDataUri(jpeg)!;
    expect(uri).toMatch(/^data:image\/jpeg;base64,/);
    const html = withCanvasScreencast(page, uri).html!;
    expect(html.startsWith(`<html data-piwi-screencast="${uri}" data-piwi-viewport="800x600">`)).toBe(true);
  });

  test('writes nothing for bytes that are no image, a URI that is no image, or a page with no viewport', () => {
    expect(screencastImageDataUri(new TextEncoder().encode('<svg/>'))).toBeNull();
    expect(screencastImageDataUri(jpeg, Math.ceil(jpeg.length / 3) * 4 - 1)).toBeNull();
    expect(withCanvasScreencast(page, 'data:text/html;base64,PGI+')).toBe(page);
    expect(withCanvasScreencast(page, 'data:image/jpeg;base64,"><script>')).toBe(page);
    expect(withCanvasScreencast({ ...page, viewport: undefined }, screencastImageDataUri(jpeg))).toEqual({
      ...page,
      viewport: undefined,
    });
  });

  test('is drawn by the frame script of every document', () => {
    const doc = buildReadonlyDocument(withCanvasScreencast(page, screencastImageDataUri(jpeg)).html!);
    expect(doc).toContain('data-piwi-screencast');
    expect(doc).toMatch(/piwiScreencast/);
  });
});
