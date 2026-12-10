import { describe, test, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * A template prints a relative time through `<ClientDate relative>`, which renders it in the browser alone: computed
 * on the server, then again as the page hydrates, "1 minute ago" can turn into "2 minutes ago" between the two, or
 * read another clock, and Vue reports a hydration mismatch.
 */

const APP_DIR = fileURLToPath(new URL('../../app/', import.meta.url));

/** A `{{ … }}` interpolation that calls `formatRelativeTime`, over several lines too. */
const INTERPOLATED_RE = /\{\{(?:(?!\}\})[\s\S])*?\bformatRelativeTime\(/g;

function lineOf(source: string, offset: number): number {
  return source.slice(0, offset).split('\n').length;
}

function interpolations(source: string): number[] {
  const template = source.indexOf('<template');
  if (template < 0) return [];
  return [...source.slice(template).matchAll(INTERPOLATED_RE)].map((m) => lineOf(source, template + m.index!));
}

describe('relative times render in the browser alone', () => {
  const files = readdirSync(APP_DIR, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.vue'));

  test('no template interpolates formatRelativeTime', () => {
    const offenders = files.flatMap((file) =>
      interpolations(readFileSync(join(APP_DIR, file), 'utf8')).map((line) => `app/${file}:${line}`),
    );
    expect(offenders, 'print it with <ClientDate :date="…" relative />').toEqual([]);
  });

  test('the pattern catches what it is meant to', () => {
    const source = [
      '<script setup lang="ts">',
      'const ago = formatRelativeTime(at);',
      '</script>',
      '<template>',
      '  <span>{{ formatRelativeTime(a) }}</span>',
      '  <span>{{',
      '    formatRelativeTime(b)',
      '  }}</span>',
      '  <span>{{ name }} · {{ x ? formatRelativeTime(c) : "—" }}</span>',
      '  <ClientDate :date="d" relative />',
      '  <span :title="formatRelativeTime(e)">{{ name }}</span>',
      '</template>',
    ].join('\n');
    expect(interpolations(source)).toEqual([5, 6, 9]);
  });
});
