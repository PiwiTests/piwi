import { describe, expect, test } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The files that open seeded entities read their ids from shared/demo/demo-refs.mjs, so a seed change that moves
// an id is fixed there alone (the seed-consistency test says which name no longer fits).
const appDir = fileURLToPath(new URL('../..', import.meta.url));

const READERS = [
  ...readdirSync(join(appDir, 'shared/demo'))
    .filter((f) => /\.(mjs|ts)$/.test(f) && f !== 'demo-refs.mjs')
    .map((f) => `shared/demo/${f}`),
  ...readdirSync(join(appDir, 'shared/guide-anchors'))
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => `shared/guide-anchors/${f}`),
  ...readdirSync(join(appDir, 'app/utils/demo-tour'))
    .filter((f) => f.endsWith('.ts'))
    .map((f) => `app/utils/demo-tour/${f}`),
  ...readdirSync(join(appDir, 'scripts/lib'))
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => `scripts/lib/${f}`),
  'scripts/take-feature-screenshots.mjs',
  'scripts/check-demo-runtime.mjs',
  'scripts/measure-detail-pages.mjs',
  'tests/test-run-case-page.spec.ts',
  'tests/cluster-page-layout.spec.ts',
  'tests/fix-plan.spec.ts',
  'tests/live/assistant-questions.ts',
  'tests/live/assistant-live.spec.ts',
  'tests/unit/demo-assistant-answers.test.ts',
];

/** Routes of entities a scene mocks rather than opens from the seed. */
const MOCKED = [
  // A desktop session's run, served by the scene's own route handler.
  'scripts/take-feature-screenshots.mjs: page: { id: 41, url: `${new URL(page.url()).origin}/test-runs/41` },',
  // A test of the team instance a local comparison reads, answered by the scene.
  "scripts/take-feature-screenshots.mjs: path: '/test-cases/41',",
  // The run of a pull-request comment rendered for a made-up instance.
  'scripts/take-feature-screenshots.mjs: runUrl: `${site}/test-runs/412`,',
];

const SEEDED_ROUTE_RE = /(?:test-runs|test-run-cases|failure-clusters|test-cases|bug-reports)\/(\d+)(?!\d)/;

function literalIds(rel: string): string[] {
  const found: string[] = [];
  for (const line of readFileSync(join(appDir, rel), 'utf8').split('\n')) {
    const code = line.trim();
    if (/^(\*|\/\/|\/\*)/.test(code)) continue;
    const match = SEEDED_ROUTE_RE.exec(code);
    // An id past any seeded one is a route that answers 404 on purpose; a made-up instance's URL is no demo route.
    if (!match || Number(match[1]) >= 9999 || /example\.com|acme\.test/.test(code)) continue;
    if (MOCKED.includes(`${rel}: ${code}`)) continue;
    found.push(code);
  }
  return found;
}

describe('seeded ids are named in demo-refs.mjs', () => {
  test.each(READERS)('%s writes no seeded id as a number', (rel) => {
    expect(literalIds(rel), `${rel}: read the id from shared/demo/demo-refs.mjs`).toEqual([]);
  });

  test('every mocked route is still in its file', () => {
    for (const entry of MOCKED) {
      const [rel, code] = entry.split(/: (.*)/s);
      expect(readFileSync(join(appDir, rel!), 'utf8'), entry).toContain(code);
    }
  });
});
