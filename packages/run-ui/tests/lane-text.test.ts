import { describe, expect, test } from 'vitest';
import { laneTextLines, laneTextMatches, laneTextTarget, laneTextTargets, markedParts } from '../app/utils/lane-text';

/**
 * The page's text as every lane view reads it: searched with case and accents ignored, the lines naming the element the
 * shown call targets marked.
 */

/** The page's text as a trace's ARIA snapshot writes it, masked by the worker. */
const TEXT = [
  '- banner [ref=e1]:',
  '  - heading "Checkout" [level=1] [ref=e2]',
  '- main [ref=e3]:',
  '  - textbox "Email" [ref=e4]: jo@example.test',
  '  - textbox "Card number" [ref=e5]: <hidden>',
  '  - paragraph [ref=e6]: Checking your card…',
  '  - button "Pay €84.90" [disabled] [ref=e7]',
  '  - button "Pay later" [ref=e8]',
  '  - text: "Total: €84.90"',
].join('\n');

describe('the page’s text', () => {
  test('names the element a call’s locator targets, read by core’s locator parser', () => {
    expect(laneTextTarget("Click getByRole('button', { name: 'Pay €84' })")).toEqual({
      kind: 'role',
      role: 'button',
      name: 'Pay €84',
      exact: false,
    });
    expect(laneTextTarget("Fill getByRole('main').getByLabel('Card number')")).toEqual({
      kind: 'name',
      name: 'Card number',
      exact: false,
    });
    expect(laneTextTarget("Expect toBeVisible getByText('Checking', { exact: true })")).toEqual({
      kind: 'text',
      text: 'Checking',
      exact: true,
    });
    for (const unnamed of [
      "Click locator('#pay')",
      "Click getByTestId('pay')",
      "Click getByRole('button')",
      "Click getByRole('button', { name: /pay/i })",
      'Navigate to "/checkout"',
      null,
    ]) {
      expect(laneTextTarget(unnamed)).toBeNull();
    }
  });

  test('marks the lines that name the target', () => {
    const lines = laneTextLines(TEXT);
    const marked = (title: string) => laneTextTargets(lines, laneTextTarget(title)).map((i) => lines[i]!.text.trim());
    expect(marked("Click getByRole('button', { name: 'pay €84' })")).toEqual([
      '- button "Pay €84.90" [disabled] [ref=e7]',
    ]);
    expect(marked("Click getByRole('button', { name: 'Pay' })")).toHaveLength(2);
    expect(marked("Click getByRole('button', { name: 'Pay', exact: true })")).toEqual([]);
    expect(marked("Fill getByLabel('Email')")).toEqual(['- textbox "Email" [ref=e4]: jo@example.test']);
    expect(marked("Expect toBeVisible getByText('checking your card')")).toEqual([
      '- paragraph [ref=e6]: Checking your card…',
    ]);
    expect(marked("Expect toHaveText getByText('Total: €84.90')")).toEqual(['- text: "Total: €84.90"']);
    expect(laneTextTargets(lines, null)).toEqual([]);
  });

  test('is searched with case and accents ignored, each match marked in the line’s own characters', () => {
    const lines = laneTextLines('- heading "Résumé" [level=2]\n- text: resume, RESUME');
    const found = laneTextMatches(lines, '  resume ');
    expect(found?.count).toBe(3);
    expect(markedParts(lines[0]!.text, found?.ranges[0])).toEqual([
      { text: '- heading "', marked: false },
      { text: 'Résumé', marked: true },
      { text: '" [level=2]', marked: false },
    ]);
    expect(markedParts(lines[1]!.text, found?.ranges[1]).filter((part) => part.marked)).toHaveLength(2);
    expect(laneTextMatches(lines, '   ')).toBeNull();
    expect(laneTextMatches(lines, 'checkout')?.count).toBe(0);
  });
});
