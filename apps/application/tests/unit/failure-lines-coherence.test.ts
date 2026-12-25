import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Client } from '@libsql/client';
import { pickMostLikely, nextStepSourceLine, type MostLikely } from '#shared/most-likely';
import type { NextStep } from '#shared/next-step';
import type { ClusterState } from '#shared/cluster-state';
import type { FailureClueStrength } from '#shared/failure-clues';
import type { FailureCluesResult } from '#shared/handlers/test-cases';
import type { DrizzleDB } from '#shared/handlers/db';
import type { FixPlan } from '#shared/fix-plan.types';
import { DEMO_EXECUTIONS } from '#shared/demo/demo-refs.mjs';

/**
 * The failure pages' lines, checked against each other over a freshly generated
 * demo seed. Every failure cluster and every problem execution goes through the
 * shared handlers the REST endpoints and the demo serve (`getFailureCluster`,
 * `getTestRunCase`, `getFailureClues`, `buildFixPlan`, `getLocatorHealing`),
 * with the demo's CI re-runs and with and without an AI provider (the Next
 * step's signals, as `next-step-signals.ts` gathers them for the demo's
 * administrator), and each page's Most likely and Next source
 * line are built the way the pages build them (`pickMostLikely`,
 * `nextStepSourceLine` with the fix plan's patch and the locator healing).
 *
 * The rules, one test each:
 * - a verified fix reads the same in State and Next;
 * - a test that passed on retry compares its attempts or takes its Flake Lab step,
 *   with no Most likely;
 * - a test that did not run gives its reason, and its Next opens the failure that
 *   blocked it or the run, never reproduces or diagnoses;
 * - a Next from the diagnosis quotes it when Most likely shows something else;
 * - a resolved cluster whose verified fix put the diagnosed patch in the code reads resolved and opens its fix;
 * - a cluster and its latest occurrence's execution lead with the same Most likely;
 * - no Next says nothing explains the failure beside a strong or medium Most likely;
 * - no Situation or State sentence says "unassigned";
 * - a cluster-level Next is the same step on its latest occurrence's execution.
 *
 * Each rule reads kinds and sources, not sentences, so a reworded seed keeps
 * passing. A failure names the page and prints its lines. The last test names
 * the seeded rows each rule must reach, so the file cannot pass without
 * checking anything.
 */

/** The demo's administrator persona, whose CI re-runs the pages offer. */
const DEMO_ADMIN = 1;

/** The statuses whose execution page shows Most likely and Next. */
const PROBLEM_STATUSES = ['failed', 'timedOut', 'timedout', 'didnotrun'];

/** The steps a test that did not run takes: open the failure that blocked it, or the run. */
const DID_NOT_RUN_STEPS: ReadonlySet<NextStep['kind']> = new Set(['open-blocker', 'open-run']);

/** The steps a test that passed on retry takes: compare its attempts, or the Flake Lab's next experiment. */
const RETRY_PASS_STEPS: ReadonlySet<NextStep['kind']> = new Set([
  'compare-attempts',
  'reproduce-flake',
  'verify-flake-fix',
]);

/** Cluster-level steps: the cluster page and its latest occurrence's page must agree on them. */
const CLUSTER_LEVEL_STEPS: ReadonlySet<NextStep['kind']> = new Set([
  'mark-resolved',
  'replace-locator',
  'apply-patch',
  'follow-diagnosis',
  'see-what-changed',
]);

/** The State kinds that offer Mark resolved for a fix. */
const RESOLVE_OFFERING_STATES: ReadonlySet<ClusterState['kind']> = new Set([
  'fix-verified-open',
  'stopped-failing-open',
  'ticket-done',
]);

/** The fallback steps, taken when no clue or diagnosis leads to a change. */
const FALLBACK_STEPS: ReadonlySet<NextStep['kind']> = new Set(['diagnose', 'reproduce']);

/** The fallback wording that denies what Most likely shows. */
const NOTHING_KNOWN = /nothing (deterministic|conclusive)/i;

interface DiagnosisFacts {
  summary: string;
  confidence: string | null;
  provider: string | null;
}

/** One page's lines, as the page shows them. */
interface PageLines {
  /** "cluster #10" or "execution #783", with the variant it was built under. */
  label: string;
  page: 'cluster' | 'execution';
  id: number;
  aiConfigured: boolean;
  /** An execution that passed on retry. */
  retryPass: boolean;
  /** An execution that did not run: the sentence its Most likely row gives instead, null when missing. */
  didNotRun: { text: string } | null | false;
  fixVerification: string | null;
  /** The cluster page's latest occurrence, whose clues it shows. */
  latestExecutionId: number | null;
  diagnosis: DiagnosisFacts | null;
  /** Most likely as shown, and the strength of the story or clue it shows. */
  mostLikely: MostLikely | null;
  strength: FailureClueStrength | null;
  next: NextStep | null;
  sourceLine: string | null;
  /** The cluster page's State line. */
  state: ClusterState | null;
  /** The execution page's situation lines, joined. */
  situation: string | null;
}

/** What a rule found: the pages its premise matched, and the ones that broke it. */
interface RuleResult {
  checked: string[];
  violations: string[];
}

const rootDir = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
let outDir: string;
let client: Client;
const pages: PageLines[] = [];
/** Pages built after the seed's cluster diagnoses were changed, see `buildVariants`. */
let variants: PageLines[] = [];

function completedDiagnosis(
  d: { status?: string | null; summary?: string | null; confidence?: string | null; provider?: string | null } | null,
): DiagnosisFacts | null {
  return d && d.status === 'completed' && d.summary
    ? { summary: d.summary, confidence: d.confidence ?? null, provider: d.provider ?? null }
    : null;
}

/** The strength behind a story or clue Most likely; null for the diagnosis. */
function shownStrength(mostLikely: MostLikely | null, clues: FailureCluesResult | null): FailureClueStrength | null {
  if (mostLikely?.source === 'story') return clues?.story?.strength ?? null;
  if (mostLikely?.source === 'clue') return clues?.clues[0]?.strength ?? null;
  return null;
}

function describePage(p: PageLines): string {
  const lines = [p.label];
  if (p.mostLikely) {
    lines.push(`  Most likely [${p.mostLikely.source}, ${p.mostLikely.grade ?? '-'}] ${p.mostLikely.sentence}`);
  }
  if (p.didNotRun !== false) lines.push(`  Most likely [did not run] ${p.didNotRun?.text ?? '(none)'}`);
  if (p.state) lines.push(`  State [${p.state.kind}, action ${p.state.action ?? 'none'}] ${p.state.sentence}`);
  if (p.situation) lines.push(`  Situation ${p.situation}`);
  if (p.next) {
    const actions = [p.next.primary, ...p.next.secondary].map((a) => a.action).join(', ');
    lines.push(
      `  Next [${p.next.kind}, source ${p.next.source ?? 'none'}] ${p.next.title}. ${p.next.why} (${actions})`,
    );
  }
  if (p.sourceLine) lines.push(`  Source ${p.sourceLine}`);
  return lines.join('\n');
}

async function loadSeed(): Promise<{ db: DrizzleDB; now: Date }> {
  // The schema barrel picks PostgreSQL at import time when PIWI_DATABASE_URL is set.
  delete process.env.PIWI_DATABASE_URL;
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const schema = await import('~~/server/database/schema.sqlite');

  // Regenerate into a directory of this file's own, never the tracked
  // public/demo/seed.sql, which other seed tests regenerate concurrently.
  outDir = mkdtempSync(join(tmpdir(), 'piwi-failure-lines-'));
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: outDir },
  });
  client = createClient({ url: `file:${join(outDir, 'piwi.db')}` });
  await client.executeMultiple(readFileSync(join(outDir, 'seed.sql'), 'utf8'));
  return { db: drizzle(client, { schema }) as unknown as DrizzleDB, now: new Date() };
}

async function ids(sql: string): Promise<number[]> {
  return (await client.execute(sql)).rows.map((r) => Number(r.id));
}

async function pageBuilders(db: DrizzleDB, now: Date) {
  const { getTestRunCase, getFailureClues } = await import('#shared/handlers/test-cases');
  const { getFailureCluster } = await import('#shared/handlers/failure-clusters');
  const { clusterNextStepSignals, executionNextStepSignals } = await import('#shared/handlers/next-step-signals');
  const { demoCiAvailable } = await import('~~/app/demo/api/ci-rerun');
  const { buildFixPlan } = await import('~~/server/utils/fix-plan');
  const { getLocatorHealing } = await import('~~/server/utils/locator-healing');

  // The Next step's signals as the demo answers them to its administrator: its CI actions, and an AI provider or none.
  const signalSources = async (sql: string, id: number, aiConfigured: boolean) => {
    const projectId = Number((await client.execute({ sql, args: [id] })).rows[0]!.projectId);
    return {
      aiConfigured: async () => aiConfigured,
      mayDispatch: true,
      ciAvailable: (source: Parameters<typeof demoCiAvailable>[2]) =>
        demoCiAvailable(db as never, projectId, source, DEMO_ADMIN),
    };
  };
  const clusterSignals = async (id: number, aiConfigured: boolean) =>
    clusterNextStepSignals(
      db,
      id,
      await signalSources('SELECT project_id AS projectId FROM failure_clusters WHERE id = ?', id, aiConfigured),
    );
  const executionSignals = async (id: number, aiConfigured: boolean) =>
    executionNextStepSignals(
      db,
      id,
      await signalSources(
        'SELECT r.project_id AS projectId FROM test_runs_cases c JOIN test_runs r ON r.id = c.test_run_id WHERE c.id = ?',
        id,
        aiConfigured,
      ),
    );

  const cluesById = new Map<number, FailureCluesResult>();
  const cluesFor = async (id: number) => {
    if (!cluesById.has(id)) cluesById.set(id, await getFailureClues(db, id));
    return cluesById.get(id)!;
  };
  const plansById = new Map<number, FixPlan | null>();
  const planFor = async (clusterId: number) => {
    if (!plansById.has(clusterId)) plansById.set(clusterId, await buildFixPlan(db, clusterId));
    return plansById.get(clusterId)!;
  };

  // The facts both pages add to the source line: the cluster's fix plan says
  // whether its diagnosis carries a patch and how it validated, and when the
  // step replaces a locator, the execution's locator healing says where its pick
  // comes from.
  async function sourceLine(
    step: NextStep | null,
    facts: { mostLikely: MostLikely | null; diagnosis: DiagnosisFacts | null; scope: 'cluster' | 'execution' },
    clusterId: number | null,
    healingCaseId: number | null,
  ): Promise<string | null> {
    const plan = clusterId != null ? await planFor(clusterId) : null;
    const healing =
      step?.source === 'healing' && healingCaseId != null ? await getLocatorHealing(db, healingCaseId) : null;
    return nextStepSourceLine(step, {
      ...facts,
      diagnosis: facts.diagnosis && {
        ...facts.diagnosis,
        hasPatch: plan?.diagnosis ? Boolean(plan.diagnosis.patch) : null,
        patchStatus: plan?.diagnosis?.patchValidation?.status ?? null,
      },
      healing,
    });
  }

  // The cluster page shows the clues of its latest occurrence (the most-affected
  // test's latest execution when the handler names none) and the cluster's
  // completed diagnosis.
  async function clusterPage(id: number, aiConfigured: boolean, label: string): Promise<PageLines> {
    const cluster = await getFailureCluster(db, id, { ...(await clusterSignals(id, aiConfigured)), now });
    if (!cluster) throw new Error(`cluster #${id} not found`);
    const latest = cluster.latestTestRunsCaseId ?? cluster.affectedTestCases[0]?.recentTestRunsCaseId ?? null;
    const clues = latest != null ? await cluesFor(latest) : null;
    const diagnosis = completedDiagnosis(cluster.diagnosis);
    const mostLikely = pickMostLikely({ story: clues?.story, clues: clues?.clues, diagnosis });
    return {
      label,
      page: 'cluster',
      id,
      aiConfigured,
      retryPass: false,
      didNotRun: false,
      fixVerification: cluster.fixVerification ?? null,
      latestExecutionId: latest,
      diagnosis,
      mostLikely,
      strength: shownStrength(mostLikely, clues),
      next: cluster.nextStep,
      sourceLine: await sourceLine(cluster.nextStep, { mostLikely, diagnosis, scope: 'cluster' }, id, latest),
      state: cluster.clusterState,
      situation: null,
    };
  }

  // The execution page shows Most likely only on a problem execution with a
  // verdict, and Next on a problem execution or one that passed on retry; its
  // source line reads Most likely as computed.
  async function executionPage(id: number, aiConfigured: boolean, label: string): Promise<PageLines> {
    const execution = await getTestRunCase(db, id, null, { ...(await executionSignals(id, aiConfigured)), now });
    if (!execution) throw new Error(`execution #${id} not found`);
    const isProblem = PROBLEM_STATUSES.includes(execution.status);
    const retryPass = execution.status === 'passed' && (execution.retries ?? 0) > 0;
    const clues = isProblem ? await cluesFor(id) : null;
    const diagnosis = completedDiagnosis(execution.failureCluster?.diagnosis ?? null);
    const computed = pickMostLikely({ story: clues?.story, clues: clues?.clues, diagnosis });
    const mostLikely = isProblem && execution.verdict ? computed : null;
    const showsNext = isProblem || retryPass;
    return {
      label,
      page: 'execution',
      id,
      aiConfigured,
      retryPass,
      didNotRun: execution.status === 'didnotrun' ? (execution.didNotRun ?? null) : false,
      fixVerification: execution.failureCluster?.fixVerification ?? null,
      latestExecutionId: null,
      diagnosis,
      mostLikely,
      strength: shownStrength(mostLikely, clues),
      next: showsNext ? execution.nextStep : null,
      sourceLine: showsNext
        ? await sourceLine(
            execution.nextStep,
            { mostLikely: computed, diagnosis, scope: 'execution' },
            execution.failureCluster?.id ?? null,
            id,
          )
        : null,
      state: null,
      situation: execution.situation?.text ?? null,
    };
  }

  // A changed diagnosis changes the cluster's fix plan.
  const forgetPlan = (clusterId: number) => plansById.delete(clusterId);

  return { clusterPage, executionPage, forgetPlan };
}

/**
 * Every diagnosis-verified cluster again, with its latest occurrence's page, twice: resolved as having stopped failing
 * with no fix identified, its verified fix's check kept, so Next follows the diagnosis and says the patch is in the
 * code; then open, with its diagnosed patch recorded as still applying at the fix's commit, so the fix is unconfirmed
 * and the patch leads.
 */
async function buildVariants(builders: Awaited<ReturnType<typeof pageBuilders>>): Promise<PageLines[]> {
  const rows = (
    await client.execute(
      `SELECT c.id, c.fix_landed_run_id AS runId, c.fix_commit AS fixCommit
         FROM failure_clusters c
         JOIN failure_diagnoses d ON d.cluster_id = c.id AND d.scope = 'cluster'
        WHERE c.fix_verification = 'diagnosis-verified' AND c.fix_landed_run_id IS NOT NULL
          AND d.status = 'completed' AND json_extract(d.details, '$.suggestedFix.patch') IS NOT NULL
        ORDER BY c.id`,
    )
  ).rows;
  const out: PageLines[] = [];
  for (const row of rows) {
    const clusterId = Number(row.id);
    const verification = (value: string) =>
      client.execute({
        sql: `UPDATE failure_clusters SET fix_verification = ? WHERE id = ?`,
        args: [value, clusterId],
      });
    await verification('stopped-failing');
    const stopped = await builders.clusterPage(clusterId, true, `cluster #${clusterId}, stopped failing`);
    out.push(stopped);
    if (stopped.latestExecutionId != null) {
      const id = stopped.latestExecutionId;
      out.push(await builders.executionPage(id, true, `execution #${id}, stopped failing`));
    }
    await verification('diagnosis-verified');
    const atFix = { status: 'applies', inCode: false, runId: Number(row.runId), commit: String(row.fixCommit ?? '') };
    await client.execute({
      sql: `UPDATE failure_diagnoses SET details = json_set(details, '$.patchValidationAtFix', json(?))
             WHERE cluster_id = ? AND scope = 'cluster'`,
      args: [JSON.stringify(atFix), clusterId],
    });
    await client.execute({ sql: `UPDATE failure_clusters SET status = 'open' WHERE id = ?`, args: [clusterId] });
    builders.forgetPlan(clusterId);
    const cluster = await builders.clusterPage(clusterId, true, `cluster #${clusterId}, patch applying at its fix`);
    out.push(cluster);
    if (cluster.latestExecutionId != null) {
      const id = cluster.latestExecutionId;
      out.push(await builders.executionPage(id, true, `execution #${id}, patch applying at its fix`));
    }
  }
  return out;
}

beforeAll(async () => {
  const { db, now } = await loadSeed();
  const builders = await pageBuilders(db, now);
  const clusterIds = await ids('SELECT id FROM failure_clusters ORDER BY id');
  const statuses = PROBLEM_STATUSES.map((s) => `'${s}'`).join(', ');
  const problemIds = await ids(`SELECT id FROM test_runs_cases WHERE status IN (${statuses}) ORDER BY id`);
  const retryPassIds = await ids(`SELECT id FROM test_runs_cases WHERE status = 'passed' AND retries > 0 ORDER BY id`);

  for (const aiConfigured of [true, false]) {
    const suffix = aiConfigured ? '' : ' (no AI provider)';
    const clusters: PageLines[] = [];
    for (const id of clusterIds) clusters.push(await builders.clusterPage(id, aiConfigured, `cluster #${id}${suffix}`));
    pages.push(...clusters);
    // Every problem execution, every retry pass, and every cluster's latest
    // occurrence as its handler names it, whatever its status.
    const latestIds = clusters.flatMap((c) => (c.latestExecutionId != null ? [c.latestExecutionId] : []));
    for (const id of [...new Set([...problemIds, ...retryPassIds, ...latestIds])].sort((a, b) => a - b)) {
      pages.push(await builders.executionPage(id, aiConfigured, `execution #${id}${suffix}`));
    }
  }
  variants = await buildVariants(builders);
}, 180_000);

afterAll(() => {
  client?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const all = () => [...pages, ...variants];

/** The execution page of a cluster page's latest occurrence, built under the same variant. */
function latestOccurrencePage(cluster: PageLines): PageLines | undefined {
  const variantOf = variants.includes(cluster) ? variants : pages;
  // A variant's pages share the words after the entity's name.
  const variant = (label: string) => label.replace(/^\S+ #\d+/, '');
  return variantOf.find(
    (p) =>
      p.page === 'execution' &&
      p.id === cluster.latestExecutionId &&
      p.aiConfigured === cluster.aiConfigured &&
      variant(p.label) === variant(cluster.label),
  );
}

function missingLatestOccurrence(cluster: PageLines): string {
  return `${describePage(cluster)}\n  its latest occurrence, execution #${cluster.latestExecutionId}, has no page built`;
}

// ── The rules ────────────────────────────────────────────────────────────────

/**
 * A verified fix reads the same in State and Next: a State that offers Mark
 * resolved for a fix sits beside a Next that marks it resolved, and a Next that
 * applies the diagnosed patch to a verified fix sits beside an unconfirmed fix
 * with no Mark resolved of its own.
 */
function verifiedFixRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (p.page !== 'cluster' || !p.state || !p.next) continue;
    const offersResolve = RESOLVE_OFFERING_STATES.has(p.state.kind);
    const patchOnVerifiedFix = p.fixVerification === 'diagnosis-verified' && p.next.kind === 'apply-patch';
    if (!offersResolve && !patchOnVerifiedFix) continue;
    result.checked.push(p.label);
    const broken = offersResolve
      ? p.state.action === 'mark-resolved' && p.next.kind !== 'mark-resolved'
      : p.state.kind !== 'fix-unconfirmed' || p.state.action === 'mark-resolved';
    if (broken) result.violations.push(describePage(p));
  }
  return result;
}

/** A test that did not run says why, and its Next opens the failure that blocked it or the run. */
function didNotRunRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (p.didNotRun === false) continue;
    result.checked.push(p.label);
    if (!p.didNotRun || !p.next || !DID_NOT_RUN_STEPS.has(p.next.kind)) result.violations.push(describePage(p));
  }
  return result;
}

/** A retry pass compares its attempts or takes its Flake Lab step, and shows no Most likely. */
function retryPassRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (!p.retryPass) continue;
    result.checked.push(p.label);
    if (!p.next || !RETRY_PASS_STEPS.has(p.next.kind) || p.mostLikely) result.violations.push(describePage(p));
  }
  return result;
}

/** A Next from the diagnosis, beside a Most likely that is not that diagnosis, quotes its summary. */
function diagnosisSourceRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (p.next?.source !== 'diagnosis' || p.mostLikely?.source === 'diagnosis' || !p.diagnosis) continue;
    result.checked.push(p.label);
    if (!p.sourceLine?.includes(p.diagnosis.summary.trim())) result.violations.push(describePage(p));
  }
  return result;
}

/** Following the diagnosis, the source line shown in place of the reason says the reason's clause. */
function followDiagnosisReasonRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (p.next?.kind !== 'follow-diagnosis' || !p.next.shortfall || !p.sourceLine) continue;
    result.checked.push(p.label);
    const clause = `${p.next.shortfall[0]!.toUpperCase()}${p.next.shortfall.slice(1)}.`;
    if (!p.next.why.includes(p.next.shortfall) || !p.sourceLine.endsWith(clause)) {
      result.violations.push(describePage(p));
    }
  }
  return result;
}

/** A resolved cluster whose verified fix put the diagnosed patch in the code reads resolved, and Next opens its fix. */
function fixHeldRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (p.next?.kind !== 'see-fix') continue;
    result.checked.push(p.label);
    const stateResolved = p.page !== 'cluster' || p.state?.kind === 'resolved';
    if (!stateResolved || p.next.primary.action !== 'open-url') result.violations.push(describePage(p));
  }
  return result;
}

/** A cluster page and its latest occurrence's page lead with the same Most likely. */
function sameMostLikelyRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (p.page !== 'cluster' || p.latestExecutionId == null) continue;
    result.checked.push(p.label);
    const execution = latestOccurrencePage(p);
    if (!execution) {
      result.violations.push(missingLatestOccurrence(p));
      continue;
    }
    const same =
      p.mostLikely?.source === execution.mostLikely?.source &&
      p.mostLikely?.sentence === execution.mostLikely?.sentence;
    if (!same) result.violations.push(`${describePage(p)}\n${describePage(execution)}`);
  }
  return result;
}

/** No Next says nothing explains the failure beside a strong or medium story or clue. */
function noDenialRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (!p.next || (p.strength !== 'strong' && p.strength !== 'medium')) continue;
    result.checked.push(p.label);
    if ([p.next.title, p.next.why, p.sourceLine ?? ''].some((text) => NOTHING_KNOWN.test(text))) {
      result.violations.push(describePage(p));
    }
  }
  return result;
}

/** Ownership is an assignee or an owner, never "unassigned". */
function noUnassignedRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    const sentence = p.page === 'cluster' ? p.state?.sentence : p.situation;
    if (!sentence) continue;
    result.checked.push(p.label);
    if (/unassigned/i.test(sentence)) result.violations.push(describePage(p));
  }
  return result;
}

/** A cluster-level Next is the same step on the cluster's latest occurrence's page. */
function sameClusterStepRule(): RuleResult {
  const result: RuleResult = { checked: [], violations: [] };
  for (const p of all()) {
    if (p.page !== 'cluster' || !p.next || !CLUSTER_LEVEL_STEPS.has(p.next.kind)) continue;
    result.checked.push(p.label);
    const execution = latestOccurrencePage(p);
    if (!execution) {
      result.violations.push(missingLatestOccurrence(p));
      continue;
    }
    if (execution.next?.kind !== p.next.kind) result.violations.push(`${describePage(p)}\n${describePage(execution)}`);
  }
  return result;
}

describe('failure page lines over the demo seed', () => {
  test('a verified fix reads the same in State and Next', () => {
    expect(verifiedFixRule().violations).toEqual([]);
  });

  test('a test that did not run says why, and its Next opens the failure that blocked it or the run', () => {
    expect(didNotRunRule().violations).toEqual([]);
  });

  test('a test that passed on retry compares its attempts or takes its Flake Lab step, with no Most likely', () => {
    expect(retryPassRule().violations).toEqual([]);
  });

  test('a Next from the diagnosis quotes it when Most likely shows something else', () => {
    expect(diagnosisSourceRule().violations).toEqual([]);
  });

  test('following the diagnosis, the source line gives the reason Next gives', () => {
    expect(followDiagnosisReasonRule().violations).toEqual([]);
  });

  test('a resolved cluster whose fix held reads resolved and opens its fix commit', () => {
    expect(fixHeldRule().violations).toEqual([]);
  });

  test("a cluster and its latest occurrence's execution lead with the same Most likely", () => {
    expect(sameMostLikelyRule().violations).toEqual([]);
  });

  test('no Next says nothing explains the failure beside a strong or medium Most likely', () => {
    expect(noDenialRule().violations).toEqual([]);
  });

  test('no Situation or State sentence says "unassigned"', () => {
    expect(noUnassignedRule().violations).toEqual([]);
  });

  test("a cluster-level Next is the same step on its latest occurrence's execution", () => {
    expect(sameClusterStepRule().violations).toEqual([]);
  });

  test('every rule reaches the seeded pages it is about', () => {
    const reached = (rule: () => RuleResult) => rule().checked;
    // Cluster #5 stopped failing: State and Next both mark it resolved. Cluster #3's fix verified its diagnosis:
    // open again, with its patch applying at the fix, both lead with the patch.
    expect(reached(verifiedFixRule)).toEqual(
      expect.arrayContaining(['cluster #5', 'cluster #3, patch applying at its fix']),
    );
    const execution = (name: keyof typeof DEMO_EXECUTIONS) => `execution #${DEMO_EXECUTIONS[name]}`;
    // darkModeDidNotRun never started: its run stopped at its failure budget. cartDidNotRun was blocked by an
    // earlier failure in its serial group.
    expect(reached(didNotRunRule)).toEqual(
      expect.arrayContaining([execution('darkModeDidNotRun'), execution('cartDidNotRun')]),
    );
    // darkModePassedOnRetry failed its first attempt in the seed's generic flaky test; discountPassedOnRetry is
    // the Flake Lab's verified flake.
    expect(reached(retryPassRule)).toEqual(
      expect.arrayContaining([execution('darkModePassedOnRetry'), execution('discountPassedOnRetry')]),
    );
    // The Pay timeout and cluster #1 lead with the quote story while Next applies the diagnosed patch; cluster #3,
    // having stopped failing, with the server error while Next follows the diagnosis.
    expect(reached(diagnosisSourceRule)).toEqual(
      expect.arrayContaining([execution('payTimeoutLatest'), 'cluster #1', 'cluster #3, stopped failing']),
    );
    // Cluster #3's verified fix put its patch in the code: having stopped failing since, the cluster page and its
    // latest occurrence follow the diagnosis and say so.
    expect(reached(followDiagnosisReasonRule)).toEqual(
      expect.arrayContaining([
        'cluster #3, stopped failing',
        expect.stringMatching(/^execution #\d+, stopped failing$/),
      ]),
    );
    // Resolved with that fix, the login 500 and cluster #3 point at the fix commit.
    expect(reached(fixHeldRule)).toEqual(expect.arrayContaining(['cluster #3', execution('apiLogin500')]));
    expect(reached(sameMostLikelyRule)).toEqual(expect.arrayContaining(['cluster #1', 'cluster #10']));
    // cartNewFailure leads with a strong clue; Next diagnoses with AI, or reproduces it
    // locally without a provider. Both fallback steps must meet a strong or
    // medium Most likely somewhere, or the rule checks nothing it is about.
    const denials = reached(noDenialRule);
    expect(denials).toEqual(
      expect.arrayContaining([execution('cartNewFailure'), `${execution('cartNewFailure')} (no AI provider)`]),
    );
    const fallbackKinds = new Set(
      all()
        .filter((p) => denials.includes(p.label) && p.next && FALLBACK_STEPS.has(p.next.kind))
        .map((p) => p.next!.kind),
    );
    expect([...fallbackKinds].sort()).toEqual([...FALLBACK_STEPS].sort());
    expect(reached(noUnassignedRule)).toEqual(expect.arrayContaining(['cluster #1', execution('payTimeoutLatest')]));
    // Apply the patch, replace the locator, mark resolved.
    expect(reached(sameClusterStepRule)).toEqual(
      expect.arrayContaining([
        'cluster #1',
        'cluster #2',
        'cluster #10, stopped failing',
        'cluster #3, patch applying at its fix',
      ]),
    );
  });
});
