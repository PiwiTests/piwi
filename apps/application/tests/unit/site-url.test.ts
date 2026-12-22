import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { publicSiteUrl } from '#shared/site-url';
import { siteBaseUrl } from '../../server/utils/site-url';

const ROOT = resolve(__dirname, '../..');

afterEach(() => vi.unstubAllEnvs());

describe('the public address', () => {
  test('is PIWI_SITE_URL without its spaces and trailing slashes, and null when it holds nothing', () => {
    for (const [value, expected] of [
      [' https://piwi.example.com/ ', 'https://piwi.example.com'],
      ['https://example.com/piwi//', 'https://example.com/piwi'],
      ['', null],
      ['  ', null],
    ] as const) {
      vi.stubEnv('PIWI_SITE_URL', value);
      expect(publicSiteUrl()).toBe(expected);
      expect(siteBaseUrl()).toBe(expected ?? 'http://localhost:3000');
    }
  });

  test('is read from the environment in one place', () => {
    const readers = ['server', 'shared', 'app'].flatMap((dir) =>
      readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
        .filter((file) => /\.(ts|vue|mjs)$/.test(file))
        .map((file) => join(ROOT, dir, file))
        .filter((file) => /process\.env\.PIWI_SITE_URL/.test(readFileSync(file, 'utf8')))
        .map((file) => relative(ROOT, file).replace(/\\/g, '/')),
    );
    expect(readers).toEqual(['shared/site-url.ts']);
  });
});
