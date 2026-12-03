/** How a backend log's level reads, across integrations (.NET writes `Warning`, Nitro `warn`). */

/** 3 critical or fatal, 2 error, 1 warning, 0 anything else. */
export function logLevelRank(level: string): number {
  const l = level.toLowerCase();
  if (l === 'critical' || l === 'fatal') return 3;
  if (l === 'error') return 2;
  if (l === 'warning' || l === 'warn') return 1;
  return 0;
}

/** The badge color of a log level. */
export function logLevelColor(level: string): 'error' | 'warning' | 'info' | 'neutral' {
  const rank = logLevelRank(level);
  if (rank >= 2) return 'error';
  if (rank === 1) return 'warning';
  const l = level.toLowerCase();
  if (l === 'info' || l === 'information') return 'info';
  return 'neutral';
}
