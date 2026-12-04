<script setup lang="ts">
/**
 * A handle that sets a pane's size by dragging, the arrow keys stepping it and a double-click putting it back to where
 * it starts. Sizes are in rem, held between `min` and `max`. A drag starts from the size the pane shows: the measured
 * size of the handle's parent (`measure="parent"`) or of the element before it (`"previous"`), else `size`.
 */
const props = withDefaults(
  defineProps<{
    /** The size the pane shows. */
    size: number;
    min: number;
    max: number;
    /** The size a double-click puts back. */
    initial: number;
    /** What the handle resizes, for a screen reader: "Resize the assistant panel". */
    label: string;
    /** `x` sets a width (a handle between panes side by side), `y` a height (between panes one above the other). */
    axis?: 'x' | 'y';
    /** 1 when dragging right or down grows the pane, -1 when dragging left or up does. */
    grows?: 1 | -1;
    measure?: 'parent' | 'previous' | 'size';
  }>(),
  { axis: 'x', grows: 1, measure: 'size' },
);
const emit = defineEmits<{ 'update:size': [rem: number] }>();

const rootPx = () => Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

function set(rem: number): void {
  emit('update:size', Math.round(Math.min(props.max, Math.max(props.min, rem)) * 4) / 4);
}

/** The size the pane shows, in rem; null when the pane to measure is missing. */
function shownSize(handle: HTMLElement): number | null {
  if (props.measure === 'size') return props.size;
  const pane = props.measure === 'parent' ? handle.parentElement : handle.previousElementSibling;
  if (!pane) return null;
  const box = pane.getBoundingClientRect();
  return (props.axis === 'x' ? box.width : box.height) / rootPx();
}

function startResize(event: PointerEvent): void {
  const handle = event.currentTarget as HTMLElement;
  if (event.button !== 0) return;
  const px = rootPx();
  const startSize = shownSize(handle);
  if (startSize === null) return;
  event.preventDefault();
  handle.setPointerCapture(event.pointerId);
  const at = (e: PointerEvent) => (props.axis === 'x' ? e.clientX : e.clientY);
  const start = at(event);
  const move = (e: PointerEvent) => set(startSize + (props.grows * (at(e) - start)) / px);
  const end = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

/** The arrow keys of the handle's axis step the size by 1 rem, toward the side that grows the pane. */
function resizeByKey(event: KeyboardEvent): void {
  const keys: Record<string, number> =
    props.axis === 'x' ? { ArrowRight: 1, ArrowLeft: -1 } : { ArrowDown: 1, ArrowUp: -1 };
  const step = keys[event.key];
  const size = shownSize(event.currentTarget as HTMLElement);
  if (!step || size === null) return;
  event.preventDefault();
  set(size + step * props.grows);
}
</script>

<template>
  <div
    role="separator"
    :aria-orientation="axis === 'x' ? 'vertical' : 'horizontal'"
    :aria-label="label"
    :aria-valuenow="size"
    :aria-valuemin="min"
    :aria-valuemax="max"
    tabindex="0"
    title="Drag to resize; double-click to reset"
    class="z-10 touch-none outline-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/40"
    :class="axis === 'x' ? 'cursor-col-resize' : 'cursor-row-resize'"
    @pointerdown="startResize"
    @keydown="resizeByKey"
    @dblclick="set(initial)"
  />
</template>
