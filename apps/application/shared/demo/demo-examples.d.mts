/**
 * Type declarations for the demo examples registry.
 * See `demo-examples.mjs` for the entries and the `expect` vocabulary.
 */

/** What the generated seed must hold for an example's route to show what it promises. */
export interface DemoExampleExpect {
  testCase?: { id: number; title: string };
  execution?: { id: number; title: string };
  project?: { id: number; name: string };
  cluster?: { id: number; story: string };
  run?: { id: number; project: string };
  diagnosis?: 'with-patch' | 'none';
  fixLanded?: true;
  issue?: { key: string; status: string };
  declaredMore?: number;
  lab?:
    | 'untested'
    | 'not-reproduced'
    | 'amplified'
    | 'reproduced'
    | 'still-fails'
    | 'inconclusive'
    | 'verified'
    | 'flaked-again';
  /** The test's newest Flake Lab experiment ran its first arm after the control `runs` times, failing `failed`. */
  labArm?: { failed: number; runs: number };
  /** The run's resource report names a leak; with `leakedTests`, its leaks span that many tests. */
  resources?: 'leaky' | { leakedTests: number };
  /** The run is flagged as an incident; with counts, its failed and executed tests are these. */
  incident?: true | { failed: number; executed: number };
  /** The run holds errors Playwright reported outside its tests. */
  runErrors?: true;
  /** The execution holds what its test wrote to stdout or stderr. */
  output?: true;
  coverageGap?: 'restarted' | 'unreachable';
  gaps?: { detectors: string[] };
  suspects?: { path: string; granularity?: 'lines' | 'functions' | 'files' };
  coverage?: { serverFiles: number; browserFiles: number; runCoverage?: true };
  fileCoverage?: { path: string; tests: number; executable?: true };
  combinedCoverage?: { suites: number; filesWithoutData: number };
  supersededCoverage?: { branch: string; carried: string };
  insight?: 'divergence' | 'path-variation';
  /** The execution's error, else the error of the cluster's executions, holds each string. */
  errorSays?: string[];
  /** The run ran on `count` shards, each with `workers` workers. */
  shards?: { count: number; workers: number };
}

export interface DemoExample {
  /** Stable, kebab-case. */
  id: string;
  /** The docs page that renders it, as a path under `apps/docs/` without `.md` (`features/flake-lab`). */
  doc: string;
  /** The link text: where it is, `Project › test`. */
  title: string;
  /** One sentence on what the screen shows, plain text. */
  shows: string;
  /** The demo route, from the demo's root (`/test-cases/35?tab=flakiness`). */
  route: string;
  expect: DemoExampleExpect;
}

export declare const DEMO_EXAMPLES: readonly DemoExample[];

/** The examples a docs page renders, in registry order. */
export declare function demoExamplesFor(doc: string): DemoExample[];

/** Why a feature of the catalog has no demo example, by a need of its catalog entry. */
export declare const NO_DEMO_EXAMPLE_NEEDS: Readonly<Record<string, string>>;
/** Why a feature of the catalog has no demo example, by its docs page. */
export declare const NO_DEMO_EXAMPLE: Readonly<Record<string, string>>;
