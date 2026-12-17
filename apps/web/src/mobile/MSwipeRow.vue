<script setup lang="ts">
/**
 * 左滑露出尾部操作的行容器。
 *
 * 手势：在内容上横向往左拖 → 尾部操作按钮跟着露出来；松手时
 *   - 拖过一半（或本来就是打开的）→ 停在打开位置；
 *   - 拖到底（超过操作区宽度 + 40px，且 fullSwipe 开着）→ 直接执行危险操作（删除）；
 *   - 其余 → 弹回。
 * 打开状态下点内容 = 只收起，不触发进入页面；点别的行也会先把这一行收回去。
 */
import { computed, ref } from 'vue';
import { activeSwipeId } from './gestures';

export interface SwipeAction {
  key: string;
  label: string;
  danger?: boolean;
}

const props = withDefaults(
  defineProps<{
    id: string;
    actions: SwipeAction[];
    disabled?: boolean;
    fullSwipe?: boolean;
  }>(),
  { disabled: false, fullSwipe: true },
);

const emit = defineEmits<{ action: [key: string] }>();

const ACTION_W = 82;
const root = ref<HTMLElement | null>(null);
const width = computed(() => props.actions.length * ACTION_W);
const open = computed(() => activeSwipeId.value === props.id);

/**
 * 划到底才算删除的阈值：既超过操作区宽度，也至少要划过整行 60%。
 * 真机实测：只按「操作区 + 40px」时，在 440px 宽的屏幕上划 170px 就会触发删除（太容易误删），
 * 与 iOS 邮件那种「几乎整行划过去」的手感差太多。
 */
function fullThreshold(): number {
  const rowW = root.value?.clientWidth ?? 390;
  return Math.max(width.value + 48, rowW * 0.6);
}

const dragX = ref<number | null>(null);
let pid = -1;
let startX = 0;
let startY = 0;
let startOffset = 0;
let axis: 'x' | 'y' | null = null;
/** 在这之前到达的 click 都不该触发内容本身（拖动/刚收起别行的那一下） */
let swallowUntil = 0;

function onDown(e: PointerEvent): void {
  if (props.disabled || !props.actions.length) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (activeSwipeId.value && activeSwipeId.value !== props.id) {
    activeSwipeId.value = null;
    swallowUntil = performance.now() + 400;
  }
  pid = e.pointerId;
  startX = e.clientX;
  startY = e.clientY;
  startOffset = open.value ? -width.value : 0;
  axis = null;
}

function onMove(e: PointerEvent): void {
  if (pid !== e.pointerId) return;
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;
  if (!axis) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (axis === 'x') {
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        /* 某些 WebView 不支持捕获，拖动仍能收到 move */
      }
    }
  }
  if (axis !== 'x') return;
  let next = startOffset + dx;
  if (next > 0) next = 0;
  const limit = Math.max(width.value + 48, (root.value?.clientWidth ?? 390) * 0.75);
  if (next < -limit) next = -limit;
  dragX.value = next;
}

function onUp(e: PointerEvent): void {
  if (pid !== e.pointerId) return;
  pid = -1;
  if (axis === 'x') {
    const x = dragX.value ?? 0;
    dragX.value = null;
    swallowUntil = performance.now() + 400;
    if (props.fullSwipe && x <= -fullThreshold()) {
      const target = props.actions.find((a) => a.danger) ?? props.actions[props.actions.length - 1];
      activeSwipeId.value = null;
      if (target) emit('action', target.key);
    } else if (x <= -width.value * 0.35) {
      activeSwipeId.value = props.id;
    } else if (activeSwipeId.value === props.id) {
      activeSwipeId.value = null;
    }
  }
  axis = null;
}

function onCancel(): void {
  pid = -1;
  axis = null;
  dragX.value = null;
}

function onContentClick(e: MouseEvent): void {
  if (performance.now() < swallowUntil) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (open.value) {
    activeSwipeId.value = null;
    e.preventDefault();
    e.stopPropagation();
  }
}

function runAction(key: string): void {
  activeSwipeId.value = null;
  emit('action', key);
}

const offset = computed(() => dragX.value ?? (open.value ? -width.value : 0));
</script>

<template>
  <div ref="root" class="m-swipe" :class="{ 'is-open': open }" :style="{ '--swipe-w': width + 'px' }">
    <div class="m-swipe-actions">
      <button
        v-for="a in actions"
        :key="a.key"
        type="button"
        class="m-swipe-act"
        :class="{ danger: a.danger }"
        :disabled="disabled"
        @click="runAction(a.key)"
      >
        {{ a.label }}
      </button>
    </div>
    <div
      class="m-swipe-content"
      :style="{
        transform: `translateX(${offset}px)`,
        transition: dragX === null ? 'transform 180ms ease' : 'none',
      }"
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onCancel"
      @click.capture="onContentClick"
    >
      <slot />
    </div>
  </div>
</template>
