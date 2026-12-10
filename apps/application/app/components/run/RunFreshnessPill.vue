<script setup lang="ts">
/**
 * "Latest run" / "Newer run → #N" / "Running → #N" pill shown beside a run's
 * identity. A link when a newer run exists (or one is streaming), a static
 * badge when this run is already the latest. With `branch`, the latest run is
 * the newest on that branch, and the pill says so from `md` up, where the
 * breadcrumb has room for it; its title names the branch at every width.
 */
const props = defineProps<{
  latestRunId: number | null;
  currentRunId: number;
  isActive: boolean;
  /** The branch the latest run was looked up on; null for the whole project. */
  branch?: string | null;
}>();

const branchTitle = computed(() => (props.branch ? `Compared with the runs on ${props.branch}` : undefined));
</script>

<template>
  <NuxtLink
    v-if="latestRunId && latestRunId !== currentRunId"
    :to="`/test-runs/${latestRunId}`"
    :title="branchTitle"
    class="shrink-0 inline-flex items-center gap-1 rounded-full bg-blue-500/10 hover:bg-blue-500/20 transition-colors px-2 py-0.5 text-xs text-blue-500"
  >
    <UIcon name="i-lucide-circle-play" class="size-3.5" :class="{ 'animate-pulse': isActive }" />
    <span
      >{{ isActive ? 'Running' : 'Newer run' }}<span v-if="branch" class="hidden md:inline"> on this branch</span> → #{{
        latestRunId
      }}</span
    >
  </NuxtLink>
  <span
    v-else-if="latestRunId"
    :title="branchTitle"
    class="shrink-0 inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-600 dark:text-emerald-400"
  >
    <UIcon name="i-lucide-check-circle-2" class="size-3.5" />
    <span>Latest<span v-if="branch" class="hidden md:inline"> on this branch</span><span v-else> run</span></span>
  </span>
</template>
