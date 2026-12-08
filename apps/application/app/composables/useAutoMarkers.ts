import type { ComputedRef, InjectionKey } from 'vue';

/** The cookie that keeps whether the trend charts hide the automatic markers. */
export const HIDE_AUTO_MARKERS_COOKIE = 'piwi-hide-auto-markers';

/**
 * Whether the trend charts hide the automatic markers (`source` `auto`): one choice for every chart, kept in a cookie
 * for a year, read on the server and the client so the first render matches it. The Markers panel lists them all.
 */
export function useHideAutoMarkers() {
  const cookie = useCookie<boolean>(HIDE_AUTO_MARKERS_COOKIE, {
    default: () => false,
    maxAge: 31_536_000,
    sameSite: 'lax',
  });
  const hidden = useState('hide-auto-markers', () => cookie.value === true);
  return computed({
    get: () => hidden.value,
    set: (value: boolean) => {
      hidden.value = value;
      cookie.value = value;
    },
  });
}

const AUTO_MARKER_COUNTS: InjectionKey<Map<symbol, number>> = Symbol('auto-marker-counts');

/**
 * The automatic markers the charts inside a chart card can draw, which each `ChartMarkerLines` reports
 * (`reportAutoMarkers`): the card shows the switch that hides them when there are any.
 */
export function provideAutoMarkerCounts(): ComputedRef<number> {
  const counts = reactive(new Map<symbol, number>());
  provide(AUTO_MARKER_COUNTS, counts);
  return computed(() => [...counts.values()].reduce((sum, count) => sum + count, 0));
}

/** Tell the chart card around a chart how many automatic markers the chart can draw, hidden or not. */
export function reportAutoMarkers(count: () => number): void {
  const counts = inject(AUTO_MARKER_COUNTS, null);
  if (!counts) return;
  const id = Symbol('chart');
  watchEffect(() => counts.set(id, count()));
  onBeforeUnmount(() => counts.delete(id));
}
