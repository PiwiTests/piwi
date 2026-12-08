<script setup lang="ts">
/**
 * The multi-select of a run scope's values: environments or branches. With a
 * policy, the list opens with what the scope reads while nothing is picked, the
 * default value (the default branch, the default environment) or every value,
 * and the button names it. Picking values replaces the policy, unticking the
 * last one returns to the default, and choosing a policy option clears the
 * values. Attributes land on the select. The list is as wide as its longest
 * label, bounded by the viewport, and a label cut short there or in the button
 * reads in full on hover.
 */
import type { HelpTopicKey } from '~/utils/help-content';

defineOptions({ inheritAttrs: false });

/** The values picked, and what nothing picked reads under a policy: every value, or the default. */
const model = defineModel<{ picked: string[]; all: boolean }>({ required: true });

const props = withDefaults(
  defineProps<{
    items: Array<{ label: string; value: string }>;
    /** What the select filters, which leads its accessible name ("Branches: main"). */
    name: string;
    icon: string;
    /** How several picked values read: "3 branches". */
    plural: string;
    /** What the button reads with nothing picked and no policy. */
    placeholder: string;
    /** The policy's two options, when the select offers one. */
    policy?: { defaultLabel: string; allLabel: string } | null;
    help?: HelpTopicKey;
  }>(),
  { policy: null, help: undefined },
);

// Values no environment or branch can take.
const DEFAULT = '\u0000default';
const ALL = '\u0000all';
const isPolicy = (value: string) => value === DEFAULT || value === ALL;

const menuItems = computed(() => {
  if (!props.policy) return props.items;
  const options = [
    { label: props.policy.defaultLabel, value: DEFAULT },
    { label: props.policy.allLabel, value: ALL },
  ];
  return props.items.length > 0 ? [options, props.items] : [options];
});

/** What the list ticks: the picked values, else the policy in force. */
const ticked = computed(() =>
  model.value.picked.length > 0 || !props.policy ? model.value.picked : [model.value.all ? ALL : DEFAULT],
);

// A value picked sets the policy back to the default, so unticking the last one
// returns there; unticking the policy in force alone keeps it.
function select(next: string[]) {
  const policy = next.find((value) => isPolicy(value) && !ticked.value.includes(value));
  const picked = next.filter((value) => !isPolicy(value));
  model.value = policy
    ? { picked: [], all: policy === ALL }
    : { picked, all: picked.length > 0 ? false : model.value.all };
}

const shown = computed(() => {
  const { picked, all } = model.value;
  if (picked.length === 1) return props.items.find((item) => item.value === picked[0])?.label ?? picked[0]!;
  if (picked.length > 1) return `${picked.length} ${props.plural}`;
  if (props.policy) return all ? props.policy.allLabel : props.policy.defaultLabel;
  return props.placeholder;
});
</script>

<template>
  <div class="flex items-center gap-1 min-w-0">
    <USelectMenu
      :model-value="ticked"
      :items="menuItems"
      value-key="value"
      label-key="label"
      multiple
      size="sm"
      class="min-w-[160px] max-w-80"
      :ui="{ content: 'min-w-(--reka-combobox-trigger-width) w-max max-w-[min(32rem,calc(100vw-2rem))]' }"
      :aria-label="`${name}: ${shown}`"
      v-bind="$attrs"
      @update:model-value="select($event as string[])"
    >
      <template #default>
        <div class="flex items-center gap-1.5 min-w-0">
          <UIcon
            :name="icon"
            class="size-3.5 shrink-0"
            :class="model.picked.length ? 'text-primary' : 'text-gray-400'"
          />
          <span class="truncate" :class="{ 'text-gray-500': !model.picked.length && !policy }" :title="shown">{{
            shown
          }}</span>
        </div>
      </template>
      <template #item-label="{ item }">
        <span :title="item.label">{{ item.label }}</span>
      </template>
    </USelectMenu>
    <HelpHint v-if="help" :topic="help" />
  </div>
</template>
