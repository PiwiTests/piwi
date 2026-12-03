<script setup lang="ts">
/**
 * The trace view's **Locator** tab: a locator typed or edited here is looked for in the DOM the page pane shows, with
 * Playwright's matching rules; its matches are counted, outlined on the page and listed, one of them chosen, with that
 * one's accessibility tree as `ariaSnapshot()` writes it. It starts from the selected action's locator, which
 * **Use the action's locator** brings back.
 */
import { matchLabel, type Locatable, type LocateAnswer } from '~/utils/snapshot-locator';

const props = defineProps<{
  /** What the page pane found for the locator; null while it has not answered. */
  answer: LocateAnswer | null;
  /** Whether the page pane shows a DOM to look in, and why not. */
  locatable: Locatable;
  /** The locator the selected action used, when it used one. */
  actionLocator: string | null;
}>();

const locator = defineModel<string>({ required: true });
const index = defineModel<number>('index', { required: true });
const emit = defineEmits<{ 'show-dom': [] }>();

/** What the field holds: the locator follows it once typing pauses. */
const draft = ref(locator.value);
watch(locator, (value) => {
  if (value !== draft.value) draft.value = value;
});
let typing: ReturnType<typeof setTimeout> | undefined;
watch(draft, (value) => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    if (value === locator.value) return;
    locator.value = value;
    index.value = 0;
  }, 150);
});
onBeforeUnmount(() => clearTimeout(typing));

// An empty field starts from the action's locator, once its details have loaded.
watch(
  () => props.actionLocator,
  (used) => {
    if (used && !locator.value.trim()) useActionLocator();
  },
  { immediate: true },
);
function useActionLocator(): void {
  if (!props.actionLocator) return;
  draft.value = props.actionLocator;
  locator.value = props.actionLocator;
  index.value = 0;
}

/** The latest answer for the locator, kept on screen while the page pane answers again or loads the next page. */
const lastAnswer = ref<LocateAnswer | null>(null);
watch(
  () => props.answer,
  (answer) => {
    if (answer) lastAnswer.value = answer;
  },
  { immediate: true },
);
watch(locator, () => (lastAnswer.value = null));
const pending = computed(() => !props.answer && !!locator.value.trim());
const shown = computed(() => props.answer ?? lastAnswer.value);

const found = computed(() => (shown.value?.ok ? shown.value : null));
const listed = computed(() => found.value?.matches ?? []);
const answerText = computed(() => {
  if (!locator.value.trim()) return 'Type a locator to find it on the page.';
  const answer = props.answer;
  if (!answer) return 'Looking for it on the page…';
  if (!answer.ok) return answer.error || 'The locator could not be read.';
  if (!answer.count) return 'No element matches.';
  const shown = answer.count > listed.value.length ? ` The first ${listed.value.length} are listed.` : '';
  return `${answer.count} element${answer.count === 1 ? '' : 's'} match${answer.count === 1 ? 'es' : ''}.${shown}`;
});
/** Chooses a match by its place in the list, from the one the page pane chose: past either end, it wraps around. */
function choose(at: number): void {
  const n = listed.value.length;
  if (n) index.value = ((at % n) + n) % n;
}
const chosenAt = computed(() => Math.max(found.value?.index ?? 0, 0));

const { copy, copied } = useCopy();
</script>

<template>
  <div class="space-y-3" data-testid="trace-locator">
    <div class="flex flex-wrap items-center gap-2">
      <UInput
        v-model="draft"
        class="min-w-0 flex-1 basis-72"
        :ui="{ base: 'font-mono' }"
        size="sm"
        placeholder="getByRole('button', { name: 'Pay now' })"
        aria-label="Locator"
        autocomplete="off"
        spellcheck="false"
        data-testid="trace-locator-input"
      />
      <UButton
        v-if="actionLocator && actionLocator !== locator"
        size="xs"
        color="neutral"
        variant="outline"
        label="Use the action's locator"
        :title="actionLocator"
        data-testid="trace-locator-action"
        @click="useActionLocator"
      />
    </div>

    <div v-if="locatable === 'other-view'" class="flex flex-wrap items-center gap-2">
      <p class="text-sm text-muted">The page pane shows no DOM to look in.</p>
      <UButton size="xs" color="neutral" variant="outline" label="Show the DOM" @click="emit('show-dom')" />
    </div>
    <p v-else-if="locatable === 'none'" class="text-sm text-muted">The trace holds no DOM of this action to look in.</p>
    <template v-else>
      <div class="flex flex-wrap items-center gap-2">
        <p
          class="min-w-0 flex-1 text-sm"
          :class="answer && !answer.ok ? 'text-error' : 'text-muted'"
          role="status"
          data-testid="trace-locator-status"
        >
          {{ answerText }}
        </p>
        <div v-if="listed.length > 1" class="flex items-center gap-1">
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-chevron-up"
            aria-label="Previous match"
            @click="choose(chosenAt - 1)"
          />
          <span class="text-xs text-muted tabular-nums">{{ (found?.index ?? 0) + 1 }} of {{ listed.length }}</span>
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-chevron-down"
            aria-label="Next match"
            @click="choose(chosenAt + 1)"
          />
        </div>
      </div>

      <ol
        v-if="listed.length"
        class="max-h-48 space-y-0.5 overflow-y-auto transition-opacity"
        :class="{ 'opacity-60': pending }"
        data-testid="trace-locator-matches"
      >
        <li v-for="(match, i) in listed" :key="i">
          <button
            type="button"
            class="flex w-full min-w-0 items-baseline gap-2 rounded-md px-2 py-1 text-left text-sm transition-colors"
            :class="i === found?.index ? SELECTED_ROW_CLASS : 'hover:bg-elevated/50'"
            :aria-current="i === found?.index ? 'true' : undefined"
            @click="choose(i)"
          >
            <span class="w-6 shrink-0 text-right text-xs text-muted tabular-nums">{{ i + 1 }}</span>
            <span class="min-w-0 flex-1 truncate font-mono text-highlighted">{{ matchLabel(match) }}</span>
            <span v-if="!match.visible" class="shrink-0 text-xs text-muted">hidden</span>
          </button>
        </li>
      </ol>

      <div
        v-if="found && found.index >= 0"
        class="space-y-1 transition-opacity"
        :class="{ 'opacity-60': pending }"
        data-testid="trace-locator-aria"
      >
        <div class="flex items-center gap-2">
          <h3 class="text-sm font-semibold text-highlighted">Accessibility snapshot</h3>
          <UButton
            v-if="found.aria"
            class="ml-auto"
            size="xs"
            color="neutral"
            variant="outline"
            :label="copied ? 'Copied' : 'Copy'"
            :icon="copied ? 'i-lucide-check' : undefined"
            @click="copy(found.aria, { toast: 'Accessibility snapshot copied' })"
          />
        </div>
        <div v-if="found.aria" class="max-h-72 overflow-auto rounded-md border border-default">
          <MarkdownPreview :text="'```yaml\n' + found.aria + '\n```'" />
        </div>
        <p v-else class="text-sm text-muted">This element exposes nothing to assistive technology.</p>
      </div>
    </template>
  </div>
</template>
