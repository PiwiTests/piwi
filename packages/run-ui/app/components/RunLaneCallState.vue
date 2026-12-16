<script setup lang="ts">
/**
 * How the call a lane's test is in stands, as every lane view says it (`callWait`): running for how long, or how it
 * ended, and while it runs what its locator matches and whether its element is enabled (`target`), in the colors of
 * its status.
 */
import type { LiveCallLog } from '@piwitests/core/live-view';
import { callWait, secondsIn } from '@piwitests/run-model/layers';
import { statusPalette } from '../utils/status-palette';

const props = withDefaults(
  defineProps<{
    log: LiveCallLog;
    /** Whether to say what a running call's locator matches. */
    target?: boolean;
  }>(),
  { target: true },
);

const words = useRunUiWords();
const saySeconds = computed(() => secondsIn(runUiLocale(words.language)));
const wait = computed(() => callWait(props.log, words.run, saySeconds.value));
</script>

<template>
  <p class="text-xs" :class="statusPalette(wait.tone).text" data-testid="live-call-state">
    {{ wait.state
    }}<template v-if="target && wait.target">
      · <span data-testid="live-call-target">{{ wait.target }}</span></template
    >
  </p>
</template>
