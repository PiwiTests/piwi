<script setup lang="ts">
import type { MarkerInfo } from '~~/types/api';

/**
 * Details of the timeline marker line hovered on a trend chart: one marker in
 * full, or each marker of a line that holds several, in chart order.
 * `ChartFrame` renders it, positioned by `useChartMarkerTooltip`.
 */
const props = defineProps<{
  markers: MarkerInfo[] | null;
  pos: { x: number; y: number };
  /** The chart opens the markers on click: say so at the bottom. */
  clickable?: boolean;
}>();

/** The most markers a line's tooltip lists; the others are counted. */
const LISTED = 6;

const single = computed(() => (props.markers?.length === 1 ? props.markers[0]! : null));

/** The tooltip's top: raised so all of it stays on screen, however many markers it lists. */
const tooltip = ref<HTMLElement | null>(null);
const { height } = useElementSize(tooltip, undefined, { box: 'border-box' });
const top = computed(() =>
  typeof window === 'undefined'
    ? props.pos.y
    : Math.max(8, Math.min(props.pos.y, window.innerHeight - height.value - 8)),
);
const listed = computed(() => props.markers?.slice(0, LISTED) ?? []);
const more = computed(() => Math.max(0, (props.markers?.length ?? 0) - LISTED));
</script>

<template>
  <div
    v-if="markers?.length"
    ref="tooltip"
    role="tooltip"
    data-testid="chart-marker-tooltip"
    class="fixed z-50 pointer-events-none w-max max-w-[280px] bg-default rounded-lg shadow-lg ring ring-default"
    :style="{ left: `${pos.x}px`, top: `${top}px` }"
  >
    <div v-if="single" class="p-3 space-y-1.5 text-sm">
      <MarkerBadge :marker="single" category-only size="sm" />
      <div class="font-semibold text-highlighted leading-snug break-words">{{ single.label }}</div>
      <div class="text-xs text-muted">
        {{ prettyDateFormat(single.occurredAt) }} · <ClientDate :date="single.occurredAt" relative />
      </div>
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <EnvironmentBadge v-if="single.environment" :name="single.environmentName ?? single.environment" />
        <span v-else>All environments</span>
        <span v-if="single.commit" class="font-mono">· {{ single.commit.slice(0, 7) }}</span>
        <span v-if="single.runId">· Run #{{ single.runId }}</span>
      </div>
      <p v-if="single.description" class="text-xs text-default whitespace-pre-line break-words line-clamp-5">
        {{ single.description }}
      </p>
      <div v-if="clickable" class="text-xs text-dimmed pt-1.5 border-t border-default">
        Click to open it in the markers panel
      </div>
    </div>
    <div v-else class="p-3 space-y-2 text-sm">
      <div class="text-xs text-muted">{{ markers.length }} markers close together</div>
      <ul class="space-y-2">
        <li v-for="marker in listed" :key="marker.id" class="space-y-0.5" data-testid="chart-marker-tooltip-item">
          <MarkerBadge :marker="marker" category-only size="sm" />
          <div class="font-semibold text-highlighted leading-snug break-words line-clamp-2">{{ marker.label }}</div>
          <div class="text-xs text-muted">
            {{ prettyDateFormat(marker.occurredAt) }}
            <template v-if="marker.environment"> · {{ marker.environmentName ?? marker.environment }}</template>
          </div>
        </li>
      </ul>
      <div v-if="more" class="text-xs text-muted">and {{ more }} more</div>
      <div v-if="clickable" class="text-xs text-dimmed pt-1.5 border-t border-default">
        Click to open them in the markers panel
      </div>
    </div>
  </div>
</template>
