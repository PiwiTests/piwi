import { describe, expect, test } from 'vitest';
import { refusalCode, refusalOf } from '../src/refusal';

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
