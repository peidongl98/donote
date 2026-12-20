<script setup lang="ts">
/**
 * 左滑露出尾部操作的行容器。
 *
 * 手势：在内容上横向往左拖 → 尾部操作按钮跟着露出来；松手时
 *   - 拖过一半（或本来就是打开的）→ 停在打开位置；
 *   - 拖到底（超过操作区宽度 + 40px，且 fullSwipe 开着）→ 直接执行危险操作（删除）；
 *   - 其余 → 弹回。
 * 左手模式下整行镜像：往右拖，操作按钮从左侧露出（见 stores/mobile-prefs.ts）。
 * 打开状态下点内容 = 只收起，不触发进入页面；点别的行也会先把这一行收回去。
 */
import { computed, ref, watch } from 'vue';
import { activeSwipeId } from './gestures';
import { haptic } from './haptic';
import { useMobilePrefsStore } from '@/stores/mobile-prefs';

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
const prefs = useMobilePrefsStore();
/** 右手：内容往左移（dir = -1）；左手：内容往右移（dir = 1） */
const dir = computed(() => (prefs.lefty ? 1 : -1));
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

/** dragX 是「已经露出来的宽度」（>= 0），不是带符号的位移；模板再按 dir 换算 */
const dragX = ref<number | null>(null);
let pid = -1;
let startX = 0;
let startY = 0;
let startReveal = 0;
let axis: 'x' | 'y' | null = null;
/** 在这之前到达的 click 都不该触发内容本身（拖动/刚收起别行的那一下） */
let swallowUntil = 0;

watch(dir, () => {
  dragX.value = null;
});

/**
 * 和 MobileShell 的边缘侧滑起手区一致（40px）：屏幕最外这一圈里按下的横向拖动
 * 交给页面返回（嵌套文件夹里行铺满整屏时，从边缘侧滑才退得回上一级）。
 */
const BACK_EDGE = 40;

function onDown(e: PointerEvent): void {
  if (props.disabled || !props.actions.length) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  // 圈内起手：行不接管这次拖动，让给边缘侧滑返回；点按（不移动）仍正常触发 click
  const edge = prefs.lefty ? window.innerWidth - e.clientX : e.clientX;
  if (edge <= BACK_EDGE) return;
  if (activeSwipeId.value && activeSwipeId.value !== props.id) {
    activeSwipeId.value = null;
    swallowUntil = performance.now() + 400;
  }
  pid = e.pointerId;
  startX = e.clientX;
  startY = e.clientY;
  startReveal = open.value ? width.value : 0;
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
  // 往露出方向拖的距离：右手是向左（dx 为负）× -1，左手是向右（dx 为正）× 1
  let next = startReveal + dx * dir.value;
  if (next < 0) next = 0;
  const limit = Math.max(width.value + 48, (root.value?.clientWidth ?? 390) * 0.75);
  if (next > limit) next = limit;
  dragX.value = next;
}

function onUp(e: PointerEvent): void {
  if (pid !== e.pointerId) return;
  pid = -1;
  if (axis === 'x') {
    const reveal = dragX.value ?? 0;
    dragX.value = null;
    swallowUntil = performance.now() + 400;
    if (props.fullSwipe && reveal >= fullThreshold()) {
      const target = props.actions.find((a) => a.danger) ?? props.actions[props.actions.length - 1];
      activeSwipeId.value = null;
      if (target) {
        haptic(8);
        emit('action', target.key);
      }
    } else if (reveal >= width.value * 0.35) {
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

const offset = computed(() => {
  const reveal = dragX.value ?? (open.value ? width.value : 0);
  return reveal * dir.value;
});
</script>

<template>
  <div
    ref="root"
    class="m-swipe"
    :class="{ 'is-open': open, 'is-lefty': prefs.lefty }"
    :style="{ '--swipe-w': width + 'px' }"
  >
    <div v-show="open || dragX !== null" class="m-swipe-actions">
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
