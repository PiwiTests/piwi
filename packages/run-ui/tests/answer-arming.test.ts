import { computed, nextTick, readonly, ref, watch } from 'vue';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const listeners = new Map<string, () => void>();
const page = { visible: true, focused: true };
vi.stubGlobal('ref', ref);
vi.stubGlobal('computed', computed);
vi.stubGlobal('watch', watch);
vi.stubGlobal('readonly', readonly);
vi.stubGlobal('onMounted', (run: () => void) => run());
vi.stubGlobal('onBeforeUnmount', () => {});
vi.stubGlobal('document', {
  get visibilityState() {
    return page.visible ? 'visible' : 'hidden';
  },
  hasFocus: () => page.focused,
  addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
  removeEventListener: () => {},
});
vi.stubGlobal('window', {
  addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
  removeEventListener: () => {},
});

const { useAnswerArming } = await import('../app/composables/useAnswerArming');

async function settle(ms: number) {
  await nextTick();
  vi.advanceTimersByTime(ms);
  await nextTick();
}

describe('useAnswerArming', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    page.visible = true;
    page.focused = true;
    listeners.clear();
  });
  afterEach(() => vi.useRealTimers());

  test('arms a prompt once it has been shown for a second in the focused window', async () => {
    const { armed } = useAnswerArming(ref<string | null>('a'));
    await settle(999);
    expect(armed.value).toBe(false);
    await settle(1);
    expect(armed.value).toBe(true);
  });

  test('a prompt that takes the place of another waits again', async () => {
    const asked = ref<string | null>('a');
    const { armed } = useAnswerArming(asked);
    await settle(1000);
    expect(armed.value).toBe(true);
    asked.value = 'b';
    await settle(500);
    expect(armed.value).toBe(false);
    await settle(500);
    expect(armed.value).toBe(true);
  });

  test('waits while the window is not in front, and again once it comes to the front', async () => {
    page.focused = false;
    const { armed } = useAnswerArming(ref<string | null>('a'));
    await settle(5000);
    expect(armed.value).toBe(false);
    page.focused = true;
    listeners.get('focus')!();
    await settle(999);
    expect(armed.value).toBe(false);
    await settle(1);
    expect(armed.value).toBe(true);
  });

  test('nothing asked is never armed', async () => {
    const { armed } = useAnswerArming(ref<string | null>(null));
    await settle(5000);
    expect(armed.value).toBe(false);
  });
});
