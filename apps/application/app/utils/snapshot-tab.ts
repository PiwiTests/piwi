import { escapeHtml } from '#shared/markdown-to-html';

/**
 * A page snapshot held inline (the demo's, which no route serves) as a document of its own for a new tab: the page in
 * a frame sandboxed as the pane's (`allow-scripts`, no `allow-same-origin`), so it never reaches the app's origin, in
 * a UTF-8 document holding nothing but that frame.
 */
export function snapshotTabDocument(html: string, title: string): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style>',
    `</head><body><iframe sandbox="allow-scripts" title="${escapeHtml(title)}" srcdoc="${escapeHtml(html)}"></iframe>`,
    '</body></html>',
  ].join('');
}
