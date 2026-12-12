import type { Ref } from 'vue';

/** How long a prompt is shown, unchanged, in the visible and focused window before it can be answered. */
const ARM_AFTER_MS = 1000;

/**
 * Whether the prompt `asked` describes may be answered: only once it has been shown, unchanged, in the visible and
 * focused window for `ARM_AFTER_MS`, so a click or a key that brings the window to the front, or lands as another
 * prompt takes the place of the one shown, answers nothing. `asked` is null while nothing is asked; any change to it
 * starts the wait again. The window is counted in front from mount, so the arm never runs in the server render.
 */
export function useAnswerArming(asked: Ref<string | null>): { armed: Readonly<Ref<boolean>> } {
  const armed = ref(false);
  const inFront = ref(false);
  const readFront = () => (inFront.value = document.visibilityState === 'visible' && document.hasFocus());
  let armTimer: ReturnType<typeof setTimeout> | null = null;
  const shown = computed(() => (inFront.value ? asked.value : null));
  watch(
    shown,
    (value) => {
      armed.value = false;
      if (armTimer) clearTimeout(armTimer);
      armTimer = value ? setTimeout(() => (armed.value = true), ARM_AFTER_MS) : null;
    },
    { immediate: true },
  );
  onMounted(() => {
    readFront();
    window.addEventListener('focus', readFront);
    window.addEventListener('blur', readFront);
    document.addEventListener('visibilitychange', readFront);
  });
  onBeforeUnmount(() => {
    if (armTimer) clearTimeout(armTimer);
    window.removeEventListener('focus', readFront);
    window.removeEventListener('blur', readFront);
    document.removeEventListener('visibilitychange', readFront);
  });
  return { armed: readonly(armed) };
}
