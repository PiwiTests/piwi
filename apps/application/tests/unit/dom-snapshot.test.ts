import { describe, test, expect } from 'vitest';
import {
  renderSnapshotHtml,
  sanitizeDomSnapshot,
  cutRenderedMarkup,
  extractDomSnapshot,
  collectStylesheetLinks,
  inlineStylesheets,
  collectCssUrls,
  inlineCssUrls,
  collectImageSources,
  inlineImageSources,
  mediaMatchesViewport,
  maskCssText,
  snapshotMomentFromQuery,
  PASSWORD_MASK,
  pointerAt,
  withPageInteraction,
} from '~~/server/utils/dom-snapshot-render';
import { stripNetworkReferences } from '#shared/snapshot-picker-document';
import { resolveCaseDomSnapshot } from '~~/server/utils/dom-snapshot';
import { renderAriaSnapshotHtml } from '~~/server/utils/dom-snapshot-aria';
import {
  parseResourceSnapshots,
  parseTraceTexts,
  type TraceAction,
  type TraceFrameSnapshot,
  type ParsedTraceData,
} from '~~/server/utils/trace-events';

function snap(overrides: Partial<TraceFrameSnapshot>): TraceFrameSnapshot {
  return { frameId: 'frame@1', isMainFrame: true, html: ['HTML', {}], ...overrides };
}

function traceData(frameSnapshots: TraceFrameSnapshot[]): ParsedTraceData {
  return {
    actions: [],
    consoleEntries: [],
    networkRequests: [],
    frameSnapshots,
    screencastFrames: [],
    failingAction: null,
    failingActionIndex: -1,
    contexts: [],
    errors: [],
    output: [],
    pageEvents: [],
    eventCount: 0,
    timeoutFallback: false,
    traceEndTime: 0,
  };
}

describe('renderSnapshotHtml', () => {
  test('renders a plain tree with attributes, text and void elements', () => {
    const html = renderSnapshotHtml(
      [
        snap({
          snapshotName: 'before@call@1',
          doctype: 'html',
          html: [
            'HTML',
            { lang: 'en' },
            [
              'BODY',
              {},
              ['H1', {}, 'Checkout'],
              ['INPUT', { id: 'email', type: 'email' }],
              ['DIV', { class: 'x' }, 'a < b'],
            ],
          ],
        }),
      ],
      'before@call@1',
    );
    expect(html).toBe(
      '<!DOCTYPE html>\n<html lang="en"><body><h1>Checkout</h1><input id="email" type="email"><div class="x">a &lt; b</div></body></html>',
    );
  });

  test('never emits __playwright_* attributes or inline handlers', () => {
    const html = renderSnapshotHtml(
      [
        snap({
          snapshotName: 's1',
          html: [
            'HTML',
            {},
            ['BODY', {}, ['DIV', { __playwright_bounding_rect__: '{"left":0}', id: 'box', onclick: 'evil()' }]],
          ],
        }),
      ],
      's1',
    );
    expect(html).toBe('<html><body><div id="box"></div></body></html>');
  });

  test('drops an attribute whose URL runs code, however the browser would read it', () => {
    const html = renderSnapshotHtml(
      [
        snap({
          snapshotName: 's1',
          html: [
            'HTML',
            {},
            [
              'BODY',
              {},
              ['A', { href: 'javascript:alert(1)', id: 'a' }, 'Pay'],
              ['A', { href: ' JaVa\tScRiPt:alert(1)', id: 'b' }, 'Pay'],
              ['FORM', { action: 'vbscript:msgbox(1)', id: 'c' }],
              ['A', { href: '/cart?javascript:x', id: 'd' }, 'Cart'],
            ],
          ],
        }),
      ],
      's1',
    );
    expect(html).toBe(
      '<html><body><a id="a">Pay</a><a id="b">Pay</a><form id="c"></form><a href="/cart?javascript:x" id="d">Cart</a></body></html>',
    );
  });

  test('reads a script URL only in an attribute that holds a URL: text that reads like one stays', () => {
    const html = renderSnapshotHtml(
      [
        snap({
          snapshotName: 's1',
          html: [
            'BODY',
            {},
            ['IMG', { alt: 'JavaScript: The Good Parts', src: 'b.png', title: 'VBScript: legacy' }],
            ['BUTTON', { 'aria-label': 'Javascript: run', formaction: 'javascript:x()' }, 'Run'],
            ['IMG', { srcset: 'a.png 1x, javascript:x() 2x' }],
            ['OBJECT', { data: 'javascript:x()' }],
            ['VIDEO', { poster: ' javascript:x()' }],
            ['TD', { background: 'javascript:x()' }],
            ['Q', { cite: 'vbscript:x' }],
            [
              'svg',
              {},
              ['a', { 'xlink:href': 'javascript:x()' }],
              ['set', { attributeName: 'href', to: 'javascript:x()' }],
            ],
            ['svg', {}, ['animate', { attributeName: 'href', values: '#a;javascript:x()', from: 'javascript:x()' }]],
          ],
        }),
      ],
      's1',
    );
    expect(html).toBe(
      '<body><img alt="JavaScript: The Good Parts" src="b.png" title="VBScript: legacy">' +
        '<button aria-label="Javascript: run">Run</button><img><object></object><video></video><td></td><q></q>' +
        '<svg><a></a><set attributeName="href"></set></svg><svg><animate attributeName="href"></animate></svg></body>',
    );
  });

  test('says each back-reference it cannot resolve', () => {
    let unresolved = 0;
    const html = renderSnapshotHtml(
      [snap({ snapshotName: 's2', html: ['HTML', {}, [[1, 0]], ['BODY', {}, [[2, 3]]]] })],
      's2',
      { onUnresolved: () => unresolved++ },
    );
    expect(unresolved).toBe(2);
    expect(html).toContain('[unresolved snapshot reference]');
  });

  test('drops tag and attribute names that would spill into the markup', () => {
    const html = renderSnapshotHtml(
      [
        snap({
          snapshotName: 's1',
          html: [
            'HTML',
            {},
            ['BODY', {}, ['DIV', { 'x onerror': 'alert(1)', id: 'ok' }], ['IMG SRC=X ONERROR=alert(1)', {}]],
          ],
        }),
      ],
      's1',
    );
    expect(html).toBe('<html><body><div id="ok"></div></body></html>');
  });

  test('drops script bodies but keeps the tag as a marker', () => {
    const html = renderSnapshotHtml(
      [snap({ snapshotName: 's1', html: ['HTML', {}, ['SCRIPT', {}, 'window.secret = "abc";']] })],
      's1',
    );
    expect(html).toBe('<html><script></script></html>');
  });

  test('empties an SVG <script> (recorded lower case) and drops its attributes', () => {
    const html = renderSnapshotHtml(
      [
        snap({
          snapshotName: 's1',
          html: ['HTML', {}, ['svg', {}, ['script', { href: '/evil.js' }, 'parent.postMessage("x", "*")']]],
        }),
      ],
      's1',
    );
    expect(html).toBe('<html><svg><script></script></svg></html>');
  });

  test('drops resource-hint links (modulepreload, preload, prefetch…) but keeps stylesheets and icons', () => {
    const html = renderSnapshotHtml(
      [
        snap({
          snapshotName: 's1',
          html: [
            'HTML',
            {},
            [
              'HEAD',
              {},
              ['LINK', { rel: 'modulepreload', crossorigin: '', href: '/dist/assets/chunk-a1.js' }],
              ['LINK', { rel: 'preload', as: 'font', href: '/font.woff2' }],
              ['LINK', { rel: 'dns-prefetch', href: '//cdn.example.com' }],
              ['LINK', { rel: 'stylesheet', crossorigin: '', href: '/dist/assets/index.css' }],
              ['LINK', { rel: 'icon', href: '/favicon.ico' }],
            ],
          ],
        }),
      ],
      's1',
    );
    expect(html).toBe(
      '<html><head><link rel="stylesheet" crossorigin="" href="/dist/assets/index.css"><link rel="icon" href="/favicon.ico"></head></html>',
    );
  });

  const styleHeavy = (): Parameters<typeof renderSnapshotHtml>[0] => [
    snap({
      snapshotName: 's1',
      html: [
        'HTML',
        {},
        ['HEAD', {}, ['STYLE', {}, '.a{color:red}'.repeat(500)], ['LINK', { rel: 'stylesheet', href: '/app.css' }]],
        ['BODY', {}, ['BUTTON', { style: 'color:blue' }, 'Go']],
      ],
    }),
  ];

  test('keeps inline <style> bodies by default (full fidelity)', () => {
    const html = renderSnapshotHtml(styleHeavy(), 's1');
    expect(html).toContain('.a{color:red}');
    expect(html).toContain('<link rel="stylesheet" href="/app.css">');
    expect(html).toContain('<button style="color:blue">Go</button>');
  });

  test('drops inline <style> bodies under dropStyles, keeping <link> and inline style attrs', () => {
    const html = renderSnapshotHtml(styleHeavy(), 's1', { dropStyles: true });
    expect(html).toContain('<style></style>');
    expect(html).not.toContain('color:red');
    expect(html).toContain('<link rel="stylesheet" href="/app.css">');
    expect(html).toContain('<button style="color:blue">Go</button>');
  });

  test('resolves back-references against the earlier snapshot of the same frame', () => {
    const first = snap({
      snapshotName: 's1',
      html: ['HTML', {}, ['BODY', {}, ['DIV', { id: 'stable' }, 'unchanged content']]],
    });
    // Post-order node list of s1: ['unchanged content', DIV, BODY, HTML] → DIV is index 1.
    const second = snap({
      snapshotName: 's2',
      html: ['HTML', {}, ['BODY', {}, [[1, 1]], ['P', {}, 'new']]],
    });
    const html = renderSnapshotHtml([first, second], 's2');
    expect(html).toBe('<html><body><div id="stable">unchanged content</div><p>new</p></body></html>');
  });

  test('resolves chained references (a ref whose target itself refs further back)', () => {
    const s1 = snap({ snapshotName: 's1', html: ['HTML', {}, ['DIV', {}, 'root text']] });
    // s1 nodes: ['root text', DIV, HTML] → DIV at 1
    const s2 = snap({ snapshotName: 's2', html: ['HTML', {}, ['MAIN', {}, [[1, 1]]]] });
    // s2 nodes (refs skipped): [MAIN, HTML] → MAIN at 0
    const s3 = snap({ snapshotName: 's3', html: ['HTML', {}, [[1, 0]]] });
    const html = renderSnapshotHtml([s1, s2, s3], 's3');
    expect(html).toBe('<html><main><div>root text</div></main></html>');
  });

  test('gives up on a chain whose references double at each snapshot, in a bounded time', () => {
    const snapshots = [snap({ snapshotName: 's0', html: ['HTML', {}, 'x'] })];
    // Each snapshot's two children are the whole of the snapshot before it: 2^40 nodes to write.
    for (let k = 1; k <= 40; k++) {
      snapshots.push(snap({ snapshotName: `s${k}`, html: ['B', {}, [[1, k === 1 ? 1 : 0]], [[1, k === 1 ? 1 : 0]]] }));
    }
    let tooLarge = 0;
    const started = performance.now();
    expect(renderSnapshotHtml(snapshots, 's40', { onTooLarge: () => tooLarge++ })).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(tooLarge).toBe(1);
    expect(extractDomSnapshot(traceData(snapshots), 1_500_000)).toEqual({ status: 'no-snapshot' });
    expect(performance.now() - started).toBeLessThan(4000);
  });

  test('gives up on a page that writes more than it may, a long text named again and again', () => {
    const text = 'x'.repeat(1_000_000);
    const refs = Array.from({ length: 100 }, () => [[1, 0]]);
    const first = snap({ snapshotName: 's0', html: ['P', {}, text] });
    expect(renderSnapshotHtml([first, snap({ snapshotName: 's1', html: ['DIV', {}, ...refs] })], 's1')).toBeNull();
    expect(renderSnapshotHtml([first, snap({ snapshotName: 's1', html: ['STYLE', {}, ...refs] })], 's1')).toBeNull();
    // Named a few times, it renders.
    const few = snap({ snapshotName: 's1', html: ['DIV', {}, [[1, 0]], [[1, 0]]] });
    expect(renderSnapshotHtml([first, few], 's1')).toHaveLength(2_000_000 + '<div></div>'.length);
  });

  test('emits a placeholder for unresolvable references instead of failing', () => {
    const html = renderSnapshotHtml([snap({ snapshotName: 's1', html: ['HTML', {}, ['BODY', {}, [[5, 99]]]] })], 's1');
    expect(html).toBe('<html><body><!-- [unresolved snapshot reference] --></body></html>');
  });

  test('returns null for an unknown snapshot name', () => {
    expect(renderSnapshotHtml([snap({ snapshotName: 's1' })], 'nope')).toBeNull();
  });

  test('prefers the main-frame snapshot when an iframe shares the name', () => {
    const iframe = snap({
      snapshotName: 's1',
      frameId: 'frame@iframe',
      isMainFrame: false,
      html: ['HTML', {}, ['BODY', {}, 'iframe content']],
    });
    const main = snap({ snapshotName: 's1', html: ['HTML', {}, ['BODY', {}, 'main content']] });
    expect(renderSnapshotHtml([iframe, main], 's1')).toContain('main content');
  });
});

describe('renderSnapshotHtml — live state', () => {
  // Node shapes as Playwright 1.60 to 1.63 record them.
  const body = (...children: unknown[]) => ['HTML', {}, ['BODY', {}, ...children]];
  const render = (html: unknown, extra: Partial<TraceFrameSnapshot> = {}) =>
    renderSnapshotHtml([snap({ snapshotName: 's1', html, ...extra })], 's1');

  test('writes back the value a field held, not the one it was served with', () => {
    expect(render(body(['INPUT', { __playwright_value_: 'Ada Lovelace', id: 'name', value: 'default' }]))).toContain(
      '<input id="name" value="Ada Lovelace">',
    );
    expect(render(body(['INPUT', { __playwright_value_: 'a "quoted" <b>', id: 'q' }]))).toContain(
      '<input id="q" value="a &quot;quoted&quot; &lt;b&gt;">',
    );
  });

  test('masks a password field, showing only whether it holds something', () => {
    const html = render(
      body(
        ['INPUT', { __playwright_value_: 'hunter2', id: 'pw', type: 'password' }],
        ['INPUT', { __playwright_value_: '', id: 'empty', type: 'PASSWORD', value: 'served-secret' }],
        ['INPUT', { id: 'served', type: 'password', value: 'served-secret' }],
      ),
    );
    expect(html).not.toContain('hunter2');
    expect(html).not.toContain('served-secret');
    expect(html).toContain(`<input id="pw" type="password" value="${PASSWORD_MASK}">`);
    expect(html).toContain('<input id="empty" type="PASSWORD" value="">');
    expect(html).toContain(`<input id="served" type="password" value="${PASSWORD_MASK}">`);
  });

  test('sets checkbox, radio and option state, and keeps their submitted values', () => {
    const html = render(
      body(
        [
          'INPUT',
          { __playwright_value_: 'on', __playwright_checked_: 'false', id: 'a', type: 'checkbox', checked: '' },
        ],
        ['INPUT', { __playwright_value_: 'x', __playwright_checked_: 'true', id: 'b', type: 'radio', value: 'x' }],
        ['INPUT', { __playwright_value_: 'C:\\fakepath\\a.txt', id: 'f', type: 'file' }],
        [
          'SELECT',
          {},
          ['OPTION', { __playwright_selected_: 'false', value: 'fr', selected: '' }, 'France'],
          ['OPTION', { __playwright_selected_: 'true', value: 'de' }, 'Germany'],
        ],
      ),
    );
    expect(html).toContain('<input id="a" type="checkbox">');
    expect(html).toContain('<input id="b" type="radio" value="x" checked="">');
    expect(html).toContain('<input id="f" type="file">');
    expect(html).toContain('<option value="fr">France</option><option value="de" selected="">Germany</option>');
  });

  test("replaces a textarea's served text with what it held", () => {
    expect(render(body(['TEXTAREA', { __playwright_value_: 'typed <notes>', id: 'n' }, 'initial']))).toContain(
      '<textarea id="n">typed &lt;notes></textarea>',
    );
    // The parser drops one newline right after the tag, so a leading one is doubled.
    expect(render(body(['TEXTAREA', { __playwright_value_: '\nsecond line' }]))).toContain(
      '<textarea>\n\nsecond line</textarea>',
    );
  });

  test('opens a recorded dialog and marks a modal one, a popover, scroll offsets and custom elements', () => {
    const html = render([
      'HTML',
      { __playwright_scroll_top_: '300' },
      [
        'BODY',
        { __playwright_custom_elements__: 'x-card,x-menu' },
        ['DIALOG', { __playwright_dialog_open_: 'modal', id: 'm' }],
        ['DIALOG', { __playwright_dialog_open_: 'true', id: 'n' }],
        ['DIALOG', { id: 'closed' }],
        ['DIV', { __playwright_popover_open_: 'true', popover: '' }],
        ['DIV', { __playwright_scroll_top_: '120', __playwright_scroll_left_: '8', id: 'list' }],
      ],
    ]);
    expect(html).toBe(
      '<html data-piwi-scroll-top="300"><body data-piwi-custom-elements="x-card,x-menu">' +
        '<dialog id="m" open="" data-piwi-modal=""></dialog><dialog id="n" open=""></dialog><dialog id="closed"></dialog>' +
        '<div popover="" data-piwi-popover-open=""></div>' +
        '<div id="list" data-piwi-scroll-top="120" data-piwi-scroll-left="8"></div></body></html>',
    );
  });

  test("marks the action's target: an empty mark, or 1.60's call id of the snapshot's own action", () => {
    const html = render(
      body(
        ['BUTTON', { __playwright_target__: '', id: 'empty' }],
        ['BUTTON', { __playwright_target__: 'call@26', id: 'own' }],
        ['BUTTON', { __playwright_target__: 'call@10', id: 'stale' }],
      ),
      { callId: 'call@26' },
    );
    expect(html).toContain('<button id="empty" data-piwi-target="">');
    expect(html).toContain('<button id="own" data-piwi-target="">');
    expect(html).toContain('<button id="stale">');
  });

  test('shows the image the page chose from its srcset', () => {
    expect(
      render(
        body(['IMG', { __playwright_current_src__: 'https://x/b@2x.png', src: '/a.png', srcset: '/b@2x.png 2x' }]),
      ),
    ).toContain('<img src="https://x/b@2x.png">');
  });

  test('writes a shadow root as a declarative one and an adopted stylesheet as a <style> where it applies', () => {
    const shadow = [
      'X-CARD',
      { id: 'wc' },
      [
        'template',
        { __playwright_shadow_root_: 'open' },
        ['B', { class: 't' }, 'shadow title'],
        ['SLOT'],
        ['template', { __playwright_style_sheet_: '.t { color: purple; }' }],
      ],
      ['SPAN', {}, 'light'],
    ];
    const tree = [
      'HTML',
      {},
      ['BODY', {}, shadow],
      ['template', { __playwright_style_sheet_: 'body { font: serif; }' }],
    ];
    expect(render(tree)).toBe(
      '<html><body><x-card id="wc"><template shadowrootmode="open"><b class="t">shadow title</b><slot></slot>' +
        '<style>.t { color: purple; }</style></template><span>light</span></x-card></body>' +
        '<style>body { font: serif; }</style></html>',
    );
    expect(renderSnapshotHtml([snap({ snapshotName: 's1', html: tree })], 's1', { dropStyles: true })).toContain(
      '<style></style></template>',
    );
  });

  test('resolves an adopted stylesheet an earlier snapshot recorded', () => {
    const first = snap({
      snapshotName: 's1',
      html: ['HTML', {}, ['BODY', {}], ['template', { __playwright_style_sheet_: 'p { color: red; }' }]],
    });
    // s1 nodes: [BODY, template, HTML] → the stylesheet is index 1.
    const second = snap({ snapshotName: 's2', html: ['HTML', {}, ['BODY', {}, 'new'], [[1, 1]]] });
    expect(renderSnapshotHtml([first, second], 's2')).toBe(
      '<html><body>new</body><style>p { color: red; }</style></html>',
    );
  });

  test('writes HTML <style> text raw, defanging only a closing tag; an SVG style stays escaped', () => {
    const html = render([
      'HTML',
      {},
      [
        'HEAD',
        {},
        ['STYLE', {}, '.card { & > .inner { content: "<"; } }'],
        ['STYLE', {}, 'a::after { content: "</style><script>x()</script>"; }'],
      ],
      ['BODY', {}, ['svg', {}, ['style', {}, 'a > b & c']]],
    ]);
    expect(html).toContain('<style>.card { & > .inner { content: "<"; } }</style>');
    expect(html).toContain('<style>a::after { content: "<\\/style><script>x()</script>"; }</style>');
    expect(html).toContain('<svg><style>a > b &amp; c</style></svg>');
  });

  const REFRESH = '<meta http-equiv="refresh" content="0;url=https://evil.test/">';

  test('escapes a style’s text inside SVG or MathML, whatever case it was recorded in, an adopted one too', () => {
    const html = render([
      'HTML',
      {},
      [
        'BODY',
        {},
        ['svg', {}, ['STYLE', {}, REFRESH]],
        ['MATH', {}, ['mi', {}, ['STYLE', {}, REFRESH]]],
        ['SVG', {}, ['TEMPLATE', { __playwright_style_sheet_: REFRESH }]],
        ['svg', {}, ['foreignObject', {}, ['DIV', {}, ['STYLE', {}, REFRESH]]]],
      ],
    ]);
    expect(html).not.toContain('<meta');
    expect(html).toContain(
      '<svg><style>&lt;meta http-equiv="refresh" content="0;url=https://evil.test/"></style></svg>',
    );
    // Out of SVG again, a style's text is raw.
    expect(render(['HTML', {}, ['svg', {}], ['STYLE', {}, 'a > b']])).toBe(
      '<html><svg></svg><style>a > b</style></html>',
    );
  });

  test('writes only the escaped text of an element whose content the browser reads as text', () => {
    const html = render([
      'HTML',
      {},
      [
        'BODY',
        {},
        ['NOSCRIPT', {}, ['STYLE', {}, `</noscript>${REFRESH}`], `</noscript>${REFRESH}`],
        ['TEXTAREA', {}, ['STYLE', {}, `</textarea>${REFRESH}`], 'Note'],
        ['XMP', {}, ['B', { title: `</xmp>${REFRESH}` }], ['TEMPLATE', { __playwright_style_sheet_: REFRESH }]],
        ['PLAINTEXT', {}, 'the rest'],
      ],
    ]);
    expect(html).not.toContain('<meta');
    expect(html).toBe(
      '<html><body>' +
        '<noscript>&lt;/noscript>&lt;meta http-equiv="refresh" content="0;url=https://evil.test/"></noscript>' +
        '<textarea>Note</textarea><xmp></xmp><pre>the rest</pre></body></html>',
    );
  });

  test('escapes the angle brackets of an attribute’s value', () => {
    expect(render(['P', { title: `</noscript>${REFRESH}` }])).toBe(
      '<p title="&lt;/noscript&gt;&lt;meta http-equiv=&quot;refresh&quot; content=&quot;0;url=https://evil.test/&quot;&gt;"></p>',
    );
  });

  test('writes a doctype that names a plain type alone', () => {
    const page = (doctype: string) =>
      renderSnapshotHtml([snap({ snapshotName: 's1', doctype, html: ['HTML', {}] })], 's1');
    expect(page('html')).toBe('<!DOCTYPE html>\n<html></html>');
    expect(page('HTML')).toBe('<!DOCTYPE HTML>\n<html></html>');
    expect(page(`html>${REFRESH}<svg`)).toBe('<html></html>');
    expect(page('html PUBLIC "-//W3C//DTD HTML 4.01//EN"')).toBe('<html></html>');
  });
});

describe('collectStylesheetLinks', () => {
  test('returns unique stylesheet hrefs and ignores non-stylesheet links', () => {
    const html =
      '<head>' +
      '<link rel="stylesheet" href="/a.css">' +
      "<link rel='stylesheet' href='/b.css'>" +
      '<link rel="preload" as="style" href="/c.css">' + // not rel=stylesheet
      '<link rel="icon" href="/favicon.ico">' +
      '<link rel="stylesheet" href="/a.css">' + // dupe
      '<link rel="stylesheet">' + // no href
      '</head>';
    expect(collectStylesheetLinks(html)).toEqual([
      { href: '/a.css', media: null },
      { href: '/b.css', media: null },
    ]);
  });

  test('matches a stylesheet token among several rel values and a bare href', () => {
    expect(collectStylesheetLinks('<link rel="preload stylesheet" href=bare.css>')).toEqual([
      { href: 'bare.css', media: null },
    ]);
  });

  test('carries each link media query', () => {
    expect(
      collectStylesheetLinks('<link href="/m.css" rel="stylesheet" media="screen and (max-width: 599px)">'),
    ).toEqual([{ href: '/m.css', media: 'screen and (max-width: 599px)' }]);
  });
});

describe('mediaMatchesViewport', () => {
  const desktop = { width: 1280, height: 800 };

  test('reads min/max width and height bounds against the recorded viewport', () => {
    expect(mediaMatchesViewport('screen and (max-width: 599px)', desktop)).toBe(false);
    expect(mediaMatchesViewport('screen and (min-width: 600px) and (max-width: 1199px)', desktop)).toBe(false);
    expect(mediaMatchesViewport('screen and (min-width: 1200px)', desktop)).toBe(true);
    expect(mediaMatchesViewport('(min-width: 75em)', desktop)).toBe(true); // 1200px
    expect(mediaMatchesViewport('(max-height: 700px)', desktop)).toBe(false);
  });

  test('handles media types, comma lists, not and only', () => {
    expect(mediaMatchesViewport('print', desktop)).toBe(false);
    expect(mediaMatchesViewport('all', desktop)).toBe(true);
    expect(mediaMatchesViewport('print, (min-width: 1000px)', desktop)).toBe(true);
    expect(mediaMatchesViewport('not print', desktop)).toBe(true);
    expect(mediaMatchesViewport('only screen and (max-width: 600px)', desktop)).toBe(false);
  });

  test('counts a query it cannot read, or an unknown viewport, as applying', () => {
    expect(mediaMatchesViewport('(orientation: portrait)', desktop)).toBe(true);
    expect(mediaMatchesViewport('(width >= 2000px)', desktop)).toBe(true);
    expect(mediaMatchesViewport('screen and (max-width: 599px)')).toBe(true);
  });
});

describe('inlineStylesheets', () => {
  test('replaces matching stylesheet links in place, leaving unmatched ones alone', () => {
    const html = '<head><link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/missing.css"></head>';
    const out = inlineStylesheets(html, { '/app.css': 'body{color:red}' });
    expect(out).toContain('<style>body{color:red}</style>');
    expect(out).not.toContain('href="/app.css"');
    // Unknown sheet stays as a link (its href may still resolve; no worse off).
    expect(out).toContain('<link rel="stylesheet" href="/missing.css">');
  });

  test('preserves the media attribute on the inlined style', () => {
    const html = '<link rel="stylesheet" href="/print.css" media="print">';
    expect(inlineStylesheets(html, { '/print.css': 'a{}' })).toBe('<style media="print">a{}</style>');
  });

  test('defangs a stray </style> in the CSS so it cannot break out of the tag', () => {
    const css = '.x{content:"</style><script>alert(1)</script>"}';
    const out = inlineStylesheets('<link rel="stylesheet" href="x">', { x: css });
    expect(out).not.toContain('</style><script>'); // the closing tag can't break out
    expect(out).toContain('<\\/style>');
  });

  test('does NOT mask embedded data URIs — masking is the caller-side job before assets are inlined', () => {
    // inlineStylesheets is purely structural now; a base64 background image the
    // asset-inliner embedded must survive untouched (maskCssText scrubs secrets
    // beforehand, leaving data: URIs alone).
    const css = '.y{background:url("data:image/png;base64,iVBORw0KGgoAAAA==")}';
    expect(inlineStylesheets('<link rel="stylesheet" href="x">', { x: css })).toContain('iVBORw0KGgoAAAA==');
  });

  test('stops inlining once the CSS budget is spent, keeping later links intact', () => {
    const html = '<link rel="stylesheet" href="/a.css"><link rel="stylesheet" href="/b.css">';
    const out = inlineStylesheets(html, { '/a.css': 'aaaa', '/b.css': 'bbbb' }, 4);
    expect(out).toContain('<style>aaaa</style>'); // first fits the budget of 4
    expect(out).toContain('<link rel="stylesheet" href="/b.css">'); // second exceeds it → left as a link
  });

  test('is a no-op when there is nothing to inline', () => {
    expect(inlineStylesheets('<link rel="stylesheet" href="/a.css">', {})).toBe(
      '<link rel="stylesheet" href="/a.css">',
    );
  });
});

describe('parseResourceSnapshots', () => {
  const line = (url: string, sha1: string | null, mimeType?: string) =>
    JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        request: { url },
        response: { content: sha1 ? { _sha1: sha1, ...(mimeType ? { mimeType } : {}) } : {} },
      },
    });

  test('maps resource URLs to their content hash + MIME, ignoring other events and lines without a hash', () => {
    const text = [
      line('http://app/main.css', 'aaa.css', 'text/css'),
      JSON.stringify({ type: 'context-options' }), // unrelated event
      'not json at all',
      line('http://app/no-hash.css', null), // response carries no _sha1
    ].join('\n');
    const map = parseResourceSnapshots([text]);
    expect(map.get('http://app/main.css')).toEqual({ sha1: 'aaa.css', mimeType: 'text/css' });
    expect(map.has('http://app/no-hash.css')).toBe(false);
    expect(map.size).toBe(1);
  });

  test('records an undefined MIME when the response did not carry one', () => {
    expect(parseResourceSnapshots([line('http://app/x.woff2', 'f.woff2')]).get('http://app/x.woff2')).toEqual({
      sha1: 'f.woff2',
      mimeType: undefined,
    });
  });

  test('later snapshots win for a repeated URL', () => {
    const text = [line('http://app/x.css', 'old.css'), line('http://app/x.css', 'new.css')].join('\n');
    expect(parseResourceSnapshots([text]).get('http://app/x.css')?.sha1).toBe('new.css');
  });

  test('reads the v9 `_file` body ref (resources/-prefixed) as well as the v8 `_sha1`', () => {
    // Playwright's current trace format renamed `_sha1` to `_file` and prefixes
    // the ZIP directory; both must reduce to the same bare pool/zip filename.
    const v9 = JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        request: { url: 'http://app/app.css' },
        response: { content: { _file: 'resources/26b1a9ce.css', mimeType: 'text/css' } },
      },
    });
    expect(parseResourceSnapshots([v9]).get('http://app/app.css')).toEqual({
      sha1: '26b1a9ce.css',
      mimeType: 'text/css',
    });
  });
});

describe('reading CSS and markup in linear time', () => {
  /** How long `read` takes, in milliseconds. */
  const took = (read: () => unknown) => {
    const started = performance.now();
    read();
    return performance.now() - started;
  };
  const page = (css: string) =>
    renderSnapshotHtml(
      [
        snap({
          snapshotName: 's1',
          html: ['HTML', {}, ['HEAD', {}, ['STYLE', {}, css]], ['BODY', {}, ['IMG', { src: '/a.png' }]]],
        }),
      ],
      's1',
    )!;

  test('reads 200,000 characters of url() and @import that never close well under a second', () => {
    for (const css of [
      'url("'.repeat(40_000),
      "url('".repeat(40_000),
      'url('.repeat(50_000),
      '@import url('.repeat(17_000),
      '@import "'.repeat(22_000),
    ]) {
      expect(took(() => collectCssUrls(css))).toBeLessThan(500);
      expect(took(() => inlineCssUrls(css, { x: 'y' }))).toBeLessThan(500);
      expect(took(() => stripNetworkReferences(`<style>${css}</style>`))).toBeLessThan(500);
    }
  });

  test('reads a page whose style holds 200,000 characters of tags that never close well under a second', () => {
    for (const css of ['<img "'.repeat(33_000), `<link ${'rel=x '.repeat(33_000)}`, '<link'.repeat(40_000)]) {
      const html = page(css);
      expect(took(() => collectImageSources(html))).toBeLessThan(500);
      expect(took(() => inlineImageSources(html, { '/a.png': 'data:image/png;base64,AA==' }))).toBeLessThan(500);
      expect(took(() => collectStylesheetLinks(html))).toBeLessThan(500);
      expect(took(() => inlineStylesheets(html, { x: 'y' }))).toBeLessThan(500);
    }
    // A tag in a style's text is CSS, never markup.
    const html = page('<img src="/b.png"><link rel="stylesheet" href="/x.css">');
    expect([...collectImageSources(html).keys()]).toEqual(['/a.png']);
    expect(collectStylesheetLinks(html)).toEqual([]);
  });

  test('reads url() as before: quoted with the quote inside, bare, spaced, in any case', () => {
    const css =
      'a{background:url("a"b")} b{src:URL( \'c.woff\' )} c{x:url( d.png )} d{x:url("e\nf")} e{x:url()} f{x:url(g h)}';
    expect([...collectCssUrls(css).keys()]).toEqual(['a"b', 'c.woff', 'd.png']);
    expect(inlineCssUrls(css, { 'c.woff': 'data:font/woff;base64,AA==', 'd.png': 'data:image/png;base64,AA==' })).toBe(
      'a{background:url("a"b")} b{src:url("data:font/woff;base64,AA==")} c{x:url("data:image/png;base64,AA==")}' +
        ' d{x:url("e\nf")} e{x:url()} f{x:url(g h)}',
    );
  });
});

describe('collectCssUrls / inlineCssUrls', () => {
  test('counts each url() target, skipping data: and in-document refs', () => {
    const css =
      '@font-face{src:url("/f/inter.woff2") format("woff2")}' +
      '.a{background:url(/img/bg.png)}' +
      ".b{background:url('/img/bg.png')}" + // dupe of the same target
      '.c{background:url(data:image/gif;base64,AAAA)}' + // already inline
      '.d{filter:url(#blur)}' + // in-document ref
      '.e{background:url(/img/sprite.svg#star)}' + // fragment-addressed: an SVG one is not inlined
      '@font-face{src:url(/f/old.eot?#iefix)}';
    expect([...collectCssUrls(css)]).toEqual([
      ['/f/inter.woff2', 1],
      ['/img/bg.png', 2],
      ['/img/sprite.svg#star', 1],
      ['/f/old.eot?#iefix', 1],
    ]);
  });

  test('rewrites only the targets present in the replacement map, double-quoting them', () => {
    const css = ".a{background:url(/img/bg.png)}.b{src:url('/f/x.woff2')}";
    const out = inlineCssUrls(css, { '/img/bg.png': 'data:image/png;base64,PNG' });
    expect(out).toContain('url("data:image/png;base64,PNG")');
    expect(out).toContain("url('/f/x.woff2')"); // untouched — no replacement supplied
  });
});

describe('collectImageSources / inlineImageSources', () => {
  const html =
    '<img src="/a.png" alt="A"><img alt="x > y" src="/q.png?w=1&amp;h=2">' +
    '<img src="/a.png"><img src="data:image/gif;base64,AAAA"><p src="/not-an-img.png"></p>';

  test('counts each <img src> URL, unescaped, skipping data: URIs and other tags', () => {
    expect([...collectImageSources(html)]).toEqual([
      ['/a.png', 2],
      ['/q.png?w=1&h=2', 1],
    ]);
  });

  test('rewrites only the sources present in the replacement map', () => {
    const out = inlineImageSources(html, { '/q.png?w=1&h=2': 'data:image/png;base64,Q' });
    expect(out).toContain('<img alt="x > y" src="data:image/png;base64,Q">');
    expect(out).toContain('<img src="/a.png" alt="A">');
  });
});

describe('maskCssText', () => {
  test('scrubs JWT/long-hex secrets but leaves data: URIs alone', () => {
    const css =
      '.a{--t:"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpM"}' +
      '.b{content:"4a7d1ed414474e4033ac29ccb8653d9b4a7d1ed414474e40"}' +
      '.c{background:url("data:image/png;base64,iVBORw0KGgoAAAA==")}';
    const out = maskCssText(css);
    expect(out).toContain('[masked-token]');
    expect(out).toContain('[masked-hex]');
    expect(out).toContain('data:image/png;base64,iVBORw0KGgoAAAA=='); // asset preserved
  });

  test('never masks inside an embedded data: URI — a zero run reads as long hex', () => {
    // 30 zero bytes encode as forty 'A's, which the case-insensitive hex mask matches.
    const b64 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.alloc(30), Buffer.from([0xfb, 0xff])]).toString(
      'base64',
    );
    const css = `@font-face{src:url("data:font/woff2;base64,${b64}")}`;
    expect(maskCssText(css)).toBe(css);
  });
});

describe('sanitizeDomSnapshot', () => {
  test('masks base64 data URIs, JWTs and long hex tokens', () => {
    const input =
      '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==">' +
      '<div data-auth="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpM">' +
      '<span>4a7d1ed414474e4033ac29ccb8653d9b4a7d1ed414474e40</span>';
    const { html, truncated } = sanitizeDomSnapshot(input, 10_000);
    expect(html).toContain('data:[masked]');
    expect(html).toContain('[masked-token]');
    expect(html).toContain('[masked-hex]');
    expect(html).not.toContain('iVBORw0KGgo');
    expect(html).not.toContain('eyJhbGciOiJIUzI1NiI');
    expect(truncated).toBe(false);
  });

  test('caps the output with a truncation marker', () => {
    const { html, truncated } = sanitizeDomSnapshot('<div>' + 'x'.repeat(500) + '</div>', 100);
    expect(truncated).toBe(true);
    expect(html.length).toBeLessThan(150);
    expect(html).toContain('<!-- [truncated] -->');
  });

  describe('the cut leaves what follows it read as markup', () => {
    const cut = (input: string, cap: number) => cutRenderedMarkup(input, cap);

    test('never inside a tag or an attribute value', () => {
      const input = '<div>ab</div><a href="https://x.test/a" title="b">c</a>';
      expect(cut(input, input.indexOf('x.test'))).toBe('<div>ab</div>');
      expect(cut(input, input.indexOf('<a') + 1)).toBe('<div>ab</div>');
      expect(cut(input, input.indexOf('<a'))).toBe('<div>ab</div>');
    });

    test('closes a style the cut lands in', () => {
      const input = '<head><style>body { color: red } p { margin: 0 }</style></head><body>x</body>';
      expect(cut(input, input.indexOf('p {'))).toBe('<head><style>body { color: red } </style>');
      expect(cut(input, input.indexOf('</style>') + 3)).toBe(
        '<head><style>body { color: red } p { margin: 0 }</style>',
      );
    });

    test('closes a textarea, a title and a noscript, never splitting a character reference', () => {
      const textarea = '<form><textarea>a &amp; b &lt; c</textarea></form>';
      expect(cut(textarea, textarea.indexOf('amp;') + 2)).toBe('<form><textarea>a </textarea>');
      const title = '<head><title>Orders &amp; returns</title></head>';
      expect(cut(title, title.indexOf('returns'))).toBe('<head><title>Orders &amp; </title>');
      const noscript = '<body><noscript>Enable JavaScript</noscript><p>x</p></body>';
      expect(cut(noscript, noscript.indexOf('JavaScript'))).toBe('<body><noscript>Enable </noscript>');
    });

    test('closes the empty script the renderer leaves', () => {
      const input = '<svg></svg><script></script><p>after</p>';
      expect(cut(input, input.indexOf('</script>') + 2)).toBe('<svg></svg><script></script>');
    });

    test('closes an open svg, math or template, a style inside svg being markup', () => {
      const svg = '<body><svg><g><style>.a { fill: red }</style><text>Total &amp; tax</text></g></svg></body>';
      expect(cut(svg, svg.indexOf('fill'))).toBe('<body><svg><g><style>.a { </svg>');
      expect(cut(svg, svg.indexOf('tax'))).toBe(
        '<body><svg><g><style>.a { fill: red }</style><text>Total &amp; </svg>',
      );
      const shadow =
        '<div><template shadowrootmode="open"><style>:host { x: 1 }</style><math><mi>x</mi></math></template></div>';
      expect(cut(shadow, shadow.indexOf('x: 1'))).toBe(
        '<div><template shadowrootmode="open"><style>:host { </style></template>',
      );
      expect(cut(shadow, shadow.indexOf('<mi>') + 5)).toBe(
        '<div><template shadowrootmode="open"><style>:host { x: 1 }</style><math><mi>x</mi></math></template>',
      );
    });

    test('closes a raw-text element inside an SVG or MathML integration point, where the parser reads HTML', () => {
      const foreignObject = '<body><svg><foreignobject><div><style>.a{color:red}</style></div></foreignobject></svg>';
      expect(cut(foreignObject, foreignObject.indexOf('color'))).toBe(
        '<body><svg><foreignobject><div><style>.a{</style></foreignobject></svg>',
      );
      const mi = '<body><math><mi><style>.a{color:red}</style>x</mi></math>';
      expect(cut(mi, mi.indexOf('color'))).toBe('<body><math><mi><style>.a{</style></mi></math>');
      const desc = '<body><svg><desc><noscript>abc def</noscript></desc></svg>';
      expect(cut(desc, desc.indexOf('def'))).toBe('<body><svg><desc><noscript>abc </noscript></desc></svg>');
      const annotation = '<math><annotation-xml encoding="text/html"><xmp>abc def</xmp></annotation-xml></math>';
      expect(cut(annotation, annotation.indexOf('def'))).toBe(
        '<math><annotation-xml encoding="text/html"><xmp>abc </xmp></annotation-xml></math>',
      );
    });

    test('reads an svg right inside an annotation-xml as SVG, whatever its encoding', () => {
      const page =
        '<body><math><annotation-xml encoding="image/svg+xml"><svg><foreignobject><textarea>abc def ghi</textarea>' +
        '</foreignobject></svg></annotation-xml></math></body>';
      expect(cut(page, page.indexOf('def'))).toBe(
        '<body><math><annotation-xml encoding="image/svg+xml"><svg><foreignobject><textarea>abc </textarea>' +
          '</foreignobject></svg></annotation-xml></math>',
      );
    });

    test('lets an end tag close nothing past an element that holds HTML, as the parser does', () => {
      const page =
        '<body><math><mi><span><math><div>x</div></math></span></mi><mrow>some text here</mrow></math></body>';
      expect(cut(page, page.indexOf('text here'))).toBe(
        '<body><math><mi><span><math><div>x</div></math></span></mi><mrow>some </math>',
      );
    });

    test('reads a font tag as ending MathML content by its attributes, never by text in a value', () => {
      const quoted = '<body><math><font title=" size=1"><mrow>some text</mrow></font></math></body>';
      expect(cut(quoted, quoted.indexOf('text'))).toBe('<body><math><font title=" size=1"><mrow>some </math>');
      const sized = '<body><math><font size="1"><style>.a{x:1}</style></font></math></body>';
      expect(cut(sized, sized.indexOf('x:1'))).toBe('<body><math><font size="1"><style>.a{</style>');
    });

    test('reads deeply nested markup in time that grows with its length', () => {
      const nested = '<template><svg>'.repeat(5000) + '<g>x</g>' + '</svg></template>'.repeat(5000);
      const page = nested.repeat(30) + 'x'.repeat(100_000);
      const started = performance.now();
      expect(cut(page, page.length - 50_000)).toBe(page.slice(0, page.length - 50_000));
      expect(performance.now() - started).toBeLessThan(2000);
    });

    test('reads an HTML tag that ends SVG content as HTML, and a cap of 0 or less as an empty cut', () => {
      const breakout = '<body><svg><g><div>broke</div><style>.c{x:1}</style></g></svg>';
      expect(cut(breakout, breakout.indexOf('x:1'))).toBe('<body><svg><g><div>broke</div><style>.c{</style>');
      expect(cut('<p>x</p>', 0)).toBe('');
      expect(cut('<p>x</p>', -5)).toBe('');
    });

    test('at every position of a page, no tag is left open and every enclosing element is closed', () => {
      const pages = [
        '<!DOCTYPE html>\n<html><head><title>A &amp; B</title><style>p::before { content: "<"; }</style></head>' +
          '<body><!-- [unresolved snapshot reference] --><p class="x" data-v="a&quot;b">One &lt; two</p>' +
          '<textarea>x &gt; y</textarea><template shadowrootmode="open"><style>b{}</style><svg><g>c</g></svg>' +
          '<script></script></template><math><mi>z</mi></math><noscript>n</noscript></body></html>',
        '<body><svg><foreignobject><div><style>.a{color:red}</style><p>t</p></div></foreignobject><g>q</g></svg></body>',
        '<body><math><mi><style>.a{color:red}</style>x</mi><mo>+</mo></math><p>after</p></body>',
        '<body><svg><foreignobject><textarea>abc</textarea><iframe>i f</iframe></foreignobject></svg></body>',
        '<body><svg><desc><noscript>abc def</noscript></desc><title><title>in</title>x</title></svg></body>',
        '<math><annotation-xml encoding="text/html"><xmp>a b</xmp></annotation-xml></math>',
      ];
      const tags = ['style', 'title', 'textarea', 'noscript', 'iframe', 'xmp', 'script', 'template', 'svg', 'math'];
      for (const page of pages) {
        for (let cap = 0; cap < page.length; cap++) {
          const out = cut(page, cap);
          expect(out.lastIndexOf('<')).toBeLessThanOrEqual(out.lastIndexOf('>'));
          for (const tag of [...tags, 'foreignobject', 'desc', 'mi', 'annotation-xml']) {
            const opened = out.split(new RegExp(`<${tag}[\\s>]`)).length;
            expect(out.split(`</${tag}>`).length, `<${tag}> cut at ${cap} of ${page}`).toBe(opened);
          }
        }
      }
    });

    test('sanitizeDomSnapshot cuts on such a boundary', () => {
      const { html } = sanitizeDomSnapshot(`<style>${'a{}'.repeat(100)}</style><p>x</p>`, 100);
      expect(html).toMatch(/<\/style>\n<!-- \[truncated\] -->$/);
    });
  });

  describe('keepInlineImages (the rendered page views)', () => {
    const zeroRun = Buffer.concat([Buffer.from([0x89, 0x50]), Buffer.alloc(30), Buffer.from([0x4e, 0x47])]).toString(
      'base64',
    );
    const png = `data:image/png;base64,${zeroRun}`;

    test('keeps inline data:image URIs intact, masking everything else as usual', () => {
      const input =
        `<img src="${png}"><div style="background:url(${png})"></div>` +
        '<a href="data:application/pdf;base64,JVBERi0xLjQK">pdf</a>' +
        '<span>4a7d1ed414474e4033ac29ccb8653d9b4a7d1ed414474e40</span>';
      const { html } = sanitizeDomSnapshot(input, 10_000, { keepInlineImages: true });
      expect(html).toBe(
        `<img src="${png}"><div style="background:url(${png})"></div>` +
          '<a href="data:[masked]">pdf</a><span>[masked-hex]</span>',
      );
    });

    test('masks an inline image over the per-image limit', () => {
      const huge = `data:image/png;base64,${'Q'.repeat(250_000)}`;
      const { html } = sanitizeDomSnapshot(`<img src="${huge}">`, 1_000_000, { keepInlineImages: true });
      expect(html).toBe('<img src="data:[masked]">');
    });

    test('kept images do not count against the cap, and one the cap cuts off is dropped', () => {
      const big = `data:image/png;base64,${'Q'.repeat(150_000)}`;
      const fits = sanitizeDomSnapshot(`<p>a</p><img src="${big}">`, 100, { keepInlineImages: true });
      expect(fits.truncated).toBe(false);
      expect(fits.html).toContain(big);
      const cut = sanitizeDomSnapshot(`<p>${'x'.repeat(200)}</p><img src="${big}">`, 100, { keepInlineImages: true });
      expect(cut.truncated).toBe(true);
      expect(cut.html).not.toContain('\u0000');
    });
  });
});

describe('renderAriaSnapshotHtml', () => {
  test('renders each node with data-role/data-name plus real ARIA attrs for the picker', () => {
    const html = renderAriaSnapshotHtml('- button "Submit"\n- heading "Title" [level=2]')!;
    expect(html).toContain('data-role="button"');
    expect(html).toContain('data-name="Submit"');
    // Real ARIA attributes so the picker probe resolves getByRole('button', { name }).
    expect(html).toContain('role="button"');
    expect(html).toContain('aria-label="Submit"');
    expect(html).toContain('data-role="heading"');
    expect(html).toContain('aria-level="2"');
    // Rendered as a tree, not a flat list.
    expect(html).toContain('pw-node');
  });

  test('nests children under their parent inside a tree container', () => {
    const html = renderAriaSnapshotHtml('- navigation "Main":\n  - link "Home"\n  - link "About"')!;
    const body = html.slice(html.indexOf('<body>'));
    // The parent row is followed by a children container holding both links.
    expect(body).toMatch(/data-name="Main"[^]*pw-children[^]*data-name="Home"[^]*data-name="About"/);
    expect((body.match(/data-role="link"/g) ?? []).length).toBe(2);
  });

  test('renders a heading state marker as a badge without polluting the name', () => {
    const html = renderAriaSnapshotHtml('- button "Save" [disabled]')!;
    expect(html).toContain('data-name="Save"');
    expect(html).toContain('data-badges="disabled"');
  });

  test('renders text nodes as pickable text (getByText) with no role locator', () => {
    const html = renderAriaSnapshotHtml('- text: Hello world')!;
    expect(html).toContain('data-pw-text');
    expect(html).toContain('data-pw-pick');
    expect(html).toContain('Hello world');
    // No aria-label / standalone role attribute (getByRole) for a bare text node.
    const body = html.slice(html.indexOf('<body>'));
    expect(body).not.toContain('aria-label=');
    expect(body).not.toMatch(/\srole=/); // data-role is fine; a real `role=` is not
  });

  test('does not leak its own styling classes onto pickable rows (no class= to probe)', () => {
    // The picker probes the picked element's `class`; ARIA rows must carry none,
    // or every pick would offer a bogus `locator('.pw-row')` alternative.
    const html = renderAriaSnapshotHtml('- button "Go"')!;
    const body = html.slice(html.indexOf('<body>'));
    expect(body).not.toContain('class=');
  });

  test('hoists nameless generic wrappers so their children stay at the top level', () => {
    const html = renderAriaSnapshotHtml('- generic:\n  - button "Go"')!;
    expect(html).toContain('data-role="button"');
    expect(html).not.toContain('data-role="generic"');
  });

  test('returns null when the ARIA snapshot yields no candidates', () => {
    expect(renderAriaSnapshotHtml('')).toBeNull();
    expect(renderAriaSnapshotHtml('not a yaml list at all')).toBeNull();
  });

  test('escapes the untrusted accessible name in both text and attribute contexts', () => {
    // `<` would inject markup into the chip text; `"` would break out of data-name.
    const html = renderAriaSnapshotHtml('- button "a\\"b<img src=x onerror=alert(1)>"')!;
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
    expect(html).toContain('data-name="a&quot;b'); // quote escaped inside the attribute
  });

  // The demo picker renders these seeded ARIA snapshots (scripts/generate-demo-seed.mjs
  // `ariaSnapshotForCluster`) for failure clusters without a trace. Verify the exact
  // shapes — nested indentation, `[disabled]` markers, trailing `:` — parse into the
  // pickable chips the picker needs, so trace-less clusters aren't blank in the demo.
  test('renders the seeded strict-mode cluster snapshot into pickable button chips', () => {
    const html = renderAriaSnapshotHtml(
      '- document:\n  - button "Primary"\n  - button "Disabled" [disabled]\n  - button "Loading"',
    )!;
    expect(html).toContain('data-name="Primary"');
    expect(html).toContain('data-name="Disabled"'); // the `[disabled]` marker is ignored
    expect(html).toContain('data-name="Loading"');
    expect((html.match(/data-role="button"/g) ?? []).length).toBe(3);
  });

  test('renders the seeded getByLabel checkout cluster snapshot into pickable field chips', () => {
    const html = renderAriaSnapshotHtml(
      '- document:\n  - form "Checkout":\n    - combobox "Contact method"\n' +
        '    - textbox "Card number"\n    - textbox "Expiry date"\n    - textbox "CVV"\n    - button "Pay"',
    )!;
    expect(html).toContain('data-role="combobox"');
    expect(html).toContain('data-name="Contact method"');
    expect((html.match(/data-role="textbox"/g) ?? []).length).toBe(3);
    expect(html).toContain('data-name="Pay"');
  });
});

describe('resolveCaseDomSnapshot', () => {
  test('falls back to the ARIA tree when there is no trace', async () => {
    const res = await resolveCaseDomSnapshot(null, '- button "Go"');
    expect(res.status).toBe('ok');
    expect(res.snapshotName).toBe('aria-fallback');
    expect(res.source).toBe('aria');
    expect(res.availableSources).toEqual(['aria']);
    expect(res.html).toContain('data-role="button"');
  });

  test('source:aria renders the ARIA tree without parsing the trace, and lists both sources', async () => {
    // A trace path is present, but source:aria short-circuits before touching it,
    // so the toggle can still offer to switch back to the DOM view.
    const res = await resolveCaseDomSnapshot('demo/trace.zip', '- button "Go"', undefined, { source: 'aria' });
    expect(res.status).toBe('ok');
    expect(res.source).toBe('aria');
    expect(res.availableSources).toEqual(['dom', 'aria']);
    expect(res.html).toContain('data-role="button"');
  });

  test('returns no-trace when neither a trace nor an ARIA snapshot exists', async () => {
    expect((await resolveCaseDomSnapshot(null, null)).status).toBe('no-trace');
    expect((await resolveCaseDomSnapshot(null, 'no candidates here')).status).toBe('no-trace');
  });
});

describe('extractDomSnapshot — styled/lean two-pass', () => {
  // A page whose inline <style> dwarfs the body, with the body content last.
  const bigStyle = '.x{color:red}'.repeat(4000); // ~52k chars
  const page = (): TraceFrameSnapshot[] => [
    snap({
      snapshotName: 'after@call@1',
      viewport: { width: 1280, height: 720 },
      html: ['HTML', {}, ['HEAD', {}, ['STYLE', {}, bigStyle]], ['BODY', {}, ['BUTTON', {}, 'Click me']]],
    }),
  ];

  test('keeps inline styles when the styled render fits under the cap, and returns the viewport', () => {
    const res = extractDomSnapshot(traceData(page()), 1_000_000);
    expect(res.status).toBe('ok');
    expect(res.truncated).toBe(false);
    expect(res.html).toContain('.x{color:red}'); // styles preserved
    expect(res.html).toContain('<button>Click me</button>');
    expect(res.viewport).toEqual({ width: 1280, height: 720 });
  });

  test('surfaces the frame URL of the rendered snapshot (the base for stylesheet inlining)', () => {
    const frames: TraceFrameSnapshot[] = [
      snap({
        snapshotName: 'after@call@1',
        frameUrl: 'http://127.0.0.1:42589/checkout',
        html: ['HTML', {}, ['BODY', {}, ['BUTTON', {}, 'Pay']]],
      }),
    ];
    expect(extractDomSnapshot(traceData(frames), 1_000_000).frameUrl).toBe('http://127.0.0.1:42589/checkout');
  });

  test('falls back to a lean render (styles dropped) so the body survives a tiny cap', () => {
    // Cap smaller than the inline CSS — a styled render would truncate the body away.
    const res = extractDomSnapshot(traceData(page()), 5_000);
    expect(res.status).toBe('ok');
    expect(res.truncated).toBe(false); // lean render fits
    expect(res.html).toContain('<style></style>'); // CSS dropped
    expect(res.html).not.toContain('.x{color:red}');
    expect(res.html).toContain('<button>Click me</button>'); // body preserved
  });
});

describe('pointerAt — where the mouse was', () => {
  const action = (callId: string, point?: { x: number; y: number }, pageId?: string): TraceAction => ({
    callId,
    apiName: 'Frame.click',
    startTime: 0,
    ...(point ? { point } : {}),
    ...(pageId ? { pageId } : {}),
  });
  const actions = [
    action('call@1', { x: 10, y: 20 }),
    action('call@2'),
    action('call@3', { x: 30, y: 40 }),
    action('call@4'),
  ];
  const at = (callId: string, phase: string, pageId?: string) =>
    snap({ callId, phase, snapshotName: `${phase}@${callId}`, ...(pageId ? { pageId } : {}) });

  test('is the last pointer action up to the snapshot, its own included unless before it', () => {
    const data = { actions, frameSnapshots: [] };
    expect(pointerAt(data, at('call@3', 'after'))).toEqual({ x: 30, y: 40 });
    expect(pointerAt(data, at('call@3', 'action'))).toEqual({ x: 30, y: 40 });
    expect(pointerAt(data, at('call@3', 'before'))).toEqual({ x: 10, y: 20 });
    expect(pointerAt(data, at('call@4', 'after'))).toEqual({ x: 30, y: 40 });
    expect(pointerAt(data, at('call@1', 'before'))).toBeNull();
    expect(pointerAt(data, at('call@9', 'after'))).toBeNull();
  });

  test('reads the call id and phase from a 1.60–1.62 snapshot name', () => {
    const named = snap({ snapshotName: 'input@call@3' });
    expect(pointerAt({ actions, frameSnapshots: [] }, named)).toEqual({ x: 30, y: 40 });
  });

  test("skips another page's mouse, the page read from the action or from its snapshots", () => {
    const twoPages = [action('call@1', { x: 10, y: 20 }, 'page@1'), action('call@2', { x: 99, y: 99 })];
    const frameSnapshots = [at('call@2', 'after', 'page@2')];
    expect(pointerAt({ actions: twoPages, frameSnapshots }, at('call@2', 'after', 'page@1'))).toEqual({ x: 10, y: 20 });
    expect(pointerAt({ actions: twoPages, frameSnapshots }, at('call@2', 'after', 'page@2'))).toEqual({ x: 99, y: 99 });
  });

  test('extractDomSnapshot hands the frame the point on <html>', () => {
    const data: ParsedTraceData = {
      ...traceData([at('call@3', 'after')]),
      actions,
    };
    expect(extractDomSnapshot(data, 1_000_000).html).toBe('<html data-piwi-pointer="30,40"></html>');
  });
});

describe('withPageInteraction — the reporter’s focus, hover and selection', () => {
  const failing: TraceAction = {
    callId: 'call@2',
    apiName: 'Frame.click',
    startTime: 0,
    afterSnapshot: 'after@call@2',
    error: { message: 'Timeout' },
  };
  const data: ParsedTraceData = {
    ...traceData([
      snap({ callId: 'call@1', snapshotName: 'after@call@1', html: ['HTML', {}, ['BODY', {}, 'one']] }),
      snap({ callId: 'call@2', snapshotName: 'after@call@2', html: ['HTML', {}, ['BODY', {}, 'two']] }),
    ]),
    actions: [{ callId: 'call@1', apiName: 'Frame.fill', startTime: 0, afterSnapshot: 'after@call@1' }, failing],
    failingAction: failing,
    failingActionIndex: 1,
  };
  const pageState = {
    url: 'https://app.example.com/',
    focus: { element: { path: 'html:1/body:1/input:1', label: 'input#email' }, visible: true, selection: [1, 1] },
    hover: { path: 'html:1/body:1/button:1', label: 'button "Pay"' },
  };

  test('marks the snapshot rendered when no other moment is asked for as the failure-time one', () => {
    expect(extractDomSnapshot(data, 1_000_000).atFailure).toBe(true);
    expect(extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@2', phase: 'after' }).atFailure).toBe(true);
    expect(extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@1', phase: 'after' }).atFailure).toBe(false);
  });

  test('renders a moment asked for exactly, or none: never the failure-time page in its place', () => {
    const exact = (callId: string, phase: 'before' | 'after') =>
      extractDomSnapshot(data, 1_000_000, {}, { callId, phase, exact: true });
    expect(exact('call@1', 'after')).toMatchObject({ status: 'ok', snapshotName: 'after@call@1', atFailure: false });
    // call@1 has no page before it, and call@9 is no action: the failure-time page would stand in without `exact`.
    expect(extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@1', phase: 'before' }).atFailure).toBe(true);
    expect(exact('call@1', 'before')).toEqual({ status: 'no-snapshot' });
    expect(exact('call@9', 'after')).toEqual({ status: 'no-snapshot' });
  });

  test('renders the page at an action’s input, named action@ or, before 1.63, input@', () => {
    const atInput = (name: string, callId = 'call@2', phase: 'phase' | 'name' = 'name') =>
      extractDomSnapshot(
        {
          ...data,
          frameSnapshots: [
            ...data.frameSnapshots,
            snap(
              phase === 'phase'
                ? { callId, phase: 'action', snapshotName: name, html: ['HTML', {}, ['BODY', {}, 'typing']] }
                : { callId, snapshotName: name, html: ['HTML', {}, ['BODY', {}, 'typing']] },
            ),
          ],
        },
        1_000_000,
        {},
        { callId: 'call@2', phase: 'action', exact: true },
      );
    expect(atInput('action@call@2', 'call@2', 'phase')).toMatchObject({ status: 'ok', snapshotName: 'action@call@2' });
    expect(atInput('input@call@2')).toMatchObject({ status: 'ok', snapshotName: 'input@call@2' });
    expect(atInput('input@call@2').html).toContain('typing');
    // Another action's input, or none, is no page of this one's.
    expect(atInput('input@call@1', 'call@1')).toEqual({ status: 'no-snapshot' });
    expect(extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@2', phase: 'action', exact: true })).toEqual({
      status: 'no-snapshot',
    });
  });

  test('the page at an input is the page’s own frame, of the step or of a library call it ran', () => {
    const frame = (callId: string, phase: string, main: boolean, text: string) => ({
      type: 'frame-snapshot',
      snapshot: {
        callId,
        phase,
        pageId: 'page@1',
        frameId: main ? 'main' : 'child',
        isMainFrame: main,
        html: ['HTML', {}, ['BODY', {}, text]],
      },
    });
    const parse = (events: object[]) => parseTraceTexts([events.map((e) => JSON.stringify(e)).join('\n')]);
    const exact = (parsed: ParsedTraceData, callId: string, phase: 'before' | 'action' | 'after') =>
      extractDomSnapshot(parsed, 1_000_000, {}, { callId, phase, exact: true });

    // Only an iframe was captured at the input: the page itself was not.
    const childOnly = parse([
      { type: 'before', callId: 'x@1', class: 'Frame', method: 'click', startTime: 1, pageId: 'page@1', params: {} },
      frame('x@1', 'before', true, 'main before'),
      frame('x@1', 'action', false, 'child at the input'),
      { type: 'after', callId: 'x@1', endTime: 2 },
    ]);
    expect(exact(childOnly, 'x@1', 'action')).toEqual({ status: 'no-snapshot' });

    // A runner step of two library calls: the second captured the input, and the step's page at the input is its.
    const step = parse([
      { type: 'before', callId: 'pw:api@5', class: 'Test', method: 'step', apiName: 'click', startTime: 1 },
      {
        type: 'before',
        callId: 'call@1',
        class: 'Frame',
        method: 'waitForSelector',
        stepId: 'pw:api@5',
        startTime: 1,
        pageId: 'page@1',
        params: {},
      },
      frame('call@1', 'before', true, 'first before'),
      { type: 'screenshot', callId: 'call@1', phase: 'before', file: 'screenshots/call@1-before.png' },
      { type: 'after', callId: 'call@1', endTime: 2 },
      {
        type: 'before',
        callId: 'call@2',
        class: 'Frame',
        method: 'click',
        stepId: 'pw:api@5',
        startTime: 2,
        pageId: 'page@1',
        params: {},
      },
      { type: 'input', callId: 'call@2', point: { x: 3, y: 3 } },
      frame('call@2', 'action', true, 'second at the input'),
      { type: 'after', callId: 'call@2', endTime: 3 },
      { type: 'after', callId: 'pw:api@5', endTime: 3 },
    ]);
    expect(exact(step, 'pw:api@5', 'action').html).toContain('second at the input');
    expect(exact(step, 'pw:api@5', 'before').html).toContain('first before');
  });

  test('a moment asked for exactly has no ARIA tree in its place', async () => {
    const aria = '- button "Pay"';
    const moment = { callId: 'call@1', phase: 'before' as const };
    expect((await resolveCaseDomSnapshot(null, aria, 1_000_000, { at: moment })).source).toBe('aria');
    const exact = await resolveCaseDomSnapshot(null, aria, 1_000_000, { at: { ...moment, exact: true } });
    expect(exact.status).not.toBe('ok');
    expect(exact.html).toBeUndefined();
    // Nor when the tree is asked for: the picker's Tree view is the failure-time tree, not that moment's.
    const asked = await resolveCaseDomSnapshot(null, aria, 1_000_000, {
      source: 'aria',
      at: { ...moment, exact: true },
    });
    expect(asked.html).toBeUndefined();
    expect(asked.availableSources).toEqual([]);
  });

  test('hands the frame element paths only, on the failure-time snapshot only', () => {
    const atFailure = withPageInteraction({ ...extractDomSnapshot(data, 1_000_000), source: 'dom' }, pageState);
    const attr = /data-piwi-page-state="([^"]*)"/.exec(atFailure.html!)![1]!.replace(/&quot;/g, '"');
    expect(JSON.parse(attr)).toEqual({
      focus: { path: 'html:1/body:1/input:1', visible: true },
      hover: 'html:1/body:1/button:1',
    });

    const earlier = extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@1', phase: 'after' });
    expect(withPageInteraction(earlier, pageState)).toBe(earlier);
    const aria = { status: 'ok' as const, html: '<ul></ul>', atFailure: true, source: 'aria' as const };
    expect(withPageInteraction(aria, pageState)).toBe(aria);
    const noInteraction = extractDomSnapshot(data, 1_000_000);
    expect(withPageInteraction(noInteraction, { url: 'https://app.example.com/' })).toBe(noInteraction);
  });
});

describe('parseTraceTexts — v9 frame snapshots (callId + phase)', () => {
  // Playwright's current trace format identifies a frame snapshot by callId +
  // phase and no longer carries a `snapshotName`, nor snapshot pointers on the
  // before/after events. The parser must rebuild the v8 `${phase}@${callId}`
  // name so the failure-time DOM still renders.
  const v9Trace = (): string[] => {
    const events = [
      { type: 'before', callId: 'call@8', startTime: 100, class: 'Frame', method: 'goto', pageId: 'p1' },
      {
        type: 'frame-snapshot',
        snapshot: {
          callId: 'call@8',
          phase: 'after',
          frameId: 'f1',
          isMainFrame: true,
          frameUrl: 'http://127.0.0.1:42103/',
          html: ['HTML', {}, ['BODY', {}, ['H1', { class: 'headline' }, 'Styled']]],
        },
      },
      { type: 'after', callId: 'call@8', endTime: 200 },
      { type: 'before', callId: 'call@12', startTime: 300, class: 'Frame', method: 'click', pageId: 'p1' },
      {
        type: 'frame-snapshot',
        snapshot: {
          callId: 'call@12',
          phase: 'before',
          frameId: 'f1',
          isMainFrame: true,
          frameUrl: 'http://127.0.0.1:42103/',
          html: ['HTML', {}, ['BODY', {}, ['BUTTON', { id: 'go' }, 'Go']]],
        },
      },
      { type: 'after', callId: 'call@12', endTime: 900, error: { message: 'Timeout 800ms exceeded.' } },
    ];
    return [events.map((e) => JSON.stringify(e)).join('\n')];
  };

  test('synthesizes `${phase}@${callId}` snapshot names and before/after action pointers', () => {
    const data = parseTraceTexts(v9Trace());
    expect(data.frameSnapshots.map((s) => s.snapshotName)).toEqual(['after@call@8', 'before@call@12']);
    expect(data.failingAction?.callId).toBe('call@12');
    expect(data.failingAction?.beforeSnapshot).toBe('before@call@12');
    expect(data.failingAction?.afterSnapshot).toBe('after@call@12');
  });

  test('extractDomSnapshot falls back to the failing action’s before-snapshot when it recorded no after-snapshot', () => {
    const res = extractDomSnapshot(parseTraceTexts(v9Trace()), 1_000_000);
    expect(res.status).toBe('ok');
    expect(res.snapshotName).toBe('before@call@12');
    expect(res.html).toContain('<button id="go">Go</button>');
    expect(res.frameUrl).toBe('http://127.0.0.1:42103/');
  });

  test('extractDomSnapshot renders the failing action’s after-snapshot, the page when it failed', () => {
    const [text] = v9Trace();
    const after = {
      type: 'frame-snapshot',
      snapshot: {
        callId: 'call@12',
        phase: 'after',
        frameId: 'f1',
        isMainFrame: true,
        frameUrl: 'http://127.0.0.1:42103/',
        html: ['HTML', {}, ['BODY', {}, ['BUTTON', { id: 'go', disabled: '' }, 'Go']]],
      },
    };
    const res = extractDomSnapshot(parseTraceTexts([`${text}\n${JSON.stringify(after)}`]), 1_000_000);
    expect(res.snapshotName).toBe('after@call@12');
    expect(res.html).toContain('<button id="go" disabled="">Go</button>');
  });
});

describe('extractDomSnapshot — a runner action', () => {
  /**
   * A body assertion that failed (`Test.expect`, which records no snapshot)
   * around its page call, then a teardown assertion that failed on another page.
   */
  const trace = () => {
    const page = (callId: string, phase: string, text: string) => ({
      type: 'frame-snapshot',
      snapshot: { callId, phase, frameId: 'f1', isMainFrame: true, html: ['HTML', {}, ['BODY', {}, ['P', {}, text]]] },
    });
    const events = [
      { type: 'before', callId: 'expect@5', class: 'Test', method: 'expect', startTime: 100 },
      {
        type: 'after',
        callId: 'expect@5',
        endTime: 400,
        error: { message: 'Error: expect(locator).toBeVisible() failed' },
      },
      { type: 'error', message: 'Error: expect(locator).toBeVisible() failed' },
      { type: 'before', callId: 'hook@8', class: 'Test', method: 'hook', title: 'After Hooks', startTime: 450 },
      { type: 'before', callId: 'expect@9', class: 'Test', method: 'expect', startTime: 500, parentId: 'hook@8' },
      {
        type: 'after',
        callId: 'expect@9',
        endTime: 700,
        error: { message: 'Error: expect(locator).toHaveURL() failed' },
      },
      { type: 'error', message: 'Error: expect(locator).toHaveURL() failed' },
      { type: 'after', callId: 'hook@8', endTime: 720 },
    ];
    const pageEvents = [
      { type: 'before', callId: 'call@3', class: 'Frame', method: 'expect', startTime: 101 },
      page('call@3', 'before', 'The body page, before'),
      page('call@3', 'after', 'The body page, when it failed'),
      { type: 'after', callId: 'call@3', endTime: 399, error: { message: 'Expect failed' } },
      { type: 'before', callId: 'call@7', class: 'Frame', method: 'expect', startTime: 501 },
      page('call@7', 'after', 'The teardown page'),
      { type: 'after', callId: 'call@7', endTime: 699, error: { message: 'Expect failed' } },
    ];
    return [events, pageEvents].map((list) => list.map((e) => JSON.stringify(e)).join('\n'));
  };

  test('renders the page call the failing runner action drove, when the error was raised', () => {
    const data = parseTraceTexts(trace());
    expect(data.failingAction?.callId).toBe('expect@5');
    const res = extractDomSnapshot(data, 1_000_000);
    expect(res.snapshotName).toBe('after@call@3');
    expect(res.html).toContain('The body page, when it failed');
  });

  test('renders the moment a request names first — the DOM beside a screenshot of it', () => {
    const data = parseTraceTexts(trace());
    const before = extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@3', phase: 'before' });
    expect(before.snapshotName).toBe('before@call@3');
    expect(before.html).toContain('The body page, before');
    const teardown = extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@7', phase: 'after' });
    expect(teardown.html).toContain('The teardown page');
    // A moment the trace holds no snapshot for falls back to the failure-time one.
    const missing = extractDomSnapshot(data, 1_000_000, {}, { callId: 'call@7', phase: 'before' });
    expect(missing.snapshotName).toBe('after@call@3');
  });
});

describe('snapshotMomentFromQuery', () => {
  test('reads a call id and a phase, and nothing malformed', () => {
    expect(snapshotMomentFromQuery({ callId: 'call@17', phase: 'after' })).toEqual({
      callId: 'call@17',
      phase: 'after',
    });
    expect(snapshotMomentFromQuery({ callId: 'call@17', phase: 'action' })).toEqual({
      callId: 'call@17',
      phase: 'action',
    });
    expect(snapshotMomentFromQuery({ callId: 'call@17' })).toBeUndefined();
    expect(snapshotMomentFromQuery({ callId: 'call@17', phase: 'during' })).toBeUndefined();
    expect(snapshotMomentFromQuery({ callId: ['a', 'b'], phase: 'after' })).toBeUndefined();
    expect(snapshotMomentFromQuery({ callId: 'x'.repeat(201), phase: 'after' })).toBeUndefined();
    expect(snapshotMomentFromQuery({})).toBeUndefined();
  });

  test('reads `exact=1` as that moment or none', () => {
    expect(snapshotMomentFromQuery({ callId: 'call@17', phase: 'before', exact: '1' })).toEqual({
      callId: 'call@17',
      phase: 'before',
      exact: true,
    });
    expect(snapshotMomentFromQuery({ callId: 'call@17', phase: 'before', exact: '0' })).toEqual({
      callId: 'call@17',
      phase: 'before',
    });
  });

  test('reads a moment asked for exactly that it cannot name as none, never the failure-time page', () => {
    const data = parseTraceTexts([
      [
        {
          type: 'before',
          callId: 'call@1',
          class: 'Frame',
          method: 'click',
          startTime: 1,
          pageId: 'page@1',
          params: {},
        },
        {
          type: 'frame-snapshot',
          snapshot: { callId: 'call@1', phase: 'after', frameId: 'f', isMainFrame: true, html: ['HTML', {}] },
        },
        { type: 'after', callId: 'call@1', endTime: 2 },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n'),
    ]);
    for (const query of [
      { callId: 'call@1', phase: 'during', exact: '1' },
      { callId: 'call@1', exact: '1' },
      { callId: 'x'.repeat(201), phase: 'after', exact: '1' },
    ]) {
      const at = snapshotMomentFromQuery(query);
      expect(at?.exact).toBe(true);
      expect(extractDomSnapshot(data, 1_000_000, {}, at).status).toBe('no-snapshot');
    }
    expect(
      extractDomSnapshot(data, 1_000_000, {}, snapshotMomentFromQuery({ callId: 'call@1', phase: 'during' })).status,
    ).toBe('ok');
  });
});
