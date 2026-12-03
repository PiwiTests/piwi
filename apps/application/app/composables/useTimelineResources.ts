/**
 * The Resources rows of an execution's time axis: what its worker and browsers used while it ran, and the pages open in
 * that worker. Off until the viewer turns them on, one preference for every axis that offers them (the evidence
 * Timeline, the trace view).
 */
import type { MaybeRefOrGetter } from 'vue';
import type { TimelineResources } from '#shared/timeline-resources';
import { resourceFacts, timelineResourceRows } from '~/utils/timeline-resource-rows';

export function useTimelineResources(resources: MaybeRefOrGetter<TimelineResources | null | undefined>) {
  const show = useLocalStorage('piwi-failure-timeline-resources', false, { initOnMounted: true });
  /** Every row the execution has; none hides the switch. */
  const rows = computed(() => timelineResourceRows(toValue(resources)));
  const on = computed(() => show.value && rows.value.length > 0);
  /** The rows drawn: every row while on, none while off. */
  const shownRows = computed(() => (on.value ? rows.value : []));
  /** What the test measured itself, said under the axis while the rows show. */
  const factsText = computed(() => resourceFacts(toValue(resources)).join(' · '));
  return { show, rows, on, shownRows, factsText };
}
