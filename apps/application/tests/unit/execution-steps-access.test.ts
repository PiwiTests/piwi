import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/**
 * An execution's steps are read and written by `server/utils/execution-steps.ts` alone: it reads the steps table
 * first and the inline `test_runs_cases.steps` column second, and decodes what it reads. Any other code of the server,
 * the shared modules or the app (the demo included) that reads either, or selects a whole execution row (which would
 * hold the inline column, null for every execution whose steps are in the steps table), fails here.
 *
 * `server/utils/error-secrets-backfill.ts` reads and rewrites the inline column alone: it hides secrets in what was
 * stored before ingest hid them, and the steps table holds only steps ingest has hidden.
 */

const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCANNED = ['server', 'shared', 'app'];
const SKIPPED = ['server/database/schema', 'server/database/migrations'];
const OWNER = 'server/utils/execution-steps.ts';
const INLINE_ONLY = 'server/utils/error-secrets-backfill.ts';
const EXTENSIONS = /\.(ts|mts|cts|js|mjs|cjs|vue)$/;

/** The ways code reaches the steps of an execution. */
const STEP_READS: Array<{ what: string; pattern: RegExp; inline?: true }> = [
  { what: 'reads the inline steps column', pattern: /\btestRunsCases\s*\.\s*steps\b/, inline: true },
  { what: 'reads the inline steps column by its name', pattern: /\btestRunsCases\s*\[\s*['"`]steps['"`]\s*\]/ },
  { what: 'reads the inline steps column in SQL', pattern: /\btest_runs_cases\s*\.\s*["`]?steps\b/ },
  { what: 'reads the steps table', pattern: /\btestRunsCaseSteps\b/ },
  { what: 'reads the steps table in SQL', pattern: /\btest_runs_case_steps\b/ },
  {
    what: 'selects whole execution rows',
    pattern: /\.select\(\s*\)\s*\.from\(\s*(?:[\w$]+\.)?testRunsCases\s*\)/,
  },
  { what: 'selects every column of the executions', pattern: /getTableColumns\(\s*(?:[\w$]+\.)?testRunsCases\s*\)/ },
  { what: 'queries execution rows', pattern: /\.query\s*\.\s*testRunsCases\b/ },
  { what: 'reads whole execution rows in SQL', pattern: /\bselect\s+\*\s+from\s+["`]?test_runs_cases["`]?(?!\w)/i },
];

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (EXTENSIONS.test(entry.name)) files.push(path);
  }
  return files;
}

const files = SCANNED.flatMap((dir) => sourceFiles(join(APP_ROOT, dir)))
  .map((path) => relative(APP_ROOT, path).split(sep).join('/'))
  .filter((path) => !SKIPPED.some((skipped) => path.startsWith(skipped)));

/** What a file does with the steps, one entry per kind of read; the inline-only file may read the inline column. */
function stepReads(text: string, path = ''): string[] {
  return STEP_READS.filter(({ pattern, inline }) => pattern.test(text) && !(inline && path === INLINE_ONLY)).map(
    ({ what }) => what,
  );
}

describe("an execution's steps", () => {
  test('are read by server/utils/execution-steps.ts alone', () => {
    const offenders = files
      .filter((path) => path !== OWNER)
      .flatMap((path) => stepReads(readFileSync(join(APP_ROOT, path), 'utf8'), path).map((what) => `${path} ${what}`));
    expect(offenders).toEqual([]);
  });

  test('the scan covers the code that reads them', () => {
    for (const path of [OWNER, INLINE_ONLY, 'shared/handlers/test-cases.ts', 'app/demo/api/reporter.ts']) {
      expect(files).toContain(path);
    }
    expect(files.some((path) => path.startsWith('server/database/schema'))).toBe(false);
    const owner = readFileSync(join(APP_ROOT, OWNER), 'utf8');
    expect(stepReads(owner)).toEqual(
      expect.arrayContaining([
        'reads the inline steps column',
        'reads the steps table',
        'reads the steps table in SQL',
      ]),
    );
    expect(stepReads(readFileSync(join(APP_ROOT, INLINE_ONLY), 'utf8'))).toContain('reads the inline steps column');
  });

  test('the patterns find each way of reading them', () => {
    const reads = [
      'db.select({ steps: testRunsCases.steps }).from(testRunsCases)',
      'const [row] = await db.select().from(testRunsCases).where(eq(testRunsCases.id, id));',
      'await db\n  .select()\n  .from(schema.testRunsCases)',
      'db.select(getTableColumns(testRunsCases)).from(testRunsCases)',
      'await db.query.testRunsCases.findFirst()',
      'row = testRunsCases["steps"]',
      'sql`SELECT * FROM test_runs_cases WHERE id = ${id}`',
      'sql`select test_runs_cases.steps from test_runs_cases`',
      'db.select().from(testRunsCaseSteps)',
      'sql`select steps from test_runs_case_steps`',
    ];
    for (const text of reads) expect(stepReads(text), text).not.toEqual([]);
    const allowed = [
      'db.select({ id: testRunsCases.id, stepEvents: testRunsCases.stepEvents }).from(testRunsCases)',
      'db.select(executionColumns).from(testRunsCases)',
      'await readExecutionSteps(db, ids)',
      'db.select().from(testRuns)',
      'sql`SELECT id FROM test_runs_cases`',
    ];
    for (const text of allowed) expect(stepReads(text), text).toEqual([]);
  });
});
