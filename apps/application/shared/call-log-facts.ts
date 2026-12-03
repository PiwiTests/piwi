/**
 * What an action's call log says beyond its lines (`log` events of a trace, or the `Call log:` lines of an error): for
 * a call that failed, the element's last state and the value an assertion last received; the element the locator last
 * resolved to, how many times the call tried again, which element took the pointer events meant for its target, and
 * the states it waited for. A pure function of the lines and of whether the call failed.
 */
import { callLogLineText, readCallLogLines, type CallLogState } from '#shared/error-parse';
import { hideSecretsInText } from '@piwitests/core/mask';

export interface CallLogFacts {
  /** Whether the call failed. */
  failed: boolean;
  /**
   * For a call that failed, the element's last state the log reported (`not-enabled`, `intercepts-pointer`,
   * `not-found`). A call that passed has none: a state its log reported before it passed is stale.
   */
  state?: CallLogState;
  /** The line that reported it. */
  stateLine?: string;
  /** How many elements the locator matched, when the state is `resolved-count`. */
  matched?: number;
  /** The value a failed assertion last received, as Playwright quotes it (`"disabled"`). */
  received?: string;
  /** The element the locator last resolved to, as Playwright prints it (`<button disabled>Pay now</button>`). */
  resolvedTo?: string;
  /**
   * How many times the call tried again: an action's `retrying … action` lines, or an assertion's checks of the
   * element after its first (each `unexpected value` line is a check that failed; one that passed logs none).
   */
  retries: number;
  /** The element that received the pointer events meant for the target, as Playwright prints it. */
  interceptedBy?: string;
  /** The states the call waited for its element to reach, in Playwright's words (`visible`, `enabled`, `stable`). */
  waitedFor: string[];
}

const RESOLVED_TO = /^locator resolved to (?:visible |hidden )?(<.*)$/;
/** An action retried: `retrying click action`, and the names of several words (`select option`, `move and up`). */
const RETRYING = /^retrying [a-z][a-z ]* action\b/i;
const UNEXPECTED_VALUE = /^unexpected value (.+)$/;
const INTERCEPTS = /^(.*?) intercepts pointer events$/;
const WAITING_FOR_STATES = /^waiting for element to be (.+)$/;
const MAX_ELEMENT_CHARS = 300;

/**
 * The lines of a call log that mark a try that did not succeed, by their index in `raw`: each `retrying … action` line,
 * or, when an assertion's log holds more of them, each `unexpected value` line after which it checked again (the last
 * one left out for a call that failed: it gave up there). How many there are is the facts' `retries`.
 */
export function retryLineIndexes(raw: readonly string[], failed: boolean): number[] {
  const retrying: number[] = [];
  const checks: number[] = [];
  raw.forEach((line, index) => {
    const text = callLogLineText(line);
    if (!text) return;
    if (RETRYING.test(text)) retrying.push(index);
    if (UNEXPECTED_VALUE.test(text)) checks.push(index);
  });
  const checkedAgain = failed ? checks.slice(0, -1) : checks;
  return checkedAgain.length > retrying.length ? checkedAgain : retrying;
}

/** Text the log prints of the page, its secrets hidden and its length bounded. */
function pageText(text: string): string {
  return hideSecretsInText(text).slice(0, MAX_ELEMENT_CHARS);
}

/**
 * The facts of a call log's lines (`CallLogFacts`), for a call that failed or passed; a log with none of them gives no
 * state and no retry.
 */
export function callLogFacts(raw: readonly string[], failed: boolean): CallLogFacts {
  const lines = raw.map(callLogLineText).filter(Boolean);
  const facts: CallLogFacts = { failed, retries: 0, waitedFor: [] };
  if (failed) {
    const read = readCallLogLines(lines);
    facts.state = read.state;
    if (read.stateLine) facts.stateLine = pageText(read.stateLine);
    if (read.state === 'resolved-count' && read.count !== null) facts.matched = read.count;
  }
  const waited = new Set<string>();
  for (const line of lines) {
    const resolved = RESOLVED_TO.exec(line);
    if (resolved) facts.resolvedTo = pageText(resolved[1]!);
    const value = UNEXPECTED_VALUE.exec(line);
    if (value && failed) facts.received = pageText(value[1]!);
    const intercepts = INTERCEPTS.exec(line);
    if (intercepts) facts.interceptedBy = pageText(intercepts[1]!);
    const states = WAITING_FOR_STATES.exec(line);
    if (states) for (const state of states[1]!.split(/,\s*|\s+and\s+/)) if (state.trim()) waited.add(state.trim());
  }
  facts.retries = retryLineIndexes(raw, failed).length;
  facts.waitedFor = [...waited];
  return facts;
}
