import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { extractDomSnapshot, MAX_RENDER_NODES, renderSnapshotHtml } from '../../server/utils/dom-snapshot-render';
import { parseTraceTexts, type TraceFrameSnapshot } from '../../server/utils/trace-events';
import { snapshotFrameHtml } from '../../server/utils/snapshot-frame-html';
import { buildReadonlyDocument, expandSnapshotFrames } from '#shared/snapshot-picker-document';
import { childFrames, FRAME_HTML_ATTR } from '#shared/snapshot-frames';
import { parseZipSync } from '../utils/zip';

/** A trace of a page holding an iframe whose document has a style, a script and a filled field. */
const FIXTURE = parseZipSync(readFileSync(join(__dirname, '../fixtures/trace-iframe-1.65.zip')));
const parsed = parseTraceTexts(FIXTURE.filter((e) => e.name.endsWith('.trace')).map((e) => e.data.toString('utf8')));

function snapshot(frameId: string, name: string, html: unknown, isMainFrame = true): TraceFrameSnapshot {
  return { frameId, snapshotName: name, html, isMainFrame, frameUrl: `https://app.test/${frameId}` };
}

const parent = (name: string, src = '/snapshot/frame@child') =>
  snapshot('frame@main', name, ['HTML', {}, ['BODY', {}, ['H1', {}, 'outer'], ['IFRAME', { src, id: 'f' }]]]);
const child = (name: string, text = 'inner') =>
  snapshot('frame@child', name, ['HTML', {}, ['BODY', {}, ['P', {}, text], ['SCRIPT', {}, 'alert(1)']]], false);

describe('renderSnapshotHtml — child frames', () => {
  test('renders the child frame of the same moment into the iframe, its scripts dropped', () => {
    const html = renderSnapshotHtml([parent('after@c1'), child('after@c1')], 'after@c1', { childFrames: true })!;
    const [frame] = childFrames(html);
    expect(frame).toMatchObject({ name: 'iframe', url: 'https://app.test/frame@child' });
    expect(frame!.attrs).toContain('id="f"');
    expect(frame!.attrs).not.toContain('src=');
    expect(frame!.html).toContain('<p>inner</p>');
    expect(frame!.html).toContain('<script></script>');
    expect(frame!.html).not.toContain('alert');
  });

  test('keeps the address Playwright gave the iframe when child frames are off', () => {
    const html = renderSnapshotHtml([parent('after@c1'), child('after@c1')], 'after@c1')!;
    expect(childFrames(html)).toEqual([]);
    expect(html).toContain('src="/snapshot/frame@child"');
  });

  test("falls back to the child's latest snapshot before the parent's, never a later one", () => {
    const list = [child('before@c1', 'earlier'), parent('after@c1'), child('after@c2', 'later')];
    const [frame] = childFrames(renderSnapshotHtml(list, 'after@c1', { childFrames: true })!);
    expect(frame!.html).toContain('earlier');
    expect(childFrames(renderSnapshotHtml(list.slice(1), 'after@c1', { childFrames: true })!)).toEqual([]);
  });

  test("drops a page's own child-frame attributes, on any element", () => {
    const forged = snapshot('frame@main', 'after@c1', [
      'HTML',
      {},
      [
        'BODY',
        {},
        ['IFRAME', { 'DATA-PIWI-FRAME-HTML': '<script>alert(1)</script>' }],
        ['DIV', { [FRAME_HTML_ATTR]: 'x' }],
      ],
    ]);
    const html = renderSnapshotHtml([forged], 'after@c1', { childFrames: true })!;
    expect(html.toLowerCase()).not.toContain(FRAME_HTML_ATTR);
    expect(childFrames(html)).toEqual([]);
  });

  test('ends a frame that shows itself, and stops past four frames deep', () => {
    const self = snapshot('frame@main', 'after@c1', [
      'HTML',
      {},
      ['BODY', {}, ['IFRAME', { src: '/snapshot/frame@main' }]],
    ]);
    expect(childFrames(renderSnapshotHtml([self], 'after@c1', { childFrames: true })!)).toEqual([]);

    // frame@0 shows frame@1, which shows frame@2, and so on.
    const chain = Array.from({ length: 6 }, (_, i) =>
      snapshot(
        `frame@${i}`,
        'after@c1',
        ['HTML', {}, ['BODY', {}, `level ${i}`, ['IFRAME', { src: `/snapshot/frame@${i + 1}` }]]],
        i === 0,
      ),
    );
    let html = renderSnapshotHtml(chain, 'after@c1', { childFrames: true })!;
    let depth = 0;
    for (let frames = childFrames(html); frames.length > 0; frames = childFrames(html)) {
      html = frames[0]!.html;
      depth++;
    }
    expect(depth).toBe(3);
    expect(html).toContain('level 3');
  });

  test('counts a child frame against the same budget as its page', () => {
    const half = Math.ceil(MAX_RENDER_NODES / 2);
    const many = (n: number) => Array.from({ length: n }, () => ['B', {}]);
    const big = snapshot('frame@main', 'after@c1', [
      'HTML',
      {},
      ['BODY', {}, ...many(half), ['IFRAME', { src: '/snapshot/frame@child' }]],
    ]);
    const bigChild = snapshot('frame@child', 'after@c1', ['HTML', {}, ['BODY', {}, ...many(half)]], false);
    expect(renderSnapshotHtml([big, bigChild], 'after@c1')).not.toBeNull();
    let tooLarge = false;
    expect(
      renderSnapshotHtml([big, bigChild], 'after@c1', { childFrames: true, onTooLarge: () => (tooLarge = true) }),
    ).toBeNull();
    expect(tooLarge).toBe(true);
  });
});

describe('a recorded trace with an iframe', () => {
  test("the failure-time DOM holds the frame's document, with the text the test typed there", () => {
    const result = extractDomSnapshot(parsed, 1_500_000, { childFrames: true });
    expect(result.status).toBe('ok');
    const [frame] = childFrames(result.html!);
    expect(frame!.html).toContain('inside the frame');
    expect(frame!.html).toContain('value="typed in the frame"');
    expect(frame!.html).toContain('#inside { color: rgb(0, 128, 0) }');
    expect(frame!.html).not.toContain('dataset.ran');
  });

  test('the text consumers keep the iframe as it was, with no document in it', () => {
    const result = extractDomSnapshot(parsed, 1_500_000);
    expect(childFrames(result.html!)).toEqual([]);
  });
});

describe('expandSnapshotFrames', () => {
  const page = renderSnapshotHtml(
    [
      snapshot('frame@main', 'after@c1', ['HTML', {}, ['BODY', {}, ['IFRAME', { src: '/snapshot/frame@child' }]]]),
      snapshot(
        'frame@child',
        'after@c1',
        [
          'HTML',
          {},
          ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: 'https://app.test/a.css' }]],
          [
            'BODY',
            {},
            ['IMG', { src: 'https://app.test/x.png' }],
            ['P', {}, 'inner'],
            ['IFRAME', { src: '/snapshot/frame@grand' }],
          ],
        ],
        false,
      ),
      snapshot('frame@grand', 'after@c1', ['HTML', {}, ['BODY', {}, 'grandchild']], false),
    ],
    'after@c1',
    { childFrames: true },
  )!;

  test('writes each child as a sandboxed srcdoc, stripped, with its restoring script and the wrap', () => {
    const doc = expandSnapshotFrames(page, 'n0nce', (inner) => `<!--policy-->${inner}`);
    expect(doc).not.toContain(FRAME_HTML_ATTR);
    const srcdoc = /<iframe sandbox="allow-scripts" srcdoc="([^"]*)">/.exec(doc)![1]!;
    const inner = srcdoc
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    expect(inner.startsWith('<!--policy-->')).toBe(true);
    expect(inner).toContain('<p>inner</p>');
    expect(inner).toContain('<script nonce="n0nce">');
    // The child loads nothing from the network either.
    expect(inner).not.toContain('https://app.test');
    // Its own child is expanded the same way.
    expect(inner).toContain('<iframe sandbox="allow-scripts" srcdoc="');
    expect(inner).toContain('grandchild');
  });

  test('the read-only and served documents expand child frames after stripping the page', () => {
    expect(buildReadonlyDocument(page)).toContain('srcdoc="');
    expect(snapshotFrameHtml(page, 'readonly', 'n0nce')).toContain('Content-Security-Policy');
    expect(snapshotFrameHtml(page, 'pick', 'n0nce', { offline: true })).toContain('srcdoc="');
  });

  test('a srcdoc the page wrote itself is still dropped, and a frame inside a style is text', () => {
    const forged = '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>';
    expect(buildReadonlyDocument(forged)).not.toContain('srcdoc');
    const inStyle = `<style>/* <iframe ${FRAME_HTML_ATTR}="x"> */</style>`;
    expect(expandSnapshotFrames(inStyle)).toBe(inStyle);
  });
});
