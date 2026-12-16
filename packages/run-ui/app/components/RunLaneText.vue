<script setup lang="ts">
/**
 * The page's text a lane view shows, as the dashboard's lane panel and the desktop app's lane view show it: a search
 * of it, case and accents ignored, with the count it finds and the host's buttons beside it (`actions`); what the host
 * says while no text shows (`status`); the text line by line (`RunLaneTextLines`), each match marked and the lines
 * naming the element the call `call` targets ringed; and where it came from (`source`), with what its secret fields
 * read.
 */
import {
  laneTextLines,
  laneTextMatches,
  laneTextTarget,
  laneTextTargets,
  type LaneTextTarget,
} from '../utils/lane-text';

const props = defineProps<{
  /** The page's text as the worker sent it, its secrets hidden; null while none shows. */
  text: string | null;
  /** The title of the call the view shows, whose element the text's lines that name it are ringed for. */
  call?: string | null;
  /** Where the text came from, in the host's words, on a line of its own. */
  source?: string | null;
}>();
/** What the search looks for, which the host may keep. */
const query = defineModel<string>('query', { default: '' });

const words = useRunUiWords();
/** The text line by line, folded for search once per text. */
const lines = computed(() => (props.text ? laneTextLines(props.text) : []));
/** The element the call targets, as the text names it, in words: a call to the same element changes nothing. */
const target = computed(() => JSON.stringify(laneTextTarget(props.call)));
const targets = computed(
  () => new Set(laneTextTargets(lines.value, JSON.parse(target.value) as LaneTextTarget | null)),
);
const found = computed(() => laneTextMatches(lines.value, query.value));
</script>

<template>
  <div class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      <UInput
        v-model="query"
        size="sm"
        icon="i-lucide-search"
        :placeholder="words.t('runui_laneTextFind')"
        :aria-label="words.t('runui_laneTextFindLabel')"
        class="min-w-0 flex-1"
        data-testid="live-text-search"
      />
      <span v-if="found" class="shrink-0 text-xs text-muted" data-testid="live-text-count">
        {{ words.tn('runui_laneTextMatches', found.count) }}
      </span>
      <slot name="actions" />
    </div>
    <slot name="status" />
    <template v-if="lines.length">
      <RunLaneTextLines :lines="lines" :ranges="found?.ranges ?? null" :targets="targets" />
      <p v-if="source" class="text-xs text-muted" data-testid="live-text-source">{{ source }}</p>
      <p class="text-xs text-muted">
        <RunUiText name="runui_laneTextHidden">
          <template #hidden><code>&lt;hidden&gt;</code></template>
        </RunUiText>
        <template v-if="targets.size"> {{ words.t('runui_laneTextTargets') }}</template>
      </p>
    </template>
  </div>
</template>
