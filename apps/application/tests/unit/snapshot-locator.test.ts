import { describe, expect, it } from 'vitest';
import { actionLocatorOf, matchLabel, readLocateAnswer } from '../../app/utils/snapshot-locator';

describe('the snapshot frame’s locator answers', () => {
  it('reads what the frame found, and drops what is no answer of its', () => {
    const found = readLocateAnswer({
      type: 'piwiLocateResult',
      id: 3,
      ok: true,
      count: 2,
      index: 1,
      matches: [{ tag: 'button', role: 'button', name: 'Pay', text: 'Pay', visible: true }, { tag: 'input' }, null],
      aria: '- button "Pay"',
    });
    expect(found).toEqual({
      id: 3,
      answer: {
        ok: true,
        count: 2,
        index: 1,
        matches: [
          { tag: 'button', role: 'button', name: 'Pay', text: 'Pay', visible: true },
          { tag: 'input', role: null, name: '', text: '', visible: true },
        ],
        aria: '- button "Pay"',
      },
    });
    expect(readLocateAnswer({ type: 'piwiLocateResult', id: 4, ok: false, error: 'Not a locator' })).toEqual({
      id: 4,
      answer: { ok: false, error: 'Not a locator' },
    });
    expect(readLocateAnswer({ type: 'piwiContentHeight', height: 10 })).toBeNull();
    expect(readLocateAnswer({ type: 'piwiLocateResult', ok: true })).toBeNull();
    expect(readLocateAnswer(null)).toBeNull();
  });

  it('takes an action’s locator from the runner’s, else from the library call’s selector', () => {
    expect(actionLocatorOf({ locator: " getByRole('button', { name: 'Pay' }) " })).toBe(
      "getByRole('button', { name: 'Pay' })",
    );
    expect(actionLocatorOf({ selector: 'internal:role=button[name="Pay"i]' })).toBe(
      "getByRole('button', { name: 'Pay' })",
    );
    expect(actionLocatorOf({ url: 'https://shop.test' })).toBeNull();
    expect(actionLocatorOf(undefined)).toBeNull();
  });

  it('names a match by its role and name, else by its tag and text', () => {
    const match = { tag: 'button', role: 'button', name: 'Pay', text: 'Pay now', visible: true };
    expect(matchLabel(match)).toBe('button "Pay"');
    expect(matchLabel({ ...match, name: '' })).toBe('button');
    expect(matchLabel({ ...match, role: null })).toBe('<button> Pay now');
    expect(matchLabel({ ...match, role: null, text: '' })).toBe('<button>');
  });
});
