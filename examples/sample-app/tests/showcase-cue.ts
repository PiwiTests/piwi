/**
 * Piwi's showcase films `places an order` on CI and acts on it at two cues: `watched` and `pause`. Only a run whose
 * environment names the showcase's folder (`SHOWCASE_CUES`) waits for them; any other run goes on at once.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const SHOWCASE_CUES_ENV = 'SHOWCASE_CUES';

/** The test the showcase films. */
export const SHOWCASE_TEST = 'places an order';

/** The longest a cue waits before it fails the test. */
export const SHOWCASE_CUE_WAIT_MS = 180_000;

/** Whether the test titled `title` is the one the showcase films, in the showcase's own run. */
export function showcaseFilms(title: string): boolean {
  return !!process.env[SHOWCASE_CUES_ENV] && title === SHOWCASE_TEST;
}

/** Waits for the showcase's cue `name`: writes `<name>.waiting`, then takes `<name>.go` once the showcase writes it. */
export async function showcaseCue(name: string, waitMs = SHOWCASE_CUE_WAIT_MS): Promise<void> {
  const dir = process.env[SHOWCASE_CUES_ENV];
  if (!dir) return;
  const waiting = path.join(dir, `${name}.waiting`);
  const go = path.join(dir, `${name}.go`);
  fs.writeFileSync(waiting, '');
  try {
    const until = Date.now() + waitMs;
    while (!fs.existsSync(go)) {
      if (Date.now() >= until) throw new Error(`Piwi's showcase gave no cue "${name}" within ${waitMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    fs.rmSync(go, { force: true });
  } finally {
    fs.rmSync(waiting, { force: true });
  }
}
