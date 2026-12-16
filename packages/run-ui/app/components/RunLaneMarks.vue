<script setup lang="ts">
/**
 * Over the image of a lane's page, in every lane view: the team instance's lane panel and the desktop app's lane view
 * (`DesktopRunLiveImage`'s slot). It outlines the waiting call's element and draws a dot where an input action acts
 * (`laneMarks`), scaled with the image as `object-contain` fits it, and takes no pointer.
 */
import type { LaneMarks } from '../utils/lane-marks';

defineProps<{ marks: LaneMarks }>();
</script>

<template>
  <svg
    class="pointer-events-none absolute inset-0 size-full"
    :viewBox="`0 0 ${marks.viewport.width} ${marks.viewport.height}`"
    preserveAspectRatio="xMidYMid meet"
    aria-hidden="true"
    data-testid="live-overlay"
  >
    <rect
      v-if="marks.box"
      :x="marks.box.x - 3"
      :y="marks.box.y - 3"
      :width="marks.box.width + 6"
      :height="marks.box.height + 6"
      rx="4"
      fill="none"
      stroke="var(--ui-warning)"
      stroke-width="3"
      stroke-dasharray="8 5"
      vector-effect="non-scaling-stroke"
      data-testid="live-target-box"
    />
    <circle
      v-if="marks.point"
      :cx="marks.point.x"
      :cy="marks.point.y"
      :r="marks.radius"
      fill="color-mix(in srgb, var(--ui-error) 35%, transparent)"
      stroke="var(--ui-error)"
      stroke-width="2"
      vector-effect="non-scaling-stroke"
      data-testid="live-point"
    />
  </svg>
</template>
