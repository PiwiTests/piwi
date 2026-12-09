import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  NOT_FOUND_CODE,
  NOT_RUNNING_CODE,
  QUOTA_FILES_CODE,
  QUOTA_RUNS_CODE,
  READ_ONLY_CODE,
} from '@piwitests/core/refusal';
import { apiError } from '../../server/utils/api-error';
import { readOnlyError } from '../../server/utils/operator-limits';
import { filesRefusedError, runsRefusedError } from '../../server/utils/storage-quota';

/**
 * The codes the tools read a refusal by (`@piwitests/core/refusal`) are the ones the dashboard sends, and the JetBrains
 * plugin's copy is core's.
 */

const codeOf = (error: unknown) => (error as { data?: { errorCode?: string } }).data?.errorCode;

describe('the codes a refusal is read by', () => {
  test('are the dashboard’s', () => {
    expect(codeOf(readOnlyError())).toBe(READ_ONLY_CODE);
    expect(codeOf(filesRefusedError())).toBe(QUOTA_FILES_CODE);
    expect(codeOf(runsRefusedError())).toBe(QUOTA_RUNS_CODE);
    expect(codeOf(apiError({ statusCode: 404, message: 'Bug report not found' }))).toBe(NOT_FOUND_CODE);
  });

  test('the JetBrains plugin keeps the read-only and not-running codes as core does', () => {
    const glue = readFileSync(
      join(__dirname, '../../../jetbrains/src/main/kotlin/dev/piwitests/jetbrains/Glue.kt'),
      'utf8',
    );
    expect(glue).toContain(`const val READ_ONLY_CODE = "${READ_ONLY_CODE}"`);
    expect(glue).toContain(`const val NOT_RUNNING_CODE = "${NOT_RUNNING_CODE}"`);
  });
});
