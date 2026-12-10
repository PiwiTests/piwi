import type { TestCase, TestResult } from '@playwright/test/reporter';
import { describe, expect, it } from 'vitest';
import { ATTACHMENT_NAMES } from '../src/internal/capture/attachments.js';
import { findsOnlyVisible, projectFindsOnlyVisible } from '../src/internal/collect/only-visible.js';

function testIn(use: unknown): TestCase {
  return { parent: { project: () => ({ use }) } } as unknown as TestCase;
}

function contextOptions(body: string): TestResult['attachments'] {
  return [{ name: ATTACHMENT_NAMES.contextOptions, contentType: 'application/json', body: Buffer.from(body) }];
}

describe('projectFindsOnlyVisible', () => {
  it('reads the option, then contextOptions as Playwright falls back to it', () => {
    expect(projectFindsOnlyVisible({ locateOnlyVisible: true })).toBe(true);
    expect(projectFindsOnlyVisible({ contextOptions: { locateOnlyVisible: true } })).toBe(true);
    expect(projectFindsOnlyVisible({ locateOnlyVisible: false, contextOptions: { locateOnlyVisible: true } })).toBe(
      false,
    );
    expect(projectFindsOnlyVisible({ contextOptions: {} })).toBe(false);
    expect(projectFindsOnlyVisible(undefined)).toBe(false);
  });
});

describe('findsOnlyVisible', () => {
  it("takes the context's options the fixtures attached over the project's", () => {
    expect(findsOnlyVisible(testIn({}), contextOptions('{"locateOnlyVisible":true}'))).toBe(true);
    expect(findsOnlyVisible(testIn({ locateOnlyVisible: true }), contextOptions('{"locateOnlyVisible":false}'))).toBe(
      false,
    );
  });

  it("falls back to the project's use without them, or when they do not parse", () => {
    expect(findsOnlyVisible(testIn({ contextOptions: { locateOnlyVisible: true } }), undefined)).toBe(true);
    expect(findsOnlyVisible(testIn({ locateOnlyVisible: true }), contextOptions('{'))).toBe(true);
    expect(findsOnlyVisible(testIn({}), [])).toBe(false);
  });
});
