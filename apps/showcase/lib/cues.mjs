// The cues the fix's CI run waits for (`showcaseCue`, `examples/sample-app/tests/showcase-cue.ts`), so a beat acts on
// the state the watched test stands in, whatever the take's pace: `watched`, an automatic fixture of the shop's
// (`shop-fixtures.ts`) that holds that test alone, by its title, before it starts; and `pause`, the first line of
// `CheckoutPage.placeOrder`, before its first call, where the beat pauses it. The test says it stands at a cue with
// `<name>.waiting` in the folder its run's environment names, takes `<name>.go` once the showcase writes it, removing
// both, and fails once the sample's longest wait has passed.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The variable that names the cues' folder to the run, and the longest the test waits for one (the sample's own). */
export const CUES_ENV = 'SHOWCASE_CUES';
export const CUE_WAIT_MS = 180_000;

/** The cues' names, as the sample's code calls them. */
export const CUE = { watched: 'watched', pause: 'pause' };

/** The CI test the dashboard's beats watch and pause, the one the redesign broke, which the cue `watched` holds. */
export const WATCHED_TEST = 'places an order';

/**
 * The call of `source` right after its cue `name`, where a Pause asked at that cue stops the test: its 1-based line
 * and the locator it acts on (`this.page.<locator>.<action>(…)`); null when no line calls the cue, a locator of null
 * when the next line acts on none.
 */
export function callAfterCue(source, name) {
  const lines = source.split('\n');
  const cue = lines.findIndex((line) => line.includes(`showcaseCue('${name}')`));
  if (cue < 0) return null;
  const locator = lines[cue + 1]?.match(/this\.page\.(.+)\.\w+\(/)?.[1] ?? null;
  return { line: cue + 2, locator };
}

/** The cues of one CI run, in a folder of their own. */
export class Cues {
  constructor(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    this.dir = dir;
  }

  /** What the run's environment names the folder by. */
  get env() {
    return { [CUES_ENV]: this.dir };
  }

  /** Whether the test stands at cue `name` now, not given yet. */
  standing(name) {
    return fs.existsSync(path.join(this.dir, `${name}.waiting`));
  }

  /** Lets the test go on from cue `name`, now or as it comes to it. */
  give(name) {
    fs.rmSync(path.join(this.dir, `${name}.waiting`), { force: true });
    fs.writeFileSync(path.join(this.dir, `${name}.go`), '');
  }
}
