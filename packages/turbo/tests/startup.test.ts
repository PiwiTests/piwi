import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cacheKey, isCachedModule } from '../src/code-cache';
import { spareRefusal, type ForkRequest, type SpareStart } from '../src/spare';
import {
  cacheFolder,
  cacheProblems,
  cacheRoot,
  cacheSizes,
  clearCaches,
  defaultCacheRoot,
  evictOldCaches,
  prepareFolder,
  userFolder,
} from '../src/cache-folder';
import { recordReads } from '../src/env-reads';
import { codeCacheFolder, isCodeCacheFolder, runsWorkers } from '../src/startup-env';

const start: SpareStart = {
  entry: '/app/node_modules/playwright/lib/worker/workerProcessEntry.js',
  execArgv: ['--require', '/hook.js'],
  cwd: '/app',
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: { PATH: '/bin', CI: '1', FORCE_COLOR: '1' },
};
const envRead = new Set(['CI', 'FORCE_COLOR', 'PWDEBUG']);

function request(env: NodeJS.ProcessEnv, change: Partial<ForkRequest> = {}): ForkRequest {
  return {
    args: [],
    options: { detached: false, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    execArgv: ['--require', '/hook.js'],
    cwd: '/app',
    ...change,
  };
}

describe('spareRefusal', () => {
  test('accepts a worker fork with new variables the bundles did not read', () => {
    const env = { ...start.env, BASE_URL: 'http://localhost:3000', PLAYWRIGHT_TEST_BASE_URL: 'http://localhost:3000' };
    expect(spareRefusal(start, envRead, request(env))).toBeUndefined();
  });

  test('refuses while the spare is still loading', () => {
    expect(spareRefusal(start, undefined, request(start.env))).toBe('it was still loading');
  });

  test('refuses when a variable the bundles read has changed or appeared', () => {
    expect(spareRefusal(start, envRead, request({ ...start.env, CI: '' }))).toBe('CI changed');
    expect(spareRefusal(start, envRead, request({ ...start.env, PWDEBUG: '1' }))).toBe('PWDEBUG changed');
  });

  test('refuses when a variable Node reads at start or a debug option has changed', () => {
    expect(spareRefusal(start, envRead, request({ ...start.env, NODE_OPTIONS: '--inspect' }))).toBe(
      'NODE_OPTIONS changed',
    );
    expect(spareRefusal(start, envRead, request({ ...start.env, LC_ALL: 'fr_FR' }))).toBe('LC_ALL changed');
    expect(spareRefusal(start, envRead, request({ ...start.env, HOME: '/home/other' }))).toBe('HOME changed');
    expect(spareRefusal(start, envRead, request({ ...start.env, TMPDIR: '/scratch' }))).toBe('TMPDIR changed');
    expect(spareRefusal(start, envRead, request({ ...start.env, DEBUG_DEPTH: '4' }))).toBe('DEBUG_DEPTH changed');
  });

  test('refuses a fork with other arguments, options, Node options, folder or stdio', () => {
    expect(spareRefusal(start, envRead, request(start.env, { args: ['--x'] }))).toMatch(/options/);
    const options = { env: start.env, stdio: start.stdio, execPath: '/other/node' };
    expect(spareRefusal(start, envRead, request(start.env, { options }))).toMatch(/options/);
    expect(spareRefusal(start, envRead, request(start.env, { execArgv: [] }))).toBe('the Node options changed');
    expect(spareRefusal(start, envRead, request(start.env, { cwd: '/elsewhere' }))).toBe('the working folder changed');
    const inherit = { env: start.env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] as const };
    expect(
      spareRefusal(start, envRead, request(start.env, { options: { ...inherit, stdio: [...inherit.stdio] } })),
    ).toBe('the fork asks for other stdio');
  });
});

describe('cacheRoot', () => {
  test('uses the nearest node_modules above the folder', () => {
    const exists = (path: string) => path === join('/repo', 'node_modules');
    expect(cacheRoot(join('/repo', 'packages', 'app'), exists)).toBe(
      join('/repo', 'node_modules', '.cache', 'piwi-turbo'),
    );
  });

  test("falls back to a folder of the user's own in the temporary folder", () => {
    expect(cacheRoot(join('/repo', 'app'), () => false)).toBe(userFolder(tmpdir()));
  });
});

describe('prepareFolder', () => {
  const getuid = process.getuid;
  const root = mkdtempSync(join(tmpdir(), 'piwi-turbo-folder-'));
  afterEach(() => {
    process.getuid = getuid;
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test('takes a folder it creates, and refuses a link to one, with or without user ids', () => {
    mkdirSync(join(root, 'elsewhere'), { mode: 0o700 });
    symlinkSync(join(root, 'elsewhere'), join(root, 'link'), 'junction');
    for (const uid of [getuid, undefined]) {
      process.getuid = uid;
      expect(prepareFolder(join(root, 'own'))).toBeUndefined();
      expect(prepareFolder(join(root, 'link'))).toBe(`${join(root, 'link')} is a link`);
    }
  });

  test('says whose folder it is, or why there is none', () => {
    writeFileSync(join(root, 'file'), '');
    expect(prepareFolder(join(root, 'file'))).toMatch(/is not a folder$/);
    expect(prepareFolder(join(root, 'file', 'below'))).toMatch(/cannot be created \(\w+\)$/);
    process.getuid = () => 123_456;
    expect(prepareFolder(join(root, 'own'))).toMatch(/belongs to another user$/);
  });
});

describe('the caches', () => {
  let root: string;
  const code = codeCacheFolder('1.64.1');
  /** One file of each cache, and files turbo did not write. */
  const own = [
    join('compile', 'v24.11.0-x64-5eec1c6e-0', 'a.cache'),
    join('code', code, 'b.bin'),
    join('early-browser', `${'c'.repeat(16)}.json`),
    join('screenshot-matches', 'd'.repeat(40)),
  ];
  const others = [join('code', 'my-project', 'index.ts'), join('compile', 'notes.txt'), 'other.txt'];
  const left = () => [...own, ...others].filter((file) => existsSync(join(root, file)));
  const age = (file: string, days: number) => {
    const then = new Date(Date.now() - days * 24 * 60 * 60_000);
    utimesSync(join(root, file), then, then);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'piwi-turbo-caches-'));
    vi.stubEnv('PIWI_TURBO_CACHE_DIR', root);
    vi.stubEnv('PIWI_TURBO_CACHE', undefined);
    for (const file of [...own, ...others]) {
      mkdirSync(dirname(join(root, file)), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, file), 'four');
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test('are measured and cleared without a file turbo did not write', () => {
    expect(cacheSizes(root)).toEqual({ compile: 4, code: 4, 'early-browser': 4, 'screenshot-matches': 4 });
    expect(clearCaches(root)).toBe(16);
    expect(left()).toEqual(others);
  });

  test('lose what no run has written for 30 days, once a day', () => {
    for (const file of [own[0], own[3], ...others]) age(file, 31);
    age(own[1], 29);
    evictOldCaches();
    expect(left()).toEqual([own[1], own[2], ...others]);
    age(own[1], 31);
    evictOldCaches();
    expect(left()).toContain(own[1]);
    evictOldCaches(Date.now() + 25 * 60 * 60_000);
    expect(left()).not.toContain(own[1]);
  });

  test('are given no folder with PIWI_TURBO_CACHE=0', () => {
    expect(cacheFolder('code')).toBe(join(root, 'code'));
    vi.stubEnv('PIWI_TURBO_CACHE', '0');
    for (const name of ['compile', 'code', 'early-browser', 'screenshot-matches'] as const)
      expect(cacheFolder(name)).toBeUndefined();
  });

  test('take a folder others may write to only where no other user can enter the one above', () => {
    if (!process.getuid) return;
    vi.stubEnv('PIWI_TURBO_NOTICES', undefined);
    chmodSync(join(root, 'code'), 0o775);
    expect(cacheFolder('code')).toBe(join(root, 'code'));
    expect(cacheProblems(root)).toEqual({});

    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      chmodSync(root, 0o755);
      const why = `other users can write to ${join(root, 'code')}`;
      expect(cacheFolder('code')).toBeUndefined();
      expect(cacheProblems(root)).toEqual({ code: why });
      expect(clearCaches(root)).toBe(12);
      expect(left()).toContain(own[1]);
    } finally {
      write.mockRestore();
    }
  });

  test('are kept in the folder of an empty PIWI_TURBO_CACHE_DIR as in that of an unset one', () => {
    vi.stubEnv('PIWI_TURBO_CACHE_DIR', '');
    expect(defaultCacheRoot()).toBe(cacheRoot(process.cwd()));
  });

  test('say once in a run that another user could write to their folder', () => {
    if (!process.getuid) return;
    chmodSync(root, 0o777);
    vi.stubEnv('PIWI_TURBO_NOTICES', undefined);
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(cacheFolder('code')).toBeUndefined();
      expect(cacheFolder('compile')).toBeUndefined();
      expect(write.mock.calls).toEqual([[`[piwi-turbo] runs without its caches: other users can write to ${root}\n`]]);
    } finally {
      write.mockRestore();
    }
  });
});

describe('isCodeCacheFolder', () => {
  test("recognizes the code cache's folders only", () => {
    expect(isCodeCacheFolder(codeCacheFolder('1.64.1'))).toBe(true);
    expect(isCodeCacheFolder('1.65.0-alpha-1767225600000-v24.11.0-arm64')).toBe(true);
    for (const name of ['my-notes', 'v24.11.0', '1.64.1', 'node_modules', '.git'])
      expect(isCodeCacheFolder(name)).toBe(false);
  });
});

describe('runsWorkers', () => {
  test('is true for a test run', () => {
    expect(runsWorkers(['test'])).toBe(true);
    expect(runsWorkers(['test', 'tests/login.spec.ts', '--grep', 'signs in', '--workers=2'])).toBe(true);
  });

  test('is false for other commands, UI mode, listing, help and debugging', () => {
    for (const args of [['show-report'], ['test', '--ui'], ['test', '--ui-port=0'], ['test', '--list']])
      expect(runsWorkers(args)).toBe(false);
    for (const args of [['test', '--help'], ['test', '-h'], ['test', '--debug'], []])
      expect(runsWorkers(args)).toBe(false);
  });
});

describe('the code cache', () => {
  test("covers Playwright's own modules only", () => {
    expect(isCachedModule('/app/node_modules/playwright-core/lib/coreBundle.js', '"use strict";')).toBe(true);
    expect(isCachedModule('/app/node_modules/@playwright/test/index.js', '')).toBe(true);
    expect(isCachedModule('/app/node_modules/playwright/cli.js', '#!/usr/bin/env node')).toBe(false);
    expect(isCachedModule('/app/node_modules/lodash/index.js', '')).toBe(false);
    expect(isCachedModule('/app/tests/playwright/login.js', '')).toBe(false);
  });

  test('keys a cache by module, size, modification time and role', () => {
    const key = cacheKey('/a.js', 10, 1, 'worker');
    expect(cacheKey('/a.js', 10, 1, 'worker')).toBe(key);
    expect(new Set([cacheKey('/a.js', 11, 1, 'worker'), cacheKey('/a.js', 10, 2, 'worker')]).has(key)).toBe(false);
    expect(cacheKey('/a.js', 10, 1, 'runner test')).not.toBe(key);
  });
});

describe('recordReads', () => {
  test('records the variables read and the folder asked for, not a copy of the whole environment', () => {
    const reads = recordReads(() => {
      void { ...process.env };
      void Object.assign({}, process.env);
      void process.env.PIWI_TURBO_READ_DIRECTLY;
      void ('PIWI_TURBO_CHECKED' in process.env);
      if (Object.prototype.hasOwnProperty.call(process.env, 'PIWI_TURBO_OWNED')) void process.env.PIWI_TURBO_OWNED;
      // A variable checked once a listing of them all is over.
      void Object.keys(process.env).filter((key) => key === 'PIWI_TURBO_NONE');
      void process.env.PIWI_TURBO_READ_DIRECTLY;
      void Object.prototype.hasOwnProperty.call(process.env, 'PATH');
      void process.cwd();
    });
    expect([...reads.env].sort()).toEqual([
      'PATH',
      'PIWI_TURBO_CHECKED',
      'PIWI_TURBO_OWNED',
      'PIWI_TURBO_READ_DIRECTLY',
    ]);
    expect(reads.cwd).toBe(true);
  });
});
