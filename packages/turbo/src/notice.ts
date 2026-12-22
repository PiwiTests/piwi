// What turbo tells the user without being asked: that something it was to do is off, or does not fit where it runs.

/** The variable that lists what this run has said, for the processes it starts. */
export const NOTICES = 'PIWI_TURBO_NOTICES';

/** Writes `message` to stderr, once in a run and the processes it starts for each `subject`. */
export function notice(subject: string, message: string): void {
  const said = process.env[NOTICES]?.split(',') ?? [];
  if (said.includes(subject)) return;
  process.env[NOTICES] = [...said, subject].join(',');
  process.stderr.write(`[piwi-turbo] ${message}\n`);
}
