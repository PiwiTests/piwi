import { describe, expect, test } from 'vitest';
import { NOT_RUNNING_CODE, notRunning, refusalCode, refusalOf } from '../src/refusal';

describe('a refusal of the dashboard', () => {
  test('is read from its JSON body: its message and its code', () => {
    const body = JSON.stringify({
      statusCode: 409,
      message: 'This instance is read-only: changes and uploads are refused until it is writable again.',
      data: { errorCode: 'READ_ONLY' },
    });
    expect(refusalOf(body)).toEqual({
      message: 'This instance is read-only: changes and uploads are refused until it is writable again.',
      code: 'READ_ONLY',
    });
    expect(refusalCode(body)).toBe('READ_ONLY');
  });

  test('says nothing of a body that is not the dashboard’s', () => {
    for (const text of [
      '',
      'Bad gateway',
      '<html></html>',
      'null',
      '{"data":null}',
      '{"message":"","data":{"errorCode":""}}',
    ]) {
      expect(refusalOf(text)).toEqual({ message: null, code: null });
    }
    expect(refusalOf('{"message":"Not found"}')).toEqual({ message: 'Not found', code: null });
  });
});

describe('a page in front of a dashboard that is not running', () => {
  test('is told by its 503 and its code alone', () => {
    const body = JSON.stringify({
      statusCode: 503,
      message: 'This instance is not running: it is starting, or whoever runs it stopped it.',
      data: { errorCode: NOT_RUNNING_CODE },
    });
    expect(notRunning(503, refusalCode(body))).toBe(true);
    expect(notRunning(503, null)).toBe(false);
    expect(notRunning(502, NOT_RUNNING_CODE)).toBe(false);
    expect(notRunning(409, 'READ_ONLY')).toBe(false);
  });
});
