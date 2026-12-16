import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page } from '@playwright/test';
import { formatRecordChannel } from '@piwitests/core/ide-recorder';
import { readBrowserEnvironment } from '../src/internal/capture/browser-environment.js';
import { applyOptionsToEnv } from '../src/internal/config/env.js';
import { givePiwiFixtures, piwiFixtures, testTypeRecord } from '../src/internal/capture/capture-fixtures.js';
import { giveTestTheFixtures } from '../src/internal/capture/live-fixtures.js';

vi.mock('../src/internal/capture/browser-environment.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readBrowserEnvironment: vi.fn(async () => {}),
}));

/**
 * The capture fixtures given to the tests of `@playwright/test` (`givePiwiFixtures`, `giveTestTheFixtures`): which
 * runs give them, which tests hold them, and a `page` fixture held twice by one test doing its work once.
 */

const requireHere = createRequire(import.meta.url);
const REF = 'ed-11ve11ve';
const channel = formatRecordChannel({ path: path.join(os.tmpdir(), 'piwi-hub.sock'), token: 'live-fixtures-token' });
const followed = { TEST_WORKER_INDEX: '0', PIWI_RUN_CHANNEL: channel, PIWI_ORIGIN_REF: REF };

type TestFn = ((...args: unknown[]) => unknown) & { extend: (fixtures: object) => TestFn };
const playwrightTest = requireHere('@playwright/test') as {
  test: TestFn;
  _baseTest: TestFn;
  mergeTests: (...tests: TestFn[]) => TestFn;
};
const baseTest = playwrightTest.test;
const fixturesOf = (test: unknown) => (testTypeRecord(test)?.fixtures ?? []) as Array<{ fixtures?: object }>;
/** The entries of `test`'s fixtures that hold the capture fixtures, its own `extend(piwiFixtures)` included. */
const captureEntries = (test: unknown) =>
  fixturesOf(test).filter((entry) => (entry.fixtures as { page?: unknown } | undefined)?.page === piwiFixtures.page);
const lastOf = (test: unknown) => fixturesOf(test)[fixturesOf(test).length - 1];
/** Declare a test from `test`: outside a file Playwright loads, test() throws once the record has had its turn. */
const declare = (test: TestFn) => expect(() => test('declared', () => {})).toThrow();

describe('giveTestTheFixtures', () => {
  it('changes nothing outside a worker, with liveFixtures off, and in a run no hub follows', () => {
    const requireModule = () => {
      throw new Error('@playwright/test is not read');
    };
    expect(giveTestTheFixtures(undefined, { ...followed, TEST_WORKER_INDEX: undefined }, requireModule)).toBe(false);
    expect(giveTestTheFixtures(false, followed, requireModule)).toBe(false);
    expect(giveTestTheFixtures(undefined, { ...followed, PIWI_LIVE_FIXTURES: 'false' }, requireModule)).toBe(false);
    expect(giveTestTheFixtures(undefined, { TEST_WORKER_INDEX: '0', PIWI_ORIGIN_REF: REF }, requireModule)).toBe(false);
  });

  it('changes nothing where the module holds no test of Playwright', () => {
    expect(giveTestTheFixtures(undefined, followed, () => ({ test: () => {} }))).toBe(false);
    expect(
      giveTestTheFixtures(undefined, followed, () => {
        throw new Error('no @playwright/test');
      }),
    ).toBe(false);
  });

  it('keeps liveFixtures off for a config wrapped again without options', () => {
    const saved = process.env.PIWI_LIVE_FIXTURES;
    try {
      delete process.env.PIWI_LIVE_FIXTURES;
      applyOptionsToEnv({ liveFixtures: false });
      expect(giveTestTheFixtures(undefined, { ...process.env, ...followed }, () => baseTest)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.PIWI_LIVE_FIXTURES;
      else process.env.PIWI_LIVE_FIXTURES = saved;
    }
  });

  it('takes the option over PIWI_LIVE_FIXTURES, and reads the module as test itself too', () => {
    expect(giveTestTheFixtures(true, { ...followed, PIWI_LIVE_FIXTURES: 'false' }, () => baseTest)).toBe(true);
    expect(giveTestTheFixtures(undefined, followed, () => ({ test: baseTest }))).toBe(true);
  });
});

describe('givePiwiFixtures', () => {
  // Made before the fixtures are given, as in a file the config imports.
  const madeBefore = baseTest.extend({ greeting: async ({}, use: (value: string) => Promise<void>) => use('hi') });

  it('gives a test its fixtures as it declares, once, last, its own entries as they were', () => {
    const own = [...fixturesOf(madeBefore)];
    expect(givePiwiFixtures(baseTest)).toBe(true);
    expect(givePiwiFixtures(baseTest)).toBe(true);
    expect(captureEntries(madeBefore)).toHaveLength(0);
    declare(madeBefore);
    declare(madeBefore);
    expect(fixturesOf(madeBefore).slice(0, -1)).toEqual(own);
    expect(captureEntries(madeBefore)).toHaveLength(1);
    expect(lastOf(madeBefore)).toBe(captureEntries(madeBefore)[0]);
  });

  it('moves the entry an extend copied to the end of the extended test as it declares', () => {
    declare(baseTest);
    const extended = baseTest.extend({ other: async ({}, use: (value: number) => Promise<void>) => use(1) });
    expect(lastOf(extended)).not.toBe(captureEntries(extended)[0]);
    declare(extended);
    expect(captureEntries(extended)).toHaveLength(1);
    expect(lastOf(extended)).toBe(captureEntries(extended)[0]);
  });

  it('keeps the user’s own entry of the fixtures through mergeTests, the given one last', () => {
    const mine = baseTest.extend(piwiFixtures);
    declare(mine);
    declare(madeBefore);
    const merged = playwrightTest.mergeTests(madeBefore, mine);
    declare(merged);
    const entries = captureEntries(merged);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.fixtures).toBe(piwiFixtures);
    expect(lastOf(merged)).toBe(entries[1]);
  });

  it('leaves a test that does not hold all of test’s own fixtures as it is', () => {
    expect(typeof playwrightTest._baseTest).toBe('function');
    declare(playwrightTest._baseTest);
    expect(testTypeRecord(playwrightTest._baseTest)).not.toBeNull();
    expect(captureEntries(playwrightTest._baseTest)).toHaveLength(0);
  });

  it('changes nothing for a value that is not a test of Playwright', () => {
    expect(givePiwiFixtures(() => {})).toBe(false);
    expect(givePiwiFixtures({ fixtures: [] })).toBe(false);
  });
});

describe('a page fixture held twice by one test', () => {
  let browser: Browser;
  let page: Page;
  const pageFixture = piwiFixtures.page as unknown as (
    args: { page: unknown },
    use: (page: unknown) => Promise<void>,
    testInfo: object,
  ) => Promise<void>;

  beforeAll(async () => {
    browser = await chromium.launch();
    page = await browser.newPage();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('reads the browser once per test, the outer one handing the page on', async () => {
    vi.mocked(readBrowserEnvironment).mockClear();
    const first = {};
    let seen: unknown = null;
    await pageFixture(
      { page },
      (inner) =>
        pageFixture(
          { page: inner },
          async (outer) => {
            seen = outer;
          },
          first,
        ),
      first,
    );
    expect(seen).toBe(page);
    expect(readBrowserEnvironment).toHaveBeenCalledTimes(1);
    await pageFixture({ page }, async () => {}, {});
    expect(readBrowserEnvironment).toHaveBeenCalledTimes(2);
  });
});
