<script setup lang="ts">
import { commitUrl, isPlainRevision, pullRequestLabel, pullRequestUrl, shortCommit } from '#shared/scm-urls';

/**
 * The code a run tested, on the line under its title: the branch (click to
 * copy), the pull request and the branch it targets, the commit with its
 * subject and its author. The pull request and the commit link to the
 * repository's host when it is known. A run with no branch says so, with a hint
 * on how to name one, once its reporter has sent all it knows.
 */
const props = defineProps<{
  branch: string | null;
  /** The run is still in its global setup: the reporter sends git's branch when its tests begin. */
  branchPending?: boolean;
  /** The branch the run's pull request targets; shown with the pull request, unless it is the run's own branch. */
  baseBranch?: string | null;
  prNumber?: string | number | null;
  commit?: string | null;
  commitMessage?: string | null;
  author?: string | null;
  /** The repository the links point into; null keeps the pull request and the commit as text. */
  repositoryUrl?: string | null;
}>();

const LINK_CLASS = 'underline decoration-dotted underline-offset-2 hover:decoration-solid';

const showBranch = computed(() => !!props.branch || !props.branchPending);

const target = computed(() => {
  const base = props.baseBranch?.trim();
  return base && base !== props.branch ? base : null;
});

const pr = computed(() => {
  const raw = props.prNumber;
  if (raw == null) return null;
  const number = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(number) || number <= 0) return null;
  return {
    label: pullRequestLabel(props.repositoryUrl, number),
    href: pullRequestUrl(props.repositoryUrl, number),
  };
});

const commitLink = computed(() =>
  props.commit && isPlainRevision(props.commit) ? commitUrl(props.repositoryUrl, props.commit) : null,
);
/** The commit message's subject line. */
const subject = computed(() => props.commitMessage?.split('\n')[0]?.trim() || null);
</script>

<template>
  <div
    class="flex items-center gap-x-2 gap-y-0.5 flex-wrap min-w-0 text-sm text-highlighted"
    data-testid="run-source"
    data-tour="run-source"
  >
    <span v-if="showBranch" class="inline-flex items-center gap-1 min-w-0 max-w-full">
      <BranchLabel :name="branch" copyable :class="branch ? 'font-mono' : undefined" data-testid="run-branch" />
      <HelpHint v-if="!branch" topic="run.noBranch" />
    </span>
    <span v-if="pr" class="inline-flex items-center gap-1 min-w-0 max-w-full">
      <span v-if="showBranch" class="text-muted" aria-hidden="true">·</span>
      <a v-if="pr.href" :href="pr.href" target="_blank" rel="noopener" class="shrink-0" :class="LINK_CLASS">{{
        pr.label
      }}</a>
      <span v-else class="shrink-0">{{ pr.label }}</span>
      <span v-if="target" class="truncate" :title="`Pull request into ${target}`"
        >into <span class="font-mono">{{ target }}</span></span
      >
    </span>
    <span v-if="commit || author" class="flex-1 inline-flex items-center gap-1.5 min-w-48 max-w-full">
      <span v-if="showBranch || pr" class="text-muted" aria-hidden="true">·</span>
      <template v-if="commit">
        <a
          v-if="commitLink"
          :href="commitLink"
          target="_blank"
          rel="noopener"
          class="font-mono shrink-0 truncate max-w-32"
          :class="LINK_CLASS"
          :title="commit"
          >{{ shortCommit(commit) }}</a
        >
        <code v-else class="font-mono shrink-0 truncate max-w-32" :title="commit">{{ shortCommit(commit) }}</code>
        <span v-if="subject" class="truncate min-w-0" :title="commitMessage ?? undefined">{{ subject }}</span>
      </template>
      <span v-if="author" class="shrink-0 truncate max-w-40 text-xs text-muted" :title="author">{{
        commit ? `by ${author}` : author
      }}</span>
    </span>
  </div>
</template>
