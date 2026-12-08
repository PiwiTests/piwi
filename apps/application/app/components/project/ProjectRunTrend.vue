<script setup lang="ts">
/**
 * The project's Run trend: one stacked bar per run of the page's filters, with
 * the timeline markers drawn on it and the Markers button that opens them. The
 * project page renders it twice, one copy hidden in CSS at each width: in the
 * project header from `xl` up (`embedded`, the legend under the plot), and at
 * the top of the Runs tab below it.
 */
import type { MarkerInfo, TestRunForChart } from '~~/types/api';
import { RUN_STATUS_SERIES, legendOf } from '~/utils/chart';

withDefaults(
  defineProps<{
    runs: TestRunForChart[];
    markers: MarkerInfo[];
    /** Every marker of the project, which the Markers button counts. */
    markerCount: number;
    /** Hide the Markers button (the project declined the `markers` capability). */
    hideMarkers?: boolean;
    embedded?: boolean;
    /** The chart's height in px. */
    height?: number;
  }>(),
  { hideMarkers: false, embedded: false, height: 96 },
);

const emit = defineEmits<{ 'marker-click': [ids: number[]]; 'open-markers': [] }>();
</script>

<template>
  <ChartCard
    title="Run trend"
    help="project.runs-trend"
    :legend="legendOf(RUN_STATUS_SERIES)"
    :embedded="embedded"
    data-shot="run-trend"
    data-tour="project-run-trend"
  >
    <template #actions>
      <UButton
        v-if="!hideMarkers"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-milestone"
        :label="`Markers (${markerCount})`"
        data-tour="project-markers"
        @click="emit('open-markers')"
      />
    </template>
    <TestRunsChart :test-runs="runs" :markers="markers" :height="height" @marker-click="emit('marker-click', $event)" />
  </ChartCard>
</template>
