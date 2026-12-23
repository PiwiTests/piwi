/**
 * What the hooks do in this process right now, and what they have done: the levers a test turns on, and what every hook
 * reports to. What one hook alone keeps stays in its module.
 */
export const state = {
  fastScreenshots: false,
  retryIntervals: undefined as number[] | undefined,
  failFast: false,
  skipStabilityWait: false,
  fastReset: false,
  keepStaticCache: false,
  screenshotMatches: false,
  earlyInjection: false,
  fastTraces: false,
  fastActions: false,
  /** fastStackTraces' server part: an evaluation's race against its context's destruction captures no stack. */
  lightRaces: false,
  /** fastStackTraces' server part: a call starts with no stack captured for the error of its timeout. */
  lightTimeouts: false,
  /** fastStackTraces' server part, on Chromium: a command is sent with one frame captured for the error of its failure. */
  lightCommands: false,
  /** The first internal that did not have the expected shape. */
  error: undefined as Error | undefined,
  counters: {
    optimizedScreenshots: 0,
    shortenedRetries: 0,
    failedFast: 0,
    skippedStabilityWaits: 0,
    fastResets: 0,
    skippedPointerResets: 0,
    screenshotMatches: 0,
    rememberedScreenshots: 0,
    keptCaches: 0,
    lightPageResets: 0,
    earlyInjections: 0,
    deferredSnapshots: 0,
    lightRaces: 0,
    lightTimeouts: 0,
    lightCommands: 0,
    fastLookups: 0,
    repeatedLookupReads: 0,
    deferredPreviews: 0,
    earlyPoints: 0,
  },
};
