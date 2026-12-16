import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page } from '@playwright/test';
import { formatRecordChannel } from '@piwitests/core/ide-recorder';
import { readBrowserEnvironment } from '../src/internal/capture/browser-environment.js';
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
const baseTest = (requireHere('@playwright/test') as { test: TestFn }).test;
const holdsFixtures = (test: unknown) =>
  (testTypeRecord(test)?.fixtures ?? []).filter((entry) => (entry as { fixtures?: unknown }).fixtures === piwiFixtures)
    .length;

describe('giveTestTheFixtures', () => {
  const madeBy = () => {
    const test = baseTest.extend({});
    return { test, requireModule: () => ({ test }) };
  };

  it('changes nothing outside a worker, with liveFixtures off, and in a run no hub follows', () => {
    const { test, requireModule } = madeBy();
    expect(giveTestTheFixtures(undefined, { ...followed, TEST_WORKER_INDEX: undefined }, requireModule)).toBe(false);
    expect(giveTestTheFixtures(false, followed, requireModule)).toBe(false);
    expect(giveTestTheFixtures(undefined, { ...followed, PIWI_LIVE_FIXTURES: 'false' }, requireModule)).toBe(false);
    expect(giveTestTheFixtures(undefined, { TEST_WORKER_INDEX: '0', PIWI_ORIGIN_REF: REF }, requireModule)).toBe(false);
    expect(holdsFixtures(test)).toBe(0);
  });

  it('takes the option over PIWI_LIVE_FIXTURES, and reads the module as test itself too', () => {
    const { test } = madeBy();
    expect(giveTestTheFixtures(true, { ...followed, PIWI_LIVE_FIXTURES: 'false' }, () => test)).toBe(true);
    expect(holdsFixtures(test)).toBe(1);
  });

  it('changes nothing where the module holds no test of Playwright', () => {
    expect(giveTestTheFixtures(undefined, followed, () => ({ test: () => {} }))).toBe(false);
    expect(
      giveTestTheFixtures(undefined, followed, () => {
        throw new Error('no @playwright/test');
      }),
    ).toBe(false);
  });
});

describe('givePiwiFixtures', () => {
  it('gives test the fixtures once, and each extend made of it after', () => {
    const test = baseTest.extend({});
    expect(givePiwiFixtures(test)).toBe(true);
    expect(givePiwiFixtures(test)).toBe(true);
    expect(holdsFixtures(test)).toBe(1);
    expect(holdsFixtures(test.extend({}))).toBe(1);
  });

  it('gives a test made before them the fixtures as it first declares', () => {
    const madeBefore = baseTest.extend({ greeting: async ({}, use: (value: string) => Promise<void>) => use('hi') });
    expect(holdsFixtures(madeBefore)).toBe(0);
    expect(givePiwiFixtures(baseTest.extend({}))).toBe(true);
    // Outside a file Playwright loads, test() throws once the fixtures are given.
    expect(() => madeBefore('declared', () => {})).toThrow();
    expect(holdsFixtures(madeBefore)).toBe(1);
    expect(() => madeBefore('declared again', () => {})).toThrow();
    expect(holdsFixtures(madeBefore)).toBe(1);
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
