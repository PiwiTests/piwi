/**
 * Where a test request stands, as **Connected apps** shows it beside the app it was sent to: sent, shown in the app,
 * answered, not answered in time, refused by the app, ended by the instance, or the app needs an update. The only words
 * a test request keeps while it waits are those of an app that cannot answer one, so a `detail` on a waiting or expired
 * test request reads as that. Every sentence ends with a period.
 *
 * Pure + dependency-free: the app and the tests share it.
 */

import { FINAL_RUN_REQUEST_STATES } from '@piwitests/core/run-request';
import type { RunRequestView } from '#shared/handlers/run-requests';

export type TestRequestStep =
  | 'sent'
  | 'shown'
  | 'answered'
  | 'declined'
  | 'not-answered'
  | 'refused'
  | 'failed'
  | 'needs-update'
  | 'stopped';

export interface TestRequestProgress {
  step: TestRequestStep;
  /** `pending` while it moves, `success` once the app answered, `error` when it cannot be answered. */
  tone: 'pending' | 'success' | 'error';
  sentence: string;
  /** It moves no more: the page stops reading it. */
  final: boolean;
}

/** The words a request keeps when it was shown in the app and nobody answered it there in time. */
export const NOBODY_ANSWERED = 'Nobody answered this request in the app';

const ANSWERED_WORDS = 'it takes requests from this instance, and its answers come back.';

/** `detail` as the end of a sentence: trimmed, ending with one period. */
function sentenceOf(detail: string): string {
  const text = detail.trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Where a test request stands, from the request as `GET /api/run-requests/:id` answers it. */
export function testRequestProgress(
  request: Pick<RunRequestView, 'state' | 'outcome' | 'detail'>,
): TestRequestProgress {
  const final = FINAL_RUN_REQUEST_STATES.has(request.state);
  const error = (step: TestRequestStep, sentence: string): TestRequestProgress => ({
    step,
    tone: 'error',
    sentence,
    final,
  });
  if ((request.state === 'waiting' || request.state === 'expired') && request.detail) {
    const then = request.state === 'expired' ? ' Then send another.' : '';
    return error(
      'needs-update',
      `This version of the app cannot answer a test request: update it on that machine.${then}`,
    );
  }
  switch (request.state) {
    case 'waiting':
      return { step: 'sent', tone: 'pending', sentence: 'Sent: waiting for the app to show it.', final };
    case 'claimed':
      return { step: 'shown', tone: 'pending', sentence: 'Shown in the app: answer it there.', final };
    case 'declined':
      return { step: 'declined', tone: 'success', sentence: `Answered Not now in the app: ${ANSWERED_WORDS}`, final };
    case 'expired':
      return error(
        'not-answered',
        'Not answered in time: the app did not show it within 2 minutes. Is it running, and connected to this instance?',
      );
    case 'refused':
      return error(
        'refused',
        request.detail ? `The app refused it. ${sentenceOf(request.detail)}` : 'The app refused it.',
      );
    case 'ended':
      if (request.outcome === 'passed') {
        return {
          step: 'answered',
          tone: 'success',
          sentence: `Answered It works in the app: ${ANSWERED_WORDS}`,
          final,
        };
      }
      if (request.outcome === 'stopped') return error('stopped', 'Stopped.');
      if (request.detail === NOBODY_ANSWERED) {
        return error('not-answered', 'Not answered in time: nobody answered it in the app within 10 minutes.');
      }
      return error(
        'failed',
        request.detail ? `It ended unanswered. ${sentenceOf(request.detail)}` : 'It ended unanswered.',
      );
    default:
      return error(
        'failed',
        request.detail ? `It ended unanswered. ${sentenceOf(request.detail)}` : 'It ended unanswered.',
      );
  }
}
