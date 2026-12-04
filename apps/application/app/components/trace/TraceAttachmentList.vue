<script setup lang="ts">
/**
 * The attachments shown under an action (`attachmentEntries`): each with its name, type and size, and **Open** for one
 * whose body the execution or the trace keeps. An image shows in place and opens larger on a click; a short text shows
 * in place; the images of a screenshot assertion are compared (`TraceImageComparison`). One the trace alone keeps
 * says so.
 */
import type { AttachmentEntry, ShownAttachment } from '~/utils/trace-attachments';
import type { LightboxImage } from '~/utils/lightbox';

const props = defineProps<{
  entries: readonly AttachmentEntry[];
  /** The action that made them, named on an image opened larger. */
  actionTitle?: string | null;
}>();

const { isDesktop, openWindow } = useDesktopWindow();
function openStored(event: MouseEvent, url: string): void {
  if (!isDesktop) return;
  event.preventDefault();
  void openWindow(url);
}

// ── Images opened larger: every image shown, in the order shown ──────────────
const lightboxImages = computed<LightboxImage[]>(() =>
  props.entries.flatMap((entry): LightboxImage[] => {
    const image = (attachment: ShownAttachment | null, name: string): LightboxImage[] =>
      attachment?.body ? [{ src: attachment.body.url, name, step: props.actionTitle ?? null }] : [];
    if (entry.kind === 'file') {
      return entry.attachment.preview === 'image' ? image(entry.attachment, entry.attachment.name) : [];
    }
    const { comparison } = entry;
    return [
      ...image(comparison.diff, `${comparison.name}: diff`),
      ...image(comparison.expected, `${comparison.name}: expected`),
      ...image(comparison.actual, `${comparison.name}: actual`),
    ];
  }),
);
const lightbox = ref<number | null>(null);
function openLarger(attachment: ShownAttachment | null): void {
  const url = attachment?.body?.url;
  if (!url) return;
  const index = lightboxImages.value.findIndex((image) => image.src === url);
  if (index >= 0) lightbox.value = index;
}

/** The bodies whose image did not load, by key: each says so in its place. */
const brokenImages = ref<Record<string, boolean>>({});

/** An entry's identity: the bodies it shows, so a list of another action never reuses one's state. */
function entryKey(entry: AttachmentEntry, index: number): string {
  if (entry.kind === 'file') return entry.attachment.body?.key ?? `n:${index}:${entry.attachment.name}`;
  const { expected, actual, diff } = entry.comparison;
  return `c:${expected.body?.key}:${actual.body?.key}:${diff?.body?.key ?? ''}`;
}

// ── Texts shown in place, read once each ─────────────────────────────────────
const texts = ref<Record<string, string | null>>({});
/** Why a text did not show, by key: it could not be loaded, or it is too long to show here. */
const unreadable = ref<Record<string, 'failed' | 'long'>>({});
watch(
  () => props.entries,
  (entries) => {
    for (const entry of entries) {
      const body = entry.kind === 'file' && entry.attachment.preview === 'text' ? entry.attachment.body : null;
      if (!body || body.key in texts.value) continue;
      texts.value[body.key] = null;
      $fetch<string>(body.textUrl, { responseType: 'text' })
        .then((text) => (texts.value[body.key] = text))
        .catch((error: { statusCode?: number }) => {
          unreadable.value[body.key] = error?.statusCode === 413 ? 'long' : 'failed';
        });
    }
  },
  { immediate: true },
);

function facts(attachment: ShownAttachment): string {
  const size = attachment.body?.size;
  return size != null ? `${attachment.contentType} · ${formatBytes(size)}` : attachment.contentType;
}
</script>

<template>
  <div>
    <ul class="divide-y divide-default" data-testid="trace-attachments">
      <li v-for="(entry, i) in entries" :key="entryKey(entry, i)" class="py-2.5">
        <TraceImageComparison
          v-if="entry.kind === 'comparison'"
          :comparison="entry.comparison"
          :urls="{
            expected: entry.comparison.expected.body!.url,
            actual: entry.comparison.actual.body!.url,
            diff: entry.comparison.diff?.body?.url ?? null,
          }"
          @open="openLarger(entry.comparison[$event])"
        />
        <div v-else class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="truncate text-sm text-highlighted">{{ entry.attachment.name }}</p>
              <p class="text-xs text-muted">{{ facts(entry.attachment) }}</p>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <span v-if="!entry.attachment.body?.stored" class="text-xs text-muted">Kept in the trace only</span>
              <UButton
                v-if="entry.attachment.body"
                :to="entry.attachment.body.url"
                target="_blank"
                size="xs"
                color="neutral"
                variant="outline"
                label="Open"
                @click="openStored($event, entry.attachment.body.url)"
              />
            </div>
          </div>
          <template v-if="entry.attachment.preview === 'image' && entry.attachment.body">
            <p v-if="brokenImages[entry.attachment.body.key]" class="text-xs text-muted">
              The image could not be loaded.
            </p>
            <button
              v-else
              type="button"
              class="block cursor-zoom-in overflow-hidden rounded-md border border-default bg-elevated/40"
              :title="`Open ${entry.attachment.name} larger`"
              @click="openLarger(entry.attachment)"
            >
              <img
                :src="entry.attachment.body.url"
                :alt="entry.attachment.name"
                class="max-h-64"
                @error="brokenImages[entry.attachment.body.key] = true"
              />
            </button>
          </template>
          <template v-else-if="entry.attachment.preview === 'text' && entry.attachment.body">
            <p v-if="unreadable[entry.attachment.body.key]" class="text-xs text-muted">
              {{
                unreadable[entry.attachment.body.key] === 'long'
                  ? 'The text is too long to show here: Open shows it whole.'
                  : 'The text could not be loaded.'
              }}
            </p>
            <pre
              v-else-if="texts[entry.attachment.body.key] != null"
              role="region"
              class="max-h-64 overflow-auto rounded-md border border-default bg-elevated/40 p-2 font-mono text-xs whitespace-pre-wrap break-words text-highlighted"
              tabindex="0"
              :aria-label="entry.attachment.name"
              >{{ texts[entry.attachment.body.key] }}</pre>
          </template>
        </div>
      </li>
    </ul>
    <ScreenshotLightbox v-model="lightbox" :images="lightboxImages" />
  </div>
</template>
