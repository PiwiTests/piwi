import { test as playwrightTest, type Locator, type TestInfo } from '@playwright/test';
import { MAX_PERSON_TEXT } from '@piwitests/core/run-channel';
import { cutText, hideKnownValues, hideSecretsInText } from '@piwitests/core/mask';
import { detectCi } from '../support/ci.js';
import { knownSecrets } from './lane-layers.js';
import { withTestTimeoutHeld } from './pause-at.js';
import { internalCall } from './quiet-capture.js';
import { personWaitShownSoon, runHost, waitOnPerson } from './run-channel.js';

/** How long `waitForPerson` waits when its options name no `timeout`, in ms: 10 minutes. */
export const DEFAULT_PERSON_TIMEOUT_MS = 10 * 60_000;

/** How long a wait gives the run connection's service to say it shows the wait, in ms. */
const SHOWN_WITHIN_MS = 2000;

/** How often the wait reads its `until` locator again, in ms. */
const UNTIL_CHECK_MS = 500;

/** The options of `piwi.waitForPerson`. */
export interface WaitForPersonOptions {
  /** The wait ends as soon as this locator matches a visible element, read every half second. None by default. */
  until?: Locator;
  /** The longest wait, in ms, after which the test fails; 0 waits for as long as it takes. Default: 10 minutes. */
  timeout?: number;
}

/** Piwi's own calls a test makes, through the `piwi` fixture of the capture fixtures. */
export interface PiwiTools {
  /**
   * Waits for a person to do what `text` asks (`'Type the code sent to the phone'`), in the desktop app's Runs window,
   * which brings the test's tile forward and lets them assist it. The wait ends once `until` shows, the person clicks
   * **Done**, or `timeout` passes, which fails the test. It is a step of the test, named by its text, and its time counts
   * neither against the test's timeout nor as time the test ran. Where nobody can help (CI, a run no Runs window shows),
   * it fails at once with its text.
   */
  waitForPerson(text: string, options?: WaitForPersonOptions): Promise<void>;
}

/** What a wait reads of the running test, and tells it back. */
export interface PersonWaitHooks {
  /** The wait lasted `ms`: the test's stops count it. */
  waited(ms: number): void;
  /** Aborted as Piwi ends the test (End the test): the wait gives up with its reason. */
  signal: AbortSignal | null;
}

/**
 * The `piwi` fixture's calls for one test, and `end`, which ends a wait still going on as the test's fixture ends and
 * resolves once it gave up.
 */
export interface PiwiToolsOfTest {
  tools: PiwiTools;
  end(): Promise<void>;
}

/** Why nobody can help a test that waits for a person in this run; null when a Runs window shows the wait. */
export async function nobodyHelps(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (detectCi(env)) return 'The test waits for a person, and nobody can help it in CI';
  if (!(await personWaitShownSoon(SHOWN_WITHIN_MS))) {
    return (
      'The test waits for a person, and nothing shows the wait in this run: run it with the desktop app open, from ' +
      'its Local runs or a terminal, for its Runs window to bring the test forward'
    );
  }
  return null;
}

/**
 * The `piwi` fixture's calls for the test `testInfo`. A wait the test did not await ends with the fixture (`end`), so
 * neither its held timeout nor the wait the service shows outlives the test.
 */
export function piwiTools(testInfo: TestInfo, hooks: () => PersonWaitHooks): PiwiToolsOfTest {
  const over = new AbortController();
  const going = new Set<Promise<void>>();
  const testHooks = (): PersonWaitHooks => {
    const { waited, signal } = hooks();
    return { waited, signal: signal ? AbortSignal.any([signal, over.signal]) : over.signal };
  };
  return {
    tools: {
      waitForPerson: (text, options) => {
        if (over.signal.aborted) return Promise.reject(new Error('waitForPerson runs only while its test does.'));
        const wait = waitForPerson(testInfo, text, options ?? {}, testHooks());
        const settled = wait.then(
          () => undefined,
          () => undefined,
        );
        going.add(settled);
        void settled.then(() => going.delete(settled));
        return wait;
      },
    },
    end: async () => {
      over.abort(new Error('The test ended while it waited for a person.'));
      await Promise.all(going);
    },
  };
}

async function waitForPerson(
  testInfo: TestInfo,
  text: string,
  options: WaitForPersonOptions,
  hooks: PersonWaitHooks,
): Promise<void> {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('waitForPerson needs a text: what the person should do.');
  }
  const said = text.trim();
  const timeout = options.timeout ?? DEFAULT_PERSON_TIMEOUT_MS;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
    throw new Error('waitForPerson takes its timeout in ms, 0 for none.');
  }
  const nobody = await nobodyHelps();
  if (nobody) throw new Error(`${nobody}: ${said}`);
  await playwrightTest.step(
    `Wait for a person: ${said}`,
    () => withTestTimeoutHeld(testInfo, () => waitHere(testInfo.testId, said, options.until ?? null, timeout, hooks)),
    { box: true },
  );
}

async function waitHere(
  testId: string,
  said: string,
  until: Locator | null,
  timeout: number,
  hooks: PersonWaitHooks,
): Promise<void> {
  const started = Date.now();
  const deadline = timeout > 0 ? started + timeout : Infinity;
  const shown = hideKnownValues(cutText(hideSecretsInText(said), MAX_PERSON_TEXT - 40), knownSecrets());
  const wait = waitOnPerson(testId, shown.slice(0, MAX_PERSON_TEXT));
  try {
    for (;;) {
      if (hooks.signal?.aborted) throw hooks.signal.reason ?? new Error('The test was ended.');
      if (until && (await shows(until))) return;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Nobody ended the wait for a person within ${minutes(timeout)}: ${said}`);
      const answer = await Promise.race([wait.answer, pause(until ? Math.min(UNTIL_CHECK_MS, left) : left, hooks)]);
      if (answer === 'done') return;
      if (answer === 'closed') {
        throw new Error(`The connection to ${runHost()} closed while the test waited for a person: ${said}`);
      }
    }
  } finally {
    wait.end();
    hooks.waited(Date.now() - started);
  }
}

/** Whether `until` matches a visible element now, read as an internal call: no step, no trace action. */
async function shows(until: Locator): Promise<boolean> {
  try {
    return await internalCall(until.page(), () => until.isVisible());
  } catch {
    return false;
  }
}

/** Resolves after `ms` (at most a day: a timer's limit), or as Piwi ends the test. */
function pause(ms: number, hooks: PersonWaitHooks): Promise<'later'> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      hooks.signal?.removeEventListener('abort', done);
      resolve('later');
    };
    const timer = setTimeout(done, Math.min(ms, 86_400_000));
    hooks.signal?.addEventListener('abort', done, { once: true });
  });
}

/** A timeout as the error says it: `10 min`, `90 s`. */
function minutes(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`;
}
