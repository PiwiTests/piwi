/**
 * Where a test request stands, as **Connected apps** shows it beside the app it was sent to: sent, shown in the app,
 * answered, not answered in time, or the app needs an update. The only words a test request keeps while it waits are
 * those of an app that cannot answer one, so a `detail` on a waiting or expired test request reads as that.
 *
 * Pure + dependency-free: the app and the tests share it.
 */

import { FINAL_RUN_REQUEST_STATES } from '@piwitests/core/run-request';
import type { RunRequestView } from '#shared/handlers/run-requests';

export type TestRequestStep = 'sent' | 'shown' | 'answered' | 'declined' | 'not-answered' | 'needs-update' | 'stopped';

export interface TestRequestProgress {
  step: TestRequestStep;
  /** `pending` while it moves, `success` once the app answered, `error` when it cannot be answered. */
  tone: 'pending' | 'success' | 'error';
  sentence: string;
  /** It moves no more: the page stops reading it. */
  final: boolean;
}

/** Where a test request stands, from the request as `GET /api/run-requests/:id` answers it. */
export function testRequestProgress(
  request: Pick<RunRequestView, 'state' | 'outcome' | 'detail'>,
): TestRequestProgress {
  const final = FINAL_RUN_REQUEST_STATES.has(request.state);
  const needsUpdate = (request.state === 'waiting' || request.state === 'expired') && !!request.detail;
  if (needsUpdate) {
    return {
      step: 'needs-update',
      tone: 'error',
      sentence: 'This version of the app cannot answer a test request: update it on that machine, then send another.',
      final,
    };
  }
  switch (request.state) {
    case 'waiting':
      return { step: 'sent', tone: 'pending', sentence: 'Sent: waiting for the app to show it', final };
    case 'claimed':
      return { step: 'shown', tone: 'pending', sentence: 'Shown in the app: answer it there', final };
    case 'declined':
      return {
        step: 'declined',
        tone: 'success',
        sentence: 'Answered Not now in the app: it takes requests from this instance and its answers come back',
        final,
      };
    case 'expired':
      return {
        step: 'not-answered',
        tone: 'error',
        sentence: 'The app did not show it within 2 minutes: is it running, and connected to this instance?',
        final,
      };
    case 'ended':
      if (request.outcome === 'passed') {
        return {
          step: 'answered',
          tone: 'success',
          sentence: 'Answered It works in the app: it takes requests from this instance and its answers come back',
          final,
        };
      }
      if (request.outcome === 'stopped') return { step: 'stopped', tone: 'error', sentence: 'Stopped', final };
      return {
        step: 'not-answered',
        tone: 'error',
        sentence: request.detail ? `Not answered in time: ${request.detail}` : 'Not answered in time',
        final,
      };
    default:
      return {
        step: 'not-answered',
        tone: 'error',
        sentence: request.detail ? `The app did not answer it: ${request.detail}` : 'The app did not answer it',
        final,
      };
  }
}
