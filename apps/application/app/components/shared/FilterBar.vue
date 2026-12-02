<script setup lang="ts">
import type { EnvironmentFilterItem } from '~/utils/environment-filter';
import type { HelpTopicKey } from '~/utils/help-content';

/**
 * The scope controls shared by every list on a screen: an environment select, a
 * branch select and a *Full runs only* toggle. One instance drives the runs
 * table, the trend chart, the flaky analysis and the performance tab of a
 * project, so they never disagree on what is in scope. The caller owns the
 * value and persists it (the project page keeps one cookie per project).
 *
 * Environments and branches are multi-select so a run matches when it is in any
 * of the chosen values. An environment choice is a value or a `{ label, value }`
 * (a project's environment, stored by its key and shown by its name). With
 * `branchPolicy`, the branch select's list opens with what nothing picked reads:
 * the default branch, or every branch; with `environmentPolicy`, the environment
 * select's opens with the default environment, or every environment
 * (`ScopeSelect`).
 * A control renders only when the data offers more than nothing to pick from.
 *
 * Slots: `leading` before the environment select, `trailing` at the end.
 */
export interface FilterBarState {
  environments: string[];
  /** With no environment picked: every environment, or only the default one. Read where the bar offers the policy. */
  allEnvironments?: boolean;
  branches: string[];
  fullRunsOnly: boolean;
  /** With no branch picked: every branch, or only the default branch. Read where the bar offers the policy. */
  allBranches?: boolean;
}

const props = withDefaults(
  defineProps<{
    modelValue: FilterBarState;
    availableEnvironments: Array<string | EnvironmentFilterItem>;
    availableBranches: string[];
    /** Hide the built-in reset button when the caller supplies its own via #trailing. */
    showReset?: boolean;
    /** Offer the branch policy (default branch or every branch) for when no branch is picked. */
    branchPolicy?: boolean;
    /** The default branch the policy names; none where each project reads its own. */
    defaultBranch?: string | null;
    /** The help topic beside the branch select, while it offers the policy. */
    branchPolicyHelp?: HelpTopicKey;
    /** Attributes the branch select carries while it offers the policy (a guide anchor, a test id). */
    branchPolicyAttrs?: Record<string, string>;
    /** Offer the environment policy (the default environment or every environment) for when no environment is picked. */
    environmentPolicy?: boolean;
    /** The name of the default environment the policy names. */
    defaultEnvironment?: string | null;
    /** The help topic beside the environment select, while it offers the policy. */
    environmentPolicyHelp?: HelpTopicKey;
    /** Attributes the environment select carries while it offers the policy (a guide anchor, a test id). */
    environmentPolicyAttrs?: Record<string, string>;
  }>(),
  {
    showReset: true,
    branchPolicy: false,
    defaultBranch: null,
    branchPolicyHelp: undefined,
    branchPolicyAttrs: () => ({ 'data-testid': 'branch-policy' }),
    environmentPolicy: false,
    defaultEnvironment: null,
    environmentPolicyHelp: undefined,
    environmentPolicyAttrs: () => ({ 'data-testid': 'environment-policy' }),
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: FilterBarState];
}>();

const environmentItems = computed<EnvironmentFilterItem[]>(() =>
  props.availableEnvironments.map((item) => (typeof item === 'string' ? { label: item, value: item } : item)),
);

const branchItems = computed(() => props.availableBranches.map((branch) => ({ label: branch, value: branch })));

// One emit for the picked values and the policy, which a policy choice changes together.
const environmentScope = computed({
  get: () => ({ picked: props.modelValue.environments, all: !!props.modelValue.allEnvironments }),
  set: (val) => emit('update:modelValue', { ...props.modelValue, environments: val.picked, allEnvironments: val.all }),
});

const branchScope = computed({
  get: () => ({ picked: props.modelValue.branches, all: !!props.modelValue.allBranches }),
  set: (val) => emit('update:modelValue', { ...props.modelValue, branches: val.picked, allBranches: val.all }),
});

const fullRunsOnly = computed({
  get: () => props.modelValue.fullRunsOnly,
  set: (val) => emit('update:modelValue', { ...props.modelValue, fullRunsOnly: val }),
});

const environmentPolicyOptions = computed(() =>
  props.environmentPolicy
    ? {
        defaultLabel: props.defaultEnvironment
          ? `Default environment (${props.defaultEnvironment})`
          : 'Default environment',
        allLabel: 'All environments',
      }
    : null,
);

// The branch policy matters once some run is off the default branch; with no one
// default branch (Analytics reads each project's own), it always does.
const branchPolicyOptions = computed(() =>
  props.branchPolicy &&
  (!props.defaultBranch || props.availableBranches.some((branch) => branch !== props.defaultBranch))
    ? {
        defaultLabel: props.defaultBranch ? `Default branch (${props.defaultBranch})` : 'Default branch',
        allLabel: 'All branches',
      }
    : null,
);

const hasActiveFilters = computed(
  () =>
    props.modelValue.environments.length > 0 ||
    props.modelValue.branches.length > 0 ||
    !props.modelValue.fullRunsOnly ||
    (props.branchPolicy && !!props.modelValue.allBranches) ||
    (props.environmentPolicy && !!props.modelValue.allEnvironments),
);

function reset() {
  emit('update:modelValue', {
    environments: [],
    allEnvironments: false,
    branches: [],
    fullRunsOnly: true,
    allBranches: false,
  });
}
</script>

<template>
  <div class="flex items-center gap-3 flex-wrap">
    <slot name="leading" />

    <ScopeSelect
      v-if="environmentItems.length > 0"
      v-model="environmentScope"
      :items="environmentItems"
      name="Environments"
      icon="i-lucide-server"
      plural="environments"
      placeholder="All environments"
      :policy="environmentPolicyOptions"
      :help="environmentPolicyOptions ? environmentPolicyHelp : undefined"
      v-bind="environmentPolicyOptions ? environmentPolicyAttrs : {}"
    />

    <ScopeSelect
      v-if="availableBranches.length > 0 || branchPolicyOptions"
      v-model="branchScope"
      :items="branchItems"
      name="Branches"
      icon="i-lucide-git-branch"
      plural="branches"
      placeholder="All branches"
      :policy="branchPolicyOptions"
      :help="branchPolicyOptions ? branchPolicyHelp : undefined"
      v-bind="branchPolicyOptions ? branchPolicyAttrs : {}"
    />

    <label
      class="flex items-center gap-1.5 cursor-pointer select-none text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
    >
      <UCheckbox v-model="fullRunsOnly" size="sm" />
      Full runs only
    </label>

    <slot name="trailing" />

    <UButton
      v-if="showReset && hasActiveFilters"
      variant="ghost"
      size="sm"
      color="neutral"
      icon="i-lucide-x"
      @click="reset"
    >
      Reset
    </UButton>
  </div>
</template>
