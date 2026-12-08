<script setup lang="ts">
import type { MarkerInfo } from '~~/types/api';
import { getMarkerCategory } from '#shared/marker-categories';
import { groupMarkersByPosition } from '~/utils/chart-markers';

/**
 * Vertical timeline-marker lines for an SVG trend chart: a dashed line with a
 * flag handle per marker. Markers too close to tell apart share one line, whose
 * flag shows how many it holds. Rendered inside a `ChartFrame` slot, which
 * shows the hovered line's tooltip. `xOf` maps a marker's timestamp to a
 * plot-space x position; null hides the marker (outside the plotted range).
 * The automatic markers are left out while the viewer hides them
 * (`useHideAutoMarkers`), and counted for the chart card's switch either way.
 */
const props = defineProps<{
  markers: MarkerInfo[];
  xOf: (occurredAt: string | Date) => number | null;
  plotHeight: number;
  /**
   * Declared as a prop rather than an emit so the lines know whether a parent
   * listens: without a `@marker-click` listener the flags are not clickable.
   * Called with the ids of the line's markers.
   */
  onMarkerClick?: (ids: number[]) => void;
}>();

const hideAuto = useHideAutoMarkers();

const inRange = computed(() =>
  props.markers
    .map((marker) => ({ marker, x: props.xOf(marker.occurredAt) }))
    .filter((entry): entry is { marker: MarkerInfo; x: number } => entry.x != null),
);

reportAutoMarkers(() => inRange.value.filter((entry) => entry.marker.source === 'auto').length);

/** A line of several categories takes the generic event's color. */
function lineColor(markers: MarkerInfo[]): string {
  const categories = new Set(markers.map((m) => getMarkerCategory(m.category).id));
  return getMarkerCategory(categories.size === 1 ? markers[0]!.category : 'event').hex;
}

const lines = computed(() =>
  groupMarkersByPosition(
    hideAuto.value ? inRange.value.filter((entry) => entry.marker.source !== 'auto') : inRange.value,
  ).map((group) => ({
    ...group,
    key: group.markers.map((m) => m.id).join('-'),
    color: lineColor(group.markers),
    label:
      group.markers.length === 1
        ? `Marker: ${group.markers[0]!.label}`
        : `${group.markers.length} markers: ${group.markers.map((m) => m.label).join('; ')}`,
  })),
);

const { data: hovered, show, move, hide, clickable } = useChartMarkerTooltip();
watchEffect(() => (clickable.value = !!props.onMarkerClick));

const isHovered = (markers: MarkerInfo[]) => hovered.value?.[0]?.id === markers[0]!.id;

// Keyboard focus shows the tooltip beside the flag, as a hover would.
function showFromFocus(e: FocusEvent, markers: MarkerInfo[]) {
  const rect = (e.currentTarget as Element).getBoundingClientRect();
  show({ clientX: rect.right, clientY: rect.top + rect.height / 2 } as MouseEvent, markers);
}

function open(markers: MarkerInfo[]) {
  props.onMarkerClick?.(markers.map((m) => m.id));
}
</script>

<template>
  <g>
    <g
      v-for="line in lines"
      :key="line.key"
      :class="onMarkerClick ? 'cursor-pointer' : 'cursor-default'"
      :role="onMarkerClick ? 'button' : 'img'"
      :tabindex="onMarkerClick ? 0 : undefined"
      :aria-label="line.label"
      :data-marker-count="line.markers.length"
      data-testid="chart-marker"
      @click="open(line.markers)"
      @keydown.enter.prevent="open(line.markers)"
      @keydown.space.prevent="open(line.markers)"
      @mouseenter="show($event, line.markers)"
      @mousemove="move($event)"
      @mouseleave="hide()"
      @focus="showFromFocus($event, line.markers)"
      @blur="hide()"
    >
      <line
        :x1="line.x"
        :x2="line.x"
        :y1="0"
        :y2="plotHeight"
        :stroke="line.color"
        :stroke-width="isHovered(line.markers) ? 2 : 1.5"
        stroke-dasharray="4 3"
        :opacity="isHovered(line.markers) ? 1 : 0.75"
      />
      <!-- Wider invisible hit areas, so the whole line and a generous zone
           around the flag answer the pointer, not only the 4px dot. -->
      <line :x1="line.x" :x2="line.x" :y1="0" :y2="plotHeight" stroke="transparent" stroke-width="8" />
      <circle :cx="line.x" :cy="0" r="10" fill="transparent" />
      <template v-if="line.markers.length === 1">
        <circle
          :cx="line.x"
          :cy="0"
          :r="isHovered(line.markers) ? 6 : 4"
          :fill="line.color"
          stroke="#fff"
          stroke-width="1.5"
        />
      </template>
      <template v-else>
        <circle
          :cx="line.x"
          :cy="0"
          :r="isHovered(line.markers) ? 8 : 7"
          fill="#fff"
          :stroke="line.color"
          stroke-width="2"
        />
        <text
          :x="line.x"
          :y="0"
          text-anchor="middle"
          dominant-baseline="central"
          fill="#1f2937"
          class="text-[9px] font-semibold tabular-nums pointer-events-none"
        >
          {{ line.markers.length > 9 ? '9+' : line.markers.length }}
        </text>
      </template>
    </g>
  </g>
</template>
