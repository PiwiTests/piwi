import type { TestCase, TestResult } from '@playwright/test/reporter';
import { contextOptionsFindOnlyVisible, projectFindsOnlyVisible } from '@piwitests/core/step-analysis';
import { ATTACHMENT_NAMES, findPiwiAttachment } from '../capture/attachments.js';

export { projectFindsOnlyVisible };

/**
 * Whether the context of a test's page found only visible elements: as the capture fixtures read it, which write
 * `piwi-context-options` whenever it does or it differs from the project's `use`, else as the project's `use` says.
 */
export function findsOnlyVisible(test: TestCase, attachments: TestResult['attachments'] | undefined): boolean {
  const body = findPiwiAttachment(attachments, ATTACHMENT_NAMES.contextOptions)?.body;
  const attached = body ? contextOptionsFindOnlyVisible(body.toString()) : null;
  return attached ?? projectFindsOnlyVisible(test.parent?.project()?.use);
}
