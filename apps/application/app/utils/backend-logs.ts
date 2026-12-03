/** How a backend log's level reads, across integrations (.NET writes `Warning`, Nitro `warn`). */
import { STATUS_PALETTE } from '@piwitests/run-ui/status-palette';

/** 3 critical or fatal, 2 error, 1 warning, 0 anything else. */
export function logLevelRank(level: string): number {
  const l = level.toLowerCase();
  if (l === 'critical' || l === 'fatal') return 3;
  if (l === 'error') return 2;
  if (l === 'warning' || l === 'warn') return 1;
  return 0;
}

/** The text class a log level is written in: the failed outcome's for an error, the warning tone for a warning. */
export function logLevelTextClass(level: string): string {
  const rank = logLevelRank(level);
  if (rank >= 2) return STATUS_PALETTE.failed.text;
  if (rank === 1) return 'text-warning-700 dark:text-warning-400';
  return 'text-muted';
}
