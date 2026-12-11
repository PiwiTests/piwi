/**
 * How a connected app that runs tests (the desktop app, Piwi Runner) stands for the instance, as **Connected apps**
 * says it: online, reachable while it asks for its requests instead of holding its stream, or unreachable, with why and
 * what to do.
 */

/**
 * How recently a target with an open stream must have called the instance to show as online: its app calls a target
 * route (`GET /api/run-targets/requests`) every minute while its stream is open, and every 15 seconds while it has
 * none, since a connection a sleeping laptop dropped can look open for minutes.
 */
export const RUN_TARGET_ONLINE_MS = 2 * 60_000;

export interface RunTargetPresence {
  /** `online`: it takes requests at once; `polling`: as it next asks for them; `unreachable`: not now. */
  tone: 'online' | 'polling' | 'unreachable';
  label: string;
  /** Why it is not online, and what to do; null while it is. */
  reason: string | null;
}

/** The app as a sentence names it. */
const APP_NAMES: Record<'desktop' | 'runner', string> = { desktop: 'The desktop app', runner: 'Piwi Runner' };

/**
 * How a target stands from what the instance knows of it: whether its stream is open now (`online`) and when it last
 * called a target route (`lastSeenAt`).
 */
export function runTargetPresence(
  kind: 'desktop' | 'runner',
  target: { online: boolean; lastSeenAt: Date | string | null },
  now = Date.now(),
): RunTargetPresence {
  const app = APP_NAMES[kind];
  if (target.online) return { tone: 'online', label: 'Online now', reason: null };
  const seen = target.lastSeenAt == null ? Number.NaN : new Date(target.lastSeenAt).getTime();
  if (Number.isNaN(seen)) {
    return {
      tone: 'unreachable',
      label: 'Never connected',
      reason: `${app} was allowed but has not called this instance since: open it on that machine.`,
    };
  }
  if (now - seen < RUN_TARGET_ONLINE_MS) {
    return {
      tone: 'polling',
      label: 'Online, without its live connection',
      reason: `${app} calls this instance, but its live connection is closed: it is reconnecting, or a proxy between them cuts long connections and it asks for its requests every 15 seconds, so a request can wait that long.`,
    };
  }
  const keep =
    kind === 'runner'
      ? ' Turn on Start on login there, so it runs in the tray from the moment you sign in.'
      : ' Leave it running, in the tray, to take requests.';
  return {
    tone: 'unreachable',
    label: 'Unreachable',
    reason: `${app} has not called this instance for more than 2 minutes: it is not running on that machine, the machine sleeps, or it cannot reach this instance.${keep}`,
  };
}
