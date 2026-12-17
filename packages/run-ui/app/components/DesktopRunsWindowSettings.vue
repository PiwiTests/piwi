<script setup lang="ts">
/**
 * The Runs window's settings, in a dialog (`open`): the frames a second of each tile and of the worker shown large (1
 * to `MAX_LANE_FPS`), the image quality of a moving page (`LANE_QUALITIES`), and, for a host that opens the window as
 * each run begins (`opensOnRun`), whether it does. A change applies at once and is kept (`useRunsWindowSettings`), for
 * the other windows of the app too.
 */
import { MAX_LANE_FPS } from '@piwitests/core/run-view';
import type { LaneQuality } from '@piwitests/run-model/grid';

defineProps<{ opensOnRun?: boolean }>();
const open = defineModel<boolean>('open', { default: false });

const settings = useRunsWindowSettings();
const { t } = useRunUiWords();

const qualities = computed<Array<{ label: string; value: LaneQuality }>>(() => [
  { label: t('runui_runsWindowQualityLight'), value: 'light' },
  { label: t('runui_runsWindowQualityStandard'), value: 'standard' },
  { label: t('runui_runsWindowQualitySharp'), value: 'sharp' },
]);
</script>

<template>
  <UModal v-model:open="open" :title="t('runui_runsWindowSettingsTitle')">
    <template #body>
      <div class="space-y-5" data-testid="runs-window-settings">
        <UFormField :label="t('runui_runsWindowTileFps')" :description="t('runui_runsWindowTileFpsHint')">
          <div class="flex items-center gap-3">
            <USlider v-model="settings.tileFps" class="flex-1" :min="1" :max="MAX_LANE_FPS" :step="1" />
            <span class="w-6 text-right text-sm tabular-nums text-highlighted">{{ settings.tileFps }}</span>
          </div>
        </UFormField>
        <UFormField :label="t('runui_runsWindowFocusedFps')">
          <div class="flex items-center gap-3">
            <USlider v-model="settings.focusedFps" class="flex-1" :min="1" :max="MAX_LANE_FPS" :step="1" />
            <span class="w-6 text-right text-sm tabular-nums text-highlighted">{{ settings.focusedFps }}</span>
          </div>
        </UFormField>
        <UFormField :label="t('runui_runsWindowQuality')" :description="t('runui_runsWindowQualityHint')">
          <URadioGroup v-model="settings.quality" orientation="horizontal" :items="qualities" />
        </UFormField>
        <UCheckbox v-if="opensOnRun" v-model="settings.openOnRun" :label="t('runui_runsWindowOpenOnRun')" />
      </div>
    </template>
  </UModal>
</template>
