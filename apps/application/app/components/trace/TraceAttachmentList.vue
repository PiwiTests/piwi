<script setup lang="ts">
/**
 * The attachments shown under an action (`attachmentEntries`): each with its name, type and size, and **Open** for one
 * the execution kept as a file. An image shows in place and opens larger on a click; a short text shows in place; the
 * images of a screenshot assertion are compared (`TraceImageComparison`). One the trace alone keeps says so.
 */
import type { AttachmentInfo } from '~~/types/api';
import type { AttachmentEntry, ShownAttachment } from '~/utils/trace-attachments';
import type { LightboxImage } from '~/utils/lightbox';

const props = defineProps<{
  entries: readonly AttachmentEntry[];
  /** The action that made them, named on an image opened larger. */
  actionTitle?: string | null;
}>();

const config = useRuntimeConfig();
function urlOf(file: AttachmentInfo): string {
  return fileApiUrl(file.path, file.contentType, config.app?.baseURL);
}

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
      attachment?.file ? [{ src: urlOf(attachment.file), name, step: props.actionTitle ?? null }] : [];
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
  if (!attachment?.file) return;
  const index = lightboxImages.value.findIndex((image) => image.src === urlOf(attachment.file!));
  if (index >= 0) lightbox.value = index;
}

/** The stored files whose image did not load: each says so in its place. */
const brokenImages = ref<Record<number, boolean>>({});

/** An entry's identity: the stored files it shows, so a list of another action never reuses one's state. */
function entryKey(entry: AttachmentEntry, index: number): string {
  if (entry.kind === 'file') return `f:${entry.attachment.file?.id ?? `${index}:${entry.attachment.name}`}`;
  const { expected, actual, diff } = entry.comparison;
  return `c:${expected.file?.id}:${actual.file?.id}:${diff?.file?.id ?? ''}`;
}

// ── Texts shown in place, read once each ─────────────────────────────────────
const texts = ref<Record<number, string | null>>({});
const unreadable = ref<Record<number, boolean>>({});
watch(
  () => props.entries,
  (entries) => {
    for (const entry of entries) {
      const file = entry.kind === 'file' && entry.attachment.preview === 'text' ? entry.attachment.file : null;
      if (!file || file.id in texts.value) continue;
      texts.value[file.id] = null;
      $fetch<string>(urlOf(file), { responseType: 'text' })
        .then((text) => (texts.value[file.id] = text))
        .catch(() => (unreadable.value[file.id] = true));
    }
  },
  { immediate: true },
);

function facts(attachment: ShownAttachment): string {
  const size = attachment.file?.size;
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
            expected: urlOf(entry.comparison.expected.file!),
            actual: urlOf(entry.comparison.actual.file!),
            diff: entry.comparison.diff?.file ? urlOf(entry.comparison.diff.file) : null,
          }"
          @open="openLarger(entry.comparison[$event])"
        />
        <div v-else class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="truncate text-sm text-highlighted">{{ entry.attachment.name }}</p>
              <p class="text-xs text-muted">{{ facts(entry.attachment) }}</p>
            </div>
            <UButton
              v-if="entry.attachment.file"
              :to="urlOf(entry.attachment.file)"
              target="_blank"
              size="xs"
              color="neutral"
              variant="outline"
              label="Open"
              @click="openStored($event, urlOf(entry.attachment.file))"
            />
            <span v-else class="shrink-0 text-xs text-muted">Kept in the trace only</span>
          </div>
          <template v-if="entry.attachment.preview === 'image' && entry.attachment.file">
            <p v-if="brokenImages[entry.attachment.file.id]" class="text-xs text-muted">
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
                :src="urlOf(entry.attachment.file)"
                :alt="entry.attachment.name"
                class="max-h-64"
                @error="brokenImages[entry.attachment.file.id] = true"
              />
            </button>
          </template>
          <template v-else-if="entry.attachment.preview === 'text' && entry.attachment.file">
            <p v-if="unreadable[entry.attachment.file.id]" class="text-xs text-muted">The text could not be loaded.</p>
            <pre
              v-else-if="texts[entry.attachment.file.id] != null"
              role="region"
              class="max-h-64 overflow-auto rounded-md border border-default bg-elevated/40 p-2 font-mono text-xs whitespace-pre-wrap break-words text-highlighted"
              tabindex="0"
              :aria-label="entry.attachment.name"
              >{{ texts[entry.attachment.file.id] }}</pre>
          </template>
        </div>
      </li>
    </ul>
    <ScreenshotLightbox v-model="lightbox" :images="lightboxImages" />
  </div>
</template>
