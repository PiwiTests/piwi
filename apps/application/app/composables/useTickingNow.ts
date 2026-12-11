/** The time every mounted relative date is measured against, shared by the whole page. */
const now = ref(Date.now());
let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/**
 * The current time, ticking every 30 seconds while a mounted component reads it: one timer for the page, so a list of
 * "3 minutes ago" texts keeps up while it stays open.
 */
export function useTickingNow(): Readonly<Ref<number>> {
  onMounted(() => {
    users += 1;
    now.value = Date.now();
    timer ??= setInterval(() => {
      now.value = Date.now();
    }, 30_000);
  });
  onBeforeUnmount(() => {
    users -= 1;
    if (users === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  });
  return readonly(now);
}
