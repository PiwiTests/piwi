<script setup lang="ts">
/**
 * The page's events a lane view lists, newest first, as the dashboard's lane panel and the desktop app's lane view
 * list them: what each is and what it says, in the run model's words (`laneEventSaid`), and under a request the lines a
 * backend logged while it answered it, when the host groups them (`backend`). What the list leaves out is the host's
 * to say (`leftOut`).
 */
import type { PageEvent } from '@piwitests/core/live-layers';
import { laneEventSaid, secondsIn } from '@piwitests/run-model/layers';

const props = defineProps<{
  /** Each event: a key of its own, the event, and the lines a backend logged of its request. */
  rows: ReadonlyArray<{
    key: string | number;
    event: PageEvent;
    backend?: ReadonlyArray<{ level: 'error' | 'warning'; text: string }>;
  }>;
  /** What the list does not show, in the host's words, its sentences ended; null for nothing. */
  leftOut?: string | null;
}>();

const words = useRunUiWords();
const saySeconds = computed(() => secondsIn(runUiLocale(words.language)));
const said = computed(() =>
  props.rows.map((row) => ({
    key: row.key,
    kind: row.event.kind,
    ...laneEventSaid(row.event, words.run, saySeconds.value),
    backend: (row.backend ?? []).map((line) => ({
      label: words.say(line.level === 'error' ? 'runs_eventBackendError' : 'runs_eventBackendWarning'),
      text: line.text,
    })),
  })),
);
</script>

<template>
  <div class="space-y-2">
    <p v-if="!rows.length" class="text-xs text-muted">{{ words.say('runs_eventsNone') }}</p>
    <ul v-else class="divide-y divide-default" :aria-label="words.t('runui_laneEventsLabel')">
      <li
        v-for="row in said"
        :key="row.key"
        class="grid gap-x-3 gap-y-0.5 py-1.5 text-xs @md:grid-cols-[7.5rem_minmax(0,1fr)]"
        :data-kind="row.kind"
        data-testid="live-event"
      >
        <span class="text-muted">{{ row.label }}</span
        >{{ ' ' }}
        <div class="min-w-0 space-y-0.5 text-highlighted">
          <p v-if="row.text" class="font-mono whitespace-pre-wrap break-words">{{ row.text }}</p>
          <p
            v-for="(logged, i) in row.backend"
            :key="i"
            class="font-mono whitespace-pre-wrap break-words"
            data-testid="live-event-backend"
          >
            <span class="font-sans text-muted">{{ logged.label }}</span
            >{{ ' ' }}{{ logged.text }}
          </p>
        </div>
      </li>
    </ul>
    <p v-if="leftOut" class="text-xs text-muted" data-testid="live-events-left-out">{{ leftOut }}</p>
  </div>
</template>
