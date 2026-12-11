import { describe, expect, test } from 'vitest';
import type { RunRequestView } from '#shared/handlers/run-requests';
import { testRequestProgress } from '#shared/test-request-progress';

type Seen = Pick<RunRequestView, 'state' | 'outcome' | 'detail'>;
const at = (state: Seen['state'], more: Partial<Seen> = {}): Seen => ({ state, outcome: null, detail: null, ...more });

describe('where a test request stands on Connected apps', () => {
  test('sent, then shown in the app, both still moving', () => {
    expect(testRequestProgress(at('waiting'))).toMatchObject({ step: 'sent', tone: 'pending', final: false });
    expect(testRequestProgress(at('claimed'))).toMatchObject({ step: 'shown', tone: 'pending', final: false });
  });

  test('It works and Not now both read as the app answering', () => {
    expect(testRequestProgress(at('ended', { outcome: 'passed' }))).toMatchObject({
      step: 'answered',
      tone: 'success',
      final: true,
    });
    expect(testRequestProgress(at('declined'))).toMatchObject({ step: 'declined', tone: 'success', final: true });
  });

  test('not answered in time: unclaimed within 2 minutes, or shown and left unanswered', () => {
    expect(testRequestProgress(at('expired'))).toMatchObject({ step: 'not-answered', tone: 'error', final: true });
    const left = testRequestProgress(
      at('ended', { outcome: 'error', detail: 'Nobody answered this request in the app' }),
    );
    expect(left).toMatchObject({ step: 'not-answered', final: true });
    expect(left.sentence).toContain('Nobody answered this request in the app');
  });

  test('the words a waiting or expired test request keeps say the app needs an update', () => {
    const detail = 'This app cannot answer a test request: update Piwi Desktop or Piwi Runner.';
    expect(testRequestProgress(at('waiting', { detail }))).toMatchObject({ step: 'needs-update', final: false });
    expect(testRequestProgress(at('expired', { detail }))).toMatchObject({ step: 'needs-update', final: true });
  });
});
