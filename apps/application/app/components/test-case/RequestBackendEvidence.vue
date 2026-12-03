<script setup lang="ts">
/**
 * What a request's backend recorded while answering it: its server spans as a waterfall, indented under their
 * parents, then its logs in the order they were written, each with its stack trace folded.
 */
import type { ServerLogEntry, ServerSpanEntry } from '~~/types/api';
import { logLevelColor } from '~/utils/backend-logs';

const props = defineProps<{
  logs: readonly ServerLogEntry[];
  spans: readonly ServerSpanEntry[];
}>();

interface SpanBar extends ServerSpanEntry {
  offsetPct: number;
  widthPct: number;
  depth: number;
}

/** The spans on a shared time axis (0–100%), each indented by its chain of parents. */
const bars = computed<SpanBar[]>(() => {
  const spans = props.spans;
  if (spans.length === 0) return [];
  const minStart = Math.min(...spans.map((s) => s.startMs));
  const maxEnd = Math.max(...spans.map((s) => s.startMs + s.durMs));
  const total = Math.max(1, maxEnd - minStart);
  const byId = new Map(spans.map((s) => [s.id, s]));
  const depthOf = (s: ServerSpanEntry): number => {
    let depth = 0;
    let cur: ServerSpanEntry | undefined = s;
    const seen = new Set<string>();
    while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.parentId);
      depth++;
      if (depth > 8) break;
    }
    return depth;
  };
  return [...spans]
    .sort((a, b) => a.startMs - b.startMs || b.durMs - a.durMs)
    .map((s) => ({
      ...s,
      offsetPct: ((s.startMs - minStart) / total) * 100,
      widthPct: Math.max(1.5, (s.durMs / total) * 100),
      depth: depthOf(s),
    }));
});

const logs = computed(() => [...props.logs].sort((a, b) => a.timestamp - b.timestamp));

/** A span's bar color: by its outcome, then its kind. */
function spanColor(s: ServerSpanEntry): string {
  if (s.status === 'error') return STATUS_PALETTE.failed.bg;
  if (s.kind === 'db') return 'bg-violet-400 dark:bg-violet-500';
  if (s.kind === 'client') return 'bg-sky-400 dark:bg-sky-500';
  if (s.kind === 'internal') return 'bg-gray-400 dark:bg-gray-500';
  return 'bg-emerald-400 dark:bg-emerald-500';
}

function fullTimestamp(ts?: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString();
}

/** The logs whose stack trace is open, by their place in `logs`. */
const stackOpen = ref<Set<number>>(new Set());
function toggleStack(index: number) {
  const next = new Set(stackOpen.value);
  if (next.has(index)) next.delete(index);
  else next.add(index);
  stackOpen.value = next;
}
</script>

<template>
  <div class="space-y-2">
    <div v-if="bars.length > 0" class="space-y-1">
      <div class="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-gray-400">
        <UIcon name="i-lucide-waypoints" class="size-3.5" />Server trace
      </div>
      <div
        v-for="span in bars"
        :key="span.id"
        class="flex items-center gap-2 text-xs"
        :title="span.status === 'error' ? `${span.name} (error)` : span.name"
      >
        <div
          class="w-40 sm:w-56 shrink-0 flex items-center gap-1 min-w-0"
          :style="{ paddingLeft: `${span.depth * 12}px` }"
        >
          <span v-if="span.kind" class="shrink-0 text-[10px] uppercase text-gray-400 font-mono hidden sm:inline">{{
            span.kind
          }}</span>
          <span
            class="truncate font-mono"
            :class="span.status === 'error' ? STATUS_PALETTE.failed.text : 'text-gray-600 dark:text-gray-300'"
            >{{ span.name }}</span
          >
        </div>
        <div class="relative flex-1 h-3 rounded bg-gray-100 dark:bg-gray-800 min-w-0">
          <div
            class="absolute top-0 h-3 rounded"
            :class="spanColor(span)"
            :style="{ left: `${span.offsetPct}%`, width: `${span.widthPct}%` }"
          />
        </div>
        <DurationValue :ms="span.durMs" class="w-12 shrink-0 text-right text-gray-500" />
      </div>
    </div>

    <div v-if="logs.length > 0" class="space-y-1.5" data-testid="backend-logs">
      <div
        v-for="(log, li) in logs"
        :key="li"
        class="rounded border border-default bg-white dark:bg-gray-900/60 p-2 text-xs"
      >
        <div class="flex items-start gap-2">
          <UBadge :color="logLevelColor(log.level)" variant="soft" size="xs" class="shrink-0 capitalize">
            {{ log.level }}
          </UBadge>
          <span v-if="log.category" class="text-gray-400 shrink-0 font-mono">[{{ log.category }}]</span>
          <span class="font-mono break-all text-gray-700 dark:text-gray-300 flex-1 min-w-0">{{ log.message }}</span>
          <span v-if="log.timestamp" class="shrink-0 text-gray-400 tabular-nums" :title="fullTimestamp(log.timestamp)">
            {{ formatRelativeTime(log.timestamp) }}
          </span>
        </div>
        <div v-if="log.stack" class="mt-1.5">
          <button
            type="button"
            class="inline-flex items-center gap-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            @click="toggleStack(li)"
          >
            <UIcon :name="stackOpen.has(li) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="size-3" />
            Stack trace
          </button>
          <pre
            v-if="stackOpen.has(li)"
            class="mt-1 whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-gray-500 dark:text-gray-400 max-h-48 overflow-y-auto"
            >{{ log.stack }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>
