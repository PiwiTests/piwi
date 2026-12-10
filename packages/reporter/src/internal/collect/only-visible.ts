import type { TestCase, TestResult } from '@playwright/test/reporter';
import { ATTACHMENT_NAMES, findPiwiAttachment } from '../capture/attachments.js';

/**
 * Whether a project's `use` makes its contexts find only visible elements (`locateOnlyVisible`, Playwright 1.66+), set
 * as its own option or, as Playwright's fixture falls back to, in `contextOptions`.
 */
export function projectFindsOnlyVisible(use: unknown): boolean {
  const options = use as { locateOnlyVisible?: unknown; contextOptions?: { locateOnlyVisible?: unknown } } | undefined;
  return (options?.locateOnlyVisible ?? options?.contextOptions?.locateOnlyVisible) === true;
}

/**
 * Whether the context of a test's page found only visible elements: as the capture fixtures read it, which write
 * `piwi-context-options` when it differs from the project's `use`, else as the project's `use` says.
 */
export function findsOnlyVisible(test: TestCase, attachments: TestResult['attachments'] | undefined): boolean {
  const body = findPiwiAttachment(attachments, ATTACHMENT_NAMES.contextOptions)?.body;
  if (body) {
    try {
      return (JSON.parse(body.toString()) as { locateOnlyVisible?: unknown }).locateOnlyVisible === true;
    } catch {
      /* the project's `use` says */
    }
  }
  return projectFindsOnlyVisible(test.parent?.project()?.use);
}
