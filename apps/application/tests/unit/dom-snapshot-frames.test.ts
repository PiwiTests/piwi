import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import {
  extractDomSnapshot,
  MAX_RENDER_NODES,
  renderSanitizedSnapshot,
  renderSnapshotHtml,
  type DomSnapshotResult,
} from '../../server/utils/dom-snapshot-render';
import { inlineSnapshotAssets } from '../../server/utils/snapshot-assets';
import { parseTraceTexts, type TraceFrameSnapshot, type TraceResource } from '../../server/utils/trace-events';
import { snapshotFrameHtml, snapshotFrameInlineHtml } from '../../server/utils/snapshot-frame-html';
import { buildReadonlyDocument, expandSnapshotFrames } from '#shared/snapshot-picker-document';
import { childFrames, childFramesAsText, FRAME_HTML_ATTR } from '#shared/snapshot-frames';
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
    expect(frame).toMatchObject({ url: 'https://app.test/frame@child' });
    expect(frame!.attrs).toContain('id="f"');
    expect(frame!.attrs).not.toContain('src=');
    expect(frame!.html).toContain('<p>inner</p>');
    expect(frame!.html).toContain('<script></script>');
    expect(frame!.html).not.toContain('alert');
  });

  test('writes each child frame inside its iframe for a reader of the text', () => {
    const html = renderSnapshotHtml([parent('after@c1'), child('after@c1')], 'after@c1', { childFrames: true })!;
    const text = childFramesAsText(html);
    expect(text).not.toContain(FRAME_HTML_ATTR);
    expect(text).toMatch(/<iframe id="f" src="https:\/\/app\.test\/frame@child">.*<p>inner<\/p>.*<\/iframe>/s);
    expect(text).not.toContain('alert');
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

describe('renderSnapshotHtml — what a page cannot make a child frame', () => {
  test('a value naming the document attribute is read as a value, and the page keeps no sandbox of its own', () => {
    const forged = snapshot('frame@main', 'after@c1', [
      'HTML',
      {},
      [
        'BODY',
        {},
        ['IFRAME', { title: `x ${FRAME_HTML_ATTR}=`, '&lt;b&gt;FORGED&lt;xmp&gt;': '1', sandbox: 'allow-same-origin' }],
      ],
    ]);
    const html = renderSnapshotHtml([forged], 'after@c1', { childFrames: true })!;
    expect(childFrames(html)).toEqual([]);
    const doc = buildReadonlyDocument(html);
    expect(doc).not.toMatch(/<iframe\b[^>]*\ssrcdoc\b/i);
    expect(doc).not.toContain('FORGED<');
    expect(childFrames(`<iframe sandbox="allow-same-origin" allow="camera" ${FRAME_HTML_ATTR}="x">`)).toEqual([
      { attrs: '', html: 'x', url: null },
    ]);
  });

  test('a name built to make a tag scan go back on itself costs a frame document no time', () => {
    const name = '&lt;a'.repeat(1_200);
    const forged = snapshot('frame@main', 'after@c1', [
      'HTML',
      {},
      ['BODY', {}, ['IFRAME', { title: `x ${FRAME_HTML_ATTR}=`, [name]: '1' }]],
    ]);
    const html = renderSnapshotHtml([forged], 'after@c1')!;
    const started = performance.now();
    snapshotFrameHtml(html, 'pick', 'n0nce', { offline: true });
    snapshotFrameHtml(html, 'readonly', 'n0nce');
    expect(performance.now() - started).toBeLessThan(500);
  });

  test('a <frame> keeps its address, since it takes no inline document', () => {
    const frameset = snapshot('frame@main', 'after@c1', [
      'HTML',
      {},
      ['FRAMESET', {}, ['FRAME', { src: '/snapshot/frame@child' }]],
    ]);
    const html = renderSnapshotHtml([frameset, child('after@c1')], 'after@c1', { childFrames: true })!;
    expect(childFrames(html)).toEqual([]);
    expect(html).toContain('<frame src="/snapshot/frame@child">');
  });

  test('a page of many iframes renders in a time that grows with the page, not with the trace', () => {
    const count = 20_000;
    const iframes = Array.from({ length: count }, () => ['IFRAME', { src: '/snapshot/frame@missing' }]);
    const shown = Array.from({ length: count }, (_, i) => ['IFRAME', { src: '/snapshot/frame@c', id: `f${i % 3}` }]);
    const others = Array.from({ length: count }, (_, i) =>
      snapshot(`frame@other${i}`, `after@o${i}`, ['P', {}, 'x'], false),
    );
    const big = snapshot(
      'frame@c',
      'before@c0',
      ['HTML', {}, ['BODY', {}, ...Array.from({ length: 100_000 }, () => 'x')]],
      false,
    );
    const ref = snapshot('frame@c', 'after@c0', [[1, 0]], false);
    const list = [
      big,
      ref,
      ...others,
      parent('after@c1'),
      snapshot('frame@main', 'after@c2', ['HTML', {}, ['BODY', {}, ...iframes]]),
      snapshot('frame@main', 'after@c3', ['HTML', {}, ['BODY', {}, ...shown.slice(0, 2_000)]]),
    ];
    const started = performance.now();
    renderSnapshotHtml(list, 'after@c2', { childFrames: true });
    renderSnapshotHtml(list, 'after@c3', { childFrames: true });
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('renderSanitizedSnapshot — a child frame comes second to its page', () => {
  test('a page that does not fit with its child frames is rendered whole without them', () => {
    const page = snapshot('frame@main', 'after@c1', [
      'HTML',
      {},
      ['BODY', {}, ['IFRAME', { src: '/snapshot/frame@child' }], ['BUTTON', { __playwright_target__: '' }, 'Save']],
    ]);
    const items = Array.from({ length: 2_000 }, () => ['P', {}, 'item']);
    const big = snapshot('frame@child', 'after@c1', ['HTML', {}, ['BODY', {}, ...items]], false);
    const result = renderSanitizedSnapshot([page, big], 'after@c1', 10_000, { childFrames: true })!;
    expect(result.truncated).toBe(false);
    expect(childFrames(result.html)).toEqual([]);
    expect(result.html).toContain('data-piwi-target');
    expect(result.html).toContain('Save</button>');

    const fits = renderSanitizedSnapshot([page, child('after@c1')], 'after@c1', 10_000, { childFrames: true })!;
    expect(childFrames(fits.html)).toHaveLength(1);
  });
});

describe('inlineSnapshotAssets — child frames', () => {
  const sheet = (sha1: string): TraceResource => ({ sha1, mimeType: 'text/css' });

  test("each child is inlined against its own address, or its parent's, every sheet read once and the CSS budget shared", async () => {
    const page = (src: string) => ['IFRAME', { src }];
    const list = [
      snapshot('frame@main', 'after@c1', [
        'HTML',
        {},
        ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: '/shared.css' }]],
        ['BODY', {}, page('/snapshot/frame@own'), page('/snapshot/frame@srcdoc')],
      ]),
      {
        ...snapshot(
          'frame@own',
          'after@c1',
          ['HTML', {}, ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: 'own.css' }]], ['BODY', {}, 'own']],
          false,
        ),
        frameUrl: 'https://cdn.test/widget/frame.html',
      },
      {
        ...snapshot(
          'frame@srcdoc',
          'after@c1',
          ['HTML', {}, ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: 'shared.css' }]], ['BODY', {}, 'inline']],
          false,
        ),
        frameUrl: 'about:srcdoc',
      },
    ];
    const html = renderSnapshotHtml(list, 'after@c1', { childFrames: true })!;
    const result: DomSnapshotResult = { status: 'ok', html, frameUrl: 'https://app.test/page' };
    const reads: string[] = [];
    const css: Record<string, string> = { shared: '.shared { color: red }', own: '.own { color: blue }' };
    const byUrl = new Map([
      ['https://app.test/shared.css', sheet('shared')],
      ['https://cdn.test/widget/own.css', sheet('own')],
    ]);
    const inlined = await inlineSnapshotAssets(result, {
      byUrl,
      read: async (res) => {
        reads.push(res.sha1);
        return Buffer.from(css[res.sha1]!);
      },
    });
    const [own, srcdoc] = childFrames(inlined.html!);
    expect(own!.html).toContain('.own { color: blue }');
    expect(srcdoc!.html).toContain('.shared { color: red }');
    expect(inlined.html).toContain('<style>.shared { color: red }</style>');
    expect(reads.sort()).toEqual(['own', 'shared']);
  });

  test('a child whose address holds a long hex segment, masked in the markup, resolves against its recorded address', async () => {
    const hex = '0123456789abcdef0123456789abcdef';
    const list = [
      snapshot('frame@main', 'after@c1', ['HTML', {}, ['BODY', {}, ['IFRAME', { src: '/snapshot/frame@hex' }]]]),
      {
        ...snapshot(
          'frame@hex',
          'after@c1',
          [
            'HTML',
            {},
            ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: 'style.css' }]],
            ['BODY', {}, ['IFRAME', { src: '/snapshot/frame@nested' }]],
          ],
          false,
        ),
        frameUrl: `https://app.test/frames/${hex}/child.html`,
      },
      {
        ...snapshot(
          'frame@nested',
          'after@c1',
          ['HTML', {}, ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: 'nested.css' }]], ['BODY', {}]],
          false,
        ),
        frameUrl: `https://app.test/frames/${hex}/nested/inner.html`,
      },
    ];
    const sanitized = renderSanitizedSnapshot(list, 'after@c1', 1_000_000, { childFrames: true })!;
    expect(sanitized.html).not.toContain(hex);
    expect(sanitized.childFrameUrls).toEqual([
      `https://app.test/frames/${hex}/child.html`,
      `https://app.test/frames/${hex}/nested/inner.html`,
    ]);
    const css: Record<string, string> = { style: '.child { color: red }', nested: '.nested { color: blue }' };
    const inlined = await inlineSnapshotAssets(
      {
        status: 'ok',
        html: sanitized.html,
        frameUrl: `https://app.test/session/${hex}/page`,
        childFrameUrls: sanitized.childFrameUrls,
      },
      {
        byUrl: new Map([
          [`https://app.test/frames/${hex}/style.css`, sheet('style')],
          [`https://app.test/frames/${hex}/nested/nested.css`, sheet('nested')],
        ]),
        read: async (res) => Buffer.from(css[res.sha1]!),
      },
    );
    const [frame] = childFrames(inlined.html!);
    expect(frame!.html).toContain('.child { color: red }');
    expect(childFrames(frame!.html)[0]!.html).toContain('.nested { color: blue }');
    // The markup keeps the masked address, and the served result holds no recorded one.
    expect(inlined.html).not.toContain(hex);
    expect(inlined.childFrameUrls).toBeUndefined();
    expect(inlined.frameUrl).toBeUndefined();
    expect(JSON.stringify(inlined)).not.toContain(hex);
  });

  test('the CSS of every frame counts against one budget', async () => {
    const big = 'a{}'.repeat(1_200_000);
    const frames = Array.from({ length: 4 }, (_, i) => ['IFRAME', { src: `/snapshot/frame@${i}` }]);
    const list = [
      snapshot('frame@main', 'after@c1', ['HTML', {}, ['BODY', {}, ...frames]]),
      ...frames.map((_, i) =>
        snapshot(
          `frame@${i}`,
          'after@c1',
          ['HTML', {}, ['HEAD', {}, ['LINK', { rel: 'stylesheet', href: '/big.css' }]], ['BODY', {}]],
          false,
        ),
      ),
    ];
    const html = renderSnapshotHtml(list, 'after@c1', { childFrames: true })!;
    const inlined = await inlineSnapshotAssets(
      { status: 'ok', html, frameUrl: 'https://app.test/page' },
      { byUrl: new Map([['https://app.test/big.css', sheet('big')]]), read: async () => Buffer.from(big) },
    );
    const styled = childFrames(inlined.html!).filter((frame) => frame.html.includes('<style>'));
    // Each sheet is 3.6M characters; the 8M budget holds two of them.
    expect(styled).toHaveLength(2);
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
    // The frame's document is `about:srcdoc`: it resolves against its parent's address, so it names none.
    expect(frame!.url).toBeNull();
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

  test('a child frame is as inert as its page: its script stops links and submits', () => {
    const doc = expandSnapshotFrames(page);
    const srcdoc = /srcdoc="([^"]*)"/
      .exec(doc)![1]!
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&');
    expect(srcdoc).toMatch(/inertSnapshotFrame[\s\S]*closest\(["']a,area,button,\[type=submit\]["']\)/);
    expect(srcdoc).toMatch(/addEventListener\(["']submit["']/);
  });

  test("a child's policy goes in its head, never in a style that names one", () => {
    const inner = snapshotFrameInlineHtml('<html><style>/* <head> */</style><head><title>t</title></head></html>', 'n');
    expect(inner.indexOf('Content-Security-Policy')).toBeGreaterThan(inner.indexOf('</style>'));
    expect(inner).toContain('<head><meta http-equiv="Content-Security-Policy"');
  });

  test('a srcdoc the page wrote itself is still dropped, and a frame inside a style is text', () => {
    const forged = '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>';
    const doc = buildReadonlyDocument(forged);
    expect(doc).not.toMatch(/<iframe\b[^>]*\ssrcdoc\b/i);
    expect(doc).not.toContain('alert(1)');
    const inStyle = `<style>/* <iframe ${FRAME_HTML_ATTR}="x"> */</style>`;
    expect(expandSnapshotFrames(inStyle)).toBe(inStyle);
  });
});
