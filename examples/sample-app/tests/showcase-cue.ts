/**
 * Piwi's showcase films this suite on the real tools: it watches `places an order` run on CI from the dashboard and
 * pauses it there, at moments of its own story. The test waits for the showcase's cue at those moments, in that run
 * alone: in any other run, `showcaseCue` returns at once.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The variable that names the folder the showcase gives its cues in; unset in any other run. */
export const SHOWCASE_CUES_ENV = 'SHOWCASE_CUES';

/** The longest the test waits for a cue: past it, the test goes on. */
export const SHOWCASE_CUE_WAIT_MS = 180_000;

/**
 * Waits here for the showcase's cue `name`, when the run's environment names the showcase's folder: the test says it
 * stands here with the file `<name>.waiting`, and goes on once the showcase writes `<name>.go`.
 */
export async function showcaseCue(name: string): Promise<void> {
  const dir = process.env[SHOWCASE_CUES_ENV];
  if (!dir) return;
  fs.writeFileSync(path.join(dir, `${name}.waiting`), '');
  const until = Date.now() + SHOWCASE_CUE_WAIT_MS;
  while (!fs.existsSync(path.join(dir, `${name}.go`)) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
