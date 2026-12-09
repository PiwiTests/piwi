// The cues the fix's CI run waits for: `places an order` waits at the moments the story watches and pauses it
// (`showcaseCue`, `examples/sample-app/tests/showcase-cue.ts`), so a beat acts on the state the test stands in,
// whatever the take's pace. The test says it stands at a cue with `<name>.waiting` in the folder its run's environment
// names, and goes on once the showcase writes `<name>.go`, or once the sample's longest wait has passed.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The variable that names the cues' folder to the run, and the longest the test waits for one (the sample's own). */
export const CUES_ENV = 'SHOWCASE_CUES';
export const CUE_WAIT_MS = 180_000;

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

  /** Whether the test stands at cue `name`. */
  standing(name) {
    return fs.existsSync(path.join(this.dir, `${name}.waiting`));
  }

  /** Lets the test go on from cue `name`, now or as it comes to it. */
  give(name) {
    fs.writeFileSync(path.join(this.dir, `${name}.go`), '');
  }
}
