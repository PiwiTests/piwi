import { computed, effectScope, nextTick, ref, shallowRef } from 'vue';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useTimelineViewport } from '~/composables/useTimelineViewport';
import { TIMELINE_LAYOUT } from '~/utils/timeline';

const WIDTH = 1000;
const ROOM = WIDTH - TIMELINE_LAYOUT.labelWidth - TIMELINE_LAYOUT.sidePadding;

describe('the timeline viewport', () => {
  let scope = effectScope();
  beforeEach(() => {
    scope = effectScope();
    // The composable measures its container once mounted, which no component does here.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    scope.stop();
    vi.restoreAllMocks();
  });

  function viewport() {
    const live = ref(true);
    const span = ref(20_000);
    const view = scope.run(() =>
      useTimelineViewport({
        containerRef: shallowRef({ clientWidth: WIDTH } as HTMLElement),
        maxTime: computed(() => span.value),
        rowCount: computed(() => 2),
        hasData: computed(() => true),
        live: () => live.value,
      }),
    )!;
    view.resetView();
    const settle = async () => {
      await nextTick();
      await nextTick();
    };
    /** The run ends, then its data comes with its global setup ahead of the tests. */
    const end = async () => {
      live.value = false;
      await settle();
      span.value = 110_000;
      await settle();
    };
    return { ...view, end };
  }

  test('frames the whole run again when it ends and brings its global setup', async () => {
    const { pxPerMs, end } = viewport();
    expect(pxPerMs.value * 20_000).toBeCloseTo(ROOM);
    await end();
    expect(pxPerMs.value * 110_000).toBeCloseTo(ROOM);
  });

  test('keeps the view of a reader who zoomed in', async () => {
    const { pxPerMs, zoomToRange, end } = viewport();
    zoomToRange(1000, 3000);
    const zoomed = pxPerMs.value;
    await end();
    expect(pxPerMs.value).toBe(zoomed);
  });
});
