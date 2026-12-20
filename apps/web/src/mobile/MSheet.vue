<script setup lang="ts">
/**
 * 底部抽屉。
 *
 * 移动端所有「选一下」的交互都走这里：导出格式、移动目标、删除确认。
 * 不用桌面那套居中 AppDialog —— 手上够不到屏幕正中，而且居中弹层在 ArkWeb 里
 * 挂载瞬间会把窗口顶掉（0.4.18 在鸿蒙上点「导出」直接退回桌面就是这个原因）。
 */
import { onBeforeUnmount, ref } from 'vue';

export interface SheetItem {
  key: string;
  label: string;
  danger?: boolean;
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    title?: string;
    items: SheetItem[];
  }>(),
  { title: '' },
);

const emit = defineEmits<{ pick: [key: string]; close: [] }>();

/* ------------------------------ 跟手下拉关闭 ------------------------------ */

const dragging = ref(false);
const settling = ref(false);
const offset = ref(0);
let startY = 0;
let startAt = 0;
let pointerId = -1;

function onDown(event: PointerEvent): void {
  if (event.button !== 0 && event.pointerType === 'mouse') return;
  pointerId = event.pointerId;
  startY = event.clientY;
  startAt = performance.now();
  dragging.value = true;
  settling.value = false;
  offset.value = 0;
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

function onMove(event: PointerEvent): void {
  if (!dragging.value || event.pointerId !== pointerId) return;
  offset.value = Math.max(0, event.clientY - startY);
}

function onUp(event: PointerEvent): void {
  if (!dragging.value) return;
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('pointercancel', onUp);
  dragging.value = false;
  const elapsed = Math.max(1, performance.now() - startAt);
  const speed = offset.value / elapsed;
  if (offset.value > 64 || (offset.value > 18 && speed > 0.4)) {
    offset.value = window.innerHeight;
    settling.value = true;
    emit('close');
    return;
  }
  settling.value = true;
  offset.value = 0;
}

function reset(): void {
  onUp({ pointerId } as PointerEvent);
  offset.value = 0;
  settling.value = false;
}

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('pointercancel', onUp);
});

function close(): void {
  reset();
  emit('close');
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="m-mask" @click.self="close">
      <div
        class="m-sheet"
        :class="{ 'is-dragging': dragging, 'is-settling': settling }"
        :style="{ transform: offset ? `translateY(${offset}px)` : undefined }"
        role="dialog"
        aria-modal="true"
        :aria-label="title || '操作'"
      >
        <div class="m-sheet-grip" @pointerdown="onDown" />
        <h2 v-if="title" @pointerdown="onDown">{{ title }}</h2>
        <button
          v-for="(item, i) in items"
          :key="item.key"
          type="button"
          class="m-sheet-item"
          :class="{ danger: item.danger }"
          :style="{ animationDelay: `${Math.min(i, 8) * 20}ms` }"
          @click="emit('pick', item.key)"
        >
          {{ item.label }}
        </button>
        <button type="button" class="m-sheet-item m-sheet-cancel" @click="close">取消</button>
      </div>
    </div>
  </Teleport>
</template>
