import { describe, expect, it } from 'vitest';
import { snapshotTabDocument } from '../../app/utils/snapshot-tab';

const unescape = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

describe('snapshotTabDocument', () => {
  const page = '<html><body><p title="a &quot;b&quot;">Résumé — €42</p><img src=x onerror="alert(1)"></body></html>';
  const tab = snapshotTabDocument(page, 'The page after "Click Pay" <now>');

  it('holds the page in a sandboxed frame only, the page whole as its document', () => {
    expect(tab.match(/<iframe /g)).toHaveLength(1);
    expect(tab).toContain('<iframe sandbox="allow-scripts" ');
    // Every tag of the page is text of the frame's attribute: none is markup of the tab.
    expect(tab).not.toMatch(/<(img|p|script)\b/);
    expect(unescape(/ srcdoc="([^"]*)"/.exec(tab)![1]!)).toBe(page);
  });

  it('declares its encoding and escapes its title', () => {
    expect(tab.startsWith('<!doctype html><html><head><meta charset="utf-8">')).toBe(true);
    expect(/<title>([^<]*)<\/title>/.exec(tab)![1]).toBe('The page after &quot;Click Pay&quot; &lt;now&gt;');
  });
});
