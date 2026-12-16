<script setup lang="ts">
/**
 * Desktop shell only: a watched lane's layers under its page in the Local runs tray, as Piwi Picker's Runs window shows
 * them (`@piwitests/run-model/layers`), once its worker's reporter sent one (`useDesktopRunHub().laneLayers`): **Why it
 * waits** (the call, how long it has run or how it ended, what its locator matches and whether its element is enabled,
 * the latest lines of Playwright's log of it, as every lane view says them, `RunLaneCallState` and `RunLaneCallLog`), **Events** (newest first, a pending request one line whose time grows,
 * as every lane view lists them, `RunLaneEvents`),
 * **Text** (the page's ARIA text, its secret fields hidden, which **Show the page's text** asks for, then followed,
 * **Take it again** and **Hide the text**; searched, and the lines naming the element of the call ringed, as every lane
 * view shows it, `RunLaneText`) and **Filmstrip** (the strip every lane view shares, `RunLaneFilmstrip`: an
 * image for each call that ended, each a button that shows it larger with its call's title). Everything the hub sends
 * is shown as text, and an image only as a `data:` JPEG whose base64 `takeLaneLayer` checked again, its URL made once
 * for each image.
 */
import type { HubSession, HubWorker } from '@piwitests/core/run-hub';
import { callWait, laneTextSource, secondsIn, type LaneFilmEntry } from '@piwitests/run-model/layers';

const props = defineProps<{
  session: HubSession;
  worker: HubWorker;
  /** A command for this worker is on its way: the text's buttons wait for it. */
  busy: boolean;
}>();

const hub = useDesktopRunHub();
const words = useRunUiWords();
const runRef = computed(() => props.session.ref);
const lane = computed(() => props.worker.parallelIndex);
const layers = computed(() => hub.laneLayers(runRef.value, lane.value));
const text = computed(() => hub.laneText(runRef.value, lane.value));

/** A number of seconds in the language on screen: `12s`, `0.4s` in English. */
const saySeconds = computed(() => secondsIn(runUiLocale(words.language)));

const wait = computed(() => (layers.value?.log ? callWait(layers.value.log, words.run, saySeconds.value) : null));

/** The filmstrip, the same list until an image of it changes. */
const film = computed(() => layers.value?.film ?? []);
/** Each image's `data:` URL, made once for it. */
const filmUrls = new WeakMap<LaneFilmEntry, string>();
function filmUrl(entry: LaneFilmEntry): string {
  let url = filmUrls.get(entry);
  if (!url) {
    url = `data:image/jpeg;base64,${entry.data}`;
    filmUrls.set(entry, url);
  }
  return url;
}
/** The filmstrip as its strip shows it. */
const shots = computed(() =>
  film.value.map((entry) => ({ call: entry.thumb.call, title: entry.thumb.title, url: filmUrl(entry) })),
);

/** Why the hub did not take the ask for the page's text. */
const textNote = ref('');
/** What the search of the page's text looks for. */
const textQuery = ref('');

async function askText(on: boolean): Promise<void> {
  if (props.busy) return;
  textNote.value = '';
  const answer = await hub.askLaneText(runRef.value, lane.value, on);
  if (!answer.ok) textNote.value = answer.message;
}

const ids = { calls: useId(), events: useId(), text: useId(), film: useId() };
</script>

<template>
  <div v-if="layers" class="@container grid gap-2.5" data-testid="desktop-lane-layers">
    <section class="grid gap-1 min-w-0" :aria-labelledby="ids.calls">
      <h4 :id="ids.calls" class="text-xs font-semibold text-muted">{{ words.say('runs_layerCalls') }}</h4>
      <p v-if="!wait" class="text-xs text-muted">{{ words.say('runs_callNone') }}</p>
      <template v-else>
        <p class="text-xs break-words">
          <code class="font-mono text-highlighted">{{ wait.title }}</code>
          <template v-if="wait.place">
            {{ ' ' }}<span class="font-mono text-muted">{{ wait.place }}</span>
          </template>
        </p>
        <RunLaneCallState v-if="layers.log" :log="layers.log" data-testid="desktop-lane-call-state" />
        <p v-if="wait.error" class="text-xs text-error break-words">{{ wait.error }}</p>
        <RunLaneCallLog :lines="wait.lines" :call="layers.log?.id ?? null" compact />
      </template>
    </section>

    <section class="grid gap-1 min-w-0" :aria-labelledby="ids.events">
      <h4 :id="ids.events" class="text-xs font-semibold text-muted">{{ words.say('runs_layerEvents') }}</h4>
      <RunLaneEvents :rows="layers.events" class="max-h-44 overflow-auto" data-testid="desktop-lane-events" />
    </section>

    <section class="grid gap-1 min-w-0" :aria-labelledby="ids.text">
      <h4 :id="ids.text" class="text-xs font-semibold text-muted">{{ words.say('runs_layerText') }}</h4>
      <div v-if="!text.asked" class="flex flex-wrap gap-1.5">
        <UButton
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-list-tree"
          :title="words.say('runs_textShowTitle')"
          :aria-disabled="busy || undefined"
          @click="askText(true)"
        >
          {{ words.say('runs_textShow') }}
        </UButton>
      </div>
      <RunLaneText
        v-else
        v-model:query="textQuery"
        :text="layers.text?.text ?? null"
        :call="layers.log?.call.title ?? null"
        :source="layers.text ? laneTextSource(layers.text, words.run) : null"
        data-testid="desktop-lane-text"
      >
        <template #actions>
          <UButton
            size="xs"
            color="neutral"
            variant="outline"
            icon="i-lucide-refresh-cw"
            :aria-disabled="busy || undefined"
            @click="askText(true)"
          >
            {{ words.say('runs_textAgain') }}
          </UButton>
          <UButton
            size="xs"
            color="neutral"
            variant="outline"
            icon="i-lucide-eye-off"
            :aria-disabled="busy || undefined"
            @click="askText(false)"
          >
            {{ words.say('runs_textHide') }}
          </UButton>
        </template>
        <template #status>
          <p v-if="text.asking" class="text-xs text-muted">{{ words.say('runs_textWaiting') }}</p>
          <p v-if="textNote || layers.textRefused" class="flex items-start gap-1.5 text-xs text-warning">
            <UIcon name="i-lucide-triangle-alert" class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            {{ textNote || layers.textRefused }}
          </p>
        </template>
      </RunLaneText>
    </section>

    <section class="grid gap-1 min-w-0" :aria-labelledby="ids.film">
      <h4 :id="ids.film" class="text-xs font-semibold text-muted">{{ words.say('runs_layerFilmstrip') }}</h4>
      <p v-if="!film.length" class="text-xs text-muted">{{ words.say('runs_filmstripNone') }}</p>
      <RunLaneFilmstrip v-else :shots="shots" />
    </section>
  </div>
</template>
