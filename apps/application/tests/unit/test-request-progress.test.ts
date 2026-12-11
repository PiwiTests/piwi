import { describe, expect, test } from 'vitest';
import type { RunRequestView } from '#shared/handlers/run-requests';
import { NOBODY_ANSWERED, testRequestProgress } from '#shared/test-request-progress';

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
    expect(testRequestProgress(at('ended', { outcome: 'error', detail: NOBODY_ANSWERED }))).toMatchObject({
      step: 'not-answered',
      sentence: 'Not answered in time: nobody answered it in the app within 10 minutes.',
      final: true,
    });
  });

  test('an app that stopped answering, or a request ended otherwise, is not read as not answered in time', () => {
    const silent = testRequestProgress(
      at('ended', { outcome: 'error', detail: 'The app that held this request stopped answering' }),
    );
    expect(silent).toMatchObject({ step: 'failed', tone: 'error', final: true });
    expect(silent.sentence).toBe('It ended unanswered. The app that held this request stopped answering.');
  });

  test('a refusal says the app refused it, with its words', () => {
    const detail = 'The app started again and no longer holds this request';
    expect(testRequestProgress(at('refused', { detail }))).toMatchObject({
      step: 'refused',
      tone: 'error',
      sentence: `The app refused it. ${detail}.`,
      final: true,
    });
  });

  test('the words a waiting or expired test request keeps say the app needs an update', () => {
    const detail = 'This app cannot answer a test request: update Piwi Desktop or Piwi Runner.';
    expect(testRequestProgress(at('waiting', { detail }))).toMatchObject({ step: 'needs-update', final: false });
    expect(testRequestProgress(at('expired', { detail }))).toMatchObject({ step: 'needs-update', final: true });
  });

  test('every sentence ends with one period, and none says to ask for the run again', () => {
    const seen: Seen[] = [
      at('waiting'),
      at('claimed'),
      at('declined'),
      at('expired'),
      at('refused'),
      at('ended', { outcome: 'passed' }),
      at('ended', { outcome: 'stopped' }),
      at('ended', { outcome: 'error' }),
      at('ended', { outcome: 'error', detail: 'Gone.' }),
      at('waiting', { detail: 'Update.' }),
      at('expired', { detail: 'Update.' }),
    ];
    for (const request of seen) {
      const { sentence } = testRequestProgress(request);
      expect(sentence).toMatch(/[^.][.?]$/);
      expect(sentence).not.toContain('ask for the run again');
    }
  });
});
