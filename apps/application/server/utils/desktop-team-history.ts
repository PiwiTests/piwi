/**
 * The Tests panel's team results, on the desktop app's server: the tests that failed last or are flaky in the team
 * project the folder of a local project is linked to, asked through the run target's key (`teamTestHistory`) and
 * checked (`teamTestHistoryOf`). Run on change puts them in its first turns with this app's own, and the panel filters
 * by them.
 *
 * Answers and refusals are kept in memory for two minutes per connection, instance and team project, never on disk.
 */
import {
  runTargetConnection,
  runTargetGeneration,
  teamProjectOfFolder,
  teamTestHistory,
} from '@piwitests/editor/run-target';
import { teamTestHistoryOf, type TeamTestHistory } from '#shared/desktop-tests';
import type { DesktopTeamComparisonProblem } from './desktop-team-comparison';
import { desktopLinkedFolder } from './desktop-links';

/** How long an answer of the team instance is kept. */
const KEEP_MS = 2 * 60 * 1000;
/** How many answers are kept at most. */
const KEEP_MAX = 50;

export type DesktopTeamHistory =
  | { status: 'ok'; instance: string; teamProjectId: number; history: TeamTestHistory }
  | { status: 'unavailable'; problem: DesktopTeamComparisonProblem; message: string };

const kept = new Map<string, { at: number; answer: DesktopTeamHistory }>();
const asking = new Map<string, Promise<DesktopTeamHistory>>();

/** Forget every kept answer; for tests. */
export function forgetTeamHistories(): void {
  kept.clear();
  asking.clear();
}

/**
 * The team instance's tests that failed last or are flaky, for local project `projectId`, or why there are none. The
 * instance's answer, or its refusal, is kept two minutes, unless `refresh` asks again; one request at a time is made
 * for the same answer.
 */
export async function desktopTeamHistory(
  projectId: number,
  { now = Date.now(), refresh = false }: { now?: number; refresh?: boolean } = {},
): Promise<DesktopTeamHistory> {
  const connection = runTargetConnection();
  if (connection.state === 'none' || connection.state === 'revoked' || connection.state === 'signing-in') {
    return { status: 'unavailable', problem: 'not-connected', message: 'The app is connected to no team instance.' };
  }
  const folder = desktopLinkedFolder(projectId);
  if (!folder) {
    return {
      status: 'unavailable',
      problem: 'no-folder',
      message: 'This project has no folder linked on this machine.',
    };
  }
  // An answer serves the connection that read it alone: a disconnect, a revoke or another key makes a new one.
  const generation = runTargetGeneration();
  const key = JSON.stringify([generation, connection.instance, await teamProjectOfFolder(folder)]);
  const hit = kept.get(key);
  if (!refresh && hit && now - hit.at < KEEP_MS) return hit.answer;
  const pending = asking.get(key);
  if (pending) return pending;
  const asked = askTeam(folder).then((answer) => {
    if (runTargetGeneration() === generation) {
      kept.delete(key);
      kept.set(key, { at: now, answer });
      while (kept.size > KEEP_MAX) kept.delete(kept.keys().next().value!);
    }
    return answer;
  });
  asking.set(key, asked);
  try {
    return await asked;
  } finally {
    asking.delete(key);
  }
}

async function askTeam(folder: string): Promise<DesktopTeamHistory> {
  const answered = await teamTestHistory(folder);
  if (!answered.ok) return { status: 'unavailable', problem: answered.problem, message: answered.message };
  const history = teamTestHistoryOf(answered.answer);
  if (!history) {
    return {
      status: 'unavailable',
      problem: 'unreadable',
      message: 'The team instance answered something this app cannot read.',
    };
  }
  return { status: 'ok', instance: answered.instance, teamProjectId: answered.projectId, history };
}
