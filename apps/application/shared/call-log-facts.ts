/**
 * What an action's call log says beyond its lines (`log` events of a trace, or the `Call log:` of an error): the
 * element's last state, the element the locator last resolved to, how many times the call tried again, which element
 * took the pointer events meant for its target, and the states it waited for. A pure function of the lines.
 */
import { readCallLogLines, type CallLogState } from '#shared/error-parse';
import { hideSecretsInText } from '@piwitests/core/mask';

export interface CallLogFacts {
  /** The element's last state the log reported (`not-enabled`, `intercepts-pointer`, `not-found`). */
  state: CallLogState;
  /** The line that reported it. */
  stateLine?: string;
  /** The element the locator last resolved to, as Playwright prints it (`<button disabled>Pay now</button>`). */
  resolvedTo?: string;
  /**
   * How many times the call tried again: an action's `retrying … action` lines, or an assertion's checks of the
   * element after its first (`unexpected value` lines).
   */
  retries: number;
  /** The element that received the pointer events meant for the target, as Playwright prints it. */
  interceptedBy?: string;
  /** The states the call waited for its element to reach, in Playwright's words (`visible`, `enabled`, `stable`). */
  waitedFor: string[];
}

const RESOLVED_TO = /^locator resolved to (?:visible |hidden )?(<.*)$/;
const RETRYING = /^retrying \w+ action\b/;
const UNEXPECTED_VALUE = /^unexpected value\b/;
const INTERCEPTS = /^(.*?) intercepts pointer events$/;
const WAITING_FOR_STATES = /^waiting for element to be (.+)$/;
const MAX_ELEMENT_CHARS = 300;

/** An element as the log prints it, its secrets hidden and its length bounded. */
function element(text: string): string {
  return hideSecretsInText(text).slice(0, MAX_ELEMENT_CHARS);
}

/** The facts of a call log's lines (`CallLogFacts`); a log with none of them gives the `unknown` state and no retry. */
export function callLogFacts(lines: readonly string[]): CallLogFacts {
  const read = readCallLogLines(lines);
  const facts: CallLogFacts = { state: read.state, retries: 0, waitedFor: [] };
  if (read.stateLine) facts.stateLine = element(read.stateLine);
  let retried = 0;
  let checks = 0;
  const waited = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    const resolved = RESOLVED_TO.exec(line);
    if (resolved) facts.resolvedTo = element(resolved[1]!);
    if (RETRYING.test(line)) retried++;
    if (UNEXPECTED_VALUE.test(line)) checks++;
    const intercepts = INTERCEPTS.exec(line);
    if (intercepts) facts.interceptedBy = element(intercepts[1]!);
    const states = WAITING_FOR_STATES.exec(line);
    if (states) for (const state of states[1]!.split(/,\s*|\s+and\s+/)) if (state.trim()) waited.add(state.trim());
  }
  facts.retries = Math.max(retried, checks - 1, 0);
  facts.waitedFor = [...waited];
  return facts;
}
