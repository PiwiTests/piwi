import { describe, expect, test } from 'vitest';
import { executionTestWhat, specFileWhat } from '../../app/utils/run-whats';

describe('the Whats of an execution', () => {
  test('its spec file goes to an app as the run and the file, and never to CI', () => {
    expect(specFileWhat(41, 'tests/checkout/pay.spec.ts')).toEqual({
      key: 'file',
      label: 'Its spec file, pay.spec.ts',
      app: { source: { runId: 41, filePath: 'tests/checkout/pay.spec.ts' } },
      ci: null,
    });
  });

  test('its test goes to an app and to CI by the execution', () => {
    const what = executionTestWhat(7, 'pays');
    expect(what.app).toEqual({ source: { executionId: 7 } });
    expect(what.ci).toEqual({ source: { executionId: 7, scope: 'test' } });
  });
});
