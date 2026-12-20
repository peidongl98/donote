<script setup lang="ts">
/**
 * 图片灯箱（MNote 阅读页 / MEdit 编辑页共用）。
 *
 * 全屏圆角遮罩：双击 / 双指缩放（1×–4×）、放大后单指拖动查看、未放大时左右滑切换本篇其它图片、
 * 下滑或点遮罩 / 关闭按钮收起；返回键由页面在 back handler 链里先关它（见 MNote / MEdit）。
 * 只动 transform / opacity，`prefers-reduced-motion` 下关缩放与入场动效。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import MIcon from './MIcon.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    images: string[];
    index: number;
    alt?: string;
  }>(),
  { alt: '' },
);

const emit = defineEmits<{ close: []; 'update:index': [index: number] }>();

const stage = ref<HTMLElement | null>(null);
const scale = ref(1);
const panX = ref(0);
const panY = ref(0);
const animating = ref(false);

const total = computed(() => props.images.length);
const current = computed(() => props.images[Math.max(0, Math.min(total.value - 1, props.index))] ?? '');
const hasPrev = computed(() => props.index > 0);
const hasNext = computed(() => props.index < total.value - 1);
const zoomed = computed(() => scale.value > 1.01);
const zoomLabel = computed(() => (zoomed.value ? '还原' : '放大'));
const imgStyle = computed(() => ({
  transform: `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${scale.value})`,
}));

function resetView(): void {
  scale.value = 1;
  panX.value = 0;
  panY.value = 0;
  animating.value = false;
  lastTapAt = 0;
}

function clampPan(): void {
  const rect = stage.value?.getBoundingClientRect();
  if (!rect) return;
  const maxX = Math.max(0, (rect.width * (scale.value - 1)) / 2);
  const maxY = Math.max(0, (rect.height * (scale.value - 1)) / 2);
  panX.value = Math.min(maxX, Math.max(-maxX, panX.value));
  panY.value = Math.min(maxY, Math.max(-maxY, panY.value));
}

function setScale(next: number, animate = false): void {
  animating.value = animate;
  scale.value = Math.min(4, Math.max(1, next));
  if (scale.value <= 1.01) {
    panX.value = 0;
    panY.value = 0;
  } else {
    clampPan();
  }
}

function toggleZoom(): void {
  if (zoomed.value) setScale(1, true);
  else setScale(2, true);
}

/* ------------------------------ 指针手势 ------------------------------ */

const pointers = new Map<number, { x: number; y: number }>();
let mode: 'idle' | 'pan' | 'swipe' | 'pinch' = 'idle';
let startX = 0;
let startY = 0;
let startPanX = 0;
let startPanY = 0;
let pinchBase = 1;
let pinchScale = 1;
let downAt = 0;
let moved = false;
/** 按下时是否落在遮罩空白处（图片 / 按钮上不算）；pointer capture 会把 click 重定向到 stage，不能用 @click.self */
let backdropDown = false;
let lastTapAt = 0;
let lastTapX = 0;
let lastTapY = 0;

function onDown(e: PointerEvent): void {
  if (!props.open) return;
  try {
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  } catch {
    /* 老 WebView 不支持捕获也能靠冒泡收到 move */
  }
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  animating.value = false;
  if (pointers.size === 1) {
    backdropDown = e.target === e.currentTarget;
    startX = e.clientX;
    startY = e.clientY;
    startPanX = panX.value;
    startPanY = panY.value;
    downAt = performance.now();
    moved = false;
    mode = zoomed.value ? 'pan' : 'swipe';
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchBase = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    pinchScale = scale.value;
    mode = 'pinch';
    lastTapAt = 0; // 双指缩放不算双击的前半拍
  }
}

function onMove(e: PointerEvent): void {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    setScale(pinchScale * (dist / pinchBase));
    moved = true;
    return;
  }
  if (mode === 'pan') {
    panX.value = startPanX + (e.clientX - startX);
    panY.value = startPanY + (e.clientY - startY);
    clampPan();
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 6) moved = true;
  } else if (mode === 'swipe') {
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) moved = true;
  }
}

function onUp(e: PointerEvent): void {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (mode === 'pinch') {
    if (pointers.size === 0) mode = 'idle';
    return;
  }
  if (mode === 'swipe') {
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      if (dx < 0 && hasNext.value) emit('update:index', props.index + 1);
      else if (dx > 0 && hasPrev.value) emit('update:index', props.index - 1);
      mode = 'idle';
      return;
    }
    if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.3) {
      mode = 'idle';
      emit('close');
      return;
    }
  }
  /*
   * 双击（触屏两次轻点 / 鼠标双击都只走这一条路）：两次 pointerup 间隔 < 300ms、位置相近 → 切 1× / 2×。
   * - 不放在 mode==='swipe' 分支里：放大后是 pan 模式，同样要能双击还原；
   * - 模板不再挂 @dblclick —— 触屏双击浏览器还会补发原生 dblclick，两条路径各 toggle 一次会互相抵消。
   */
  if (e.type === 'pointerup' && !moved && performance.now() - downAt < 280) {
    const now = performance.now();
    if (now - lastTapAt < 300 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 40) {
      toggleZoom();
      lastTapAt = 0;
    } else {
      lastTapAt = now;
      lastTapX = e.clientX;
      lastTapY = e.clientY;
    }
  }
  // 点遮罩空白处（未拖动、未放大）→ 关闭
  if (mode === 'swipe' && e.type === 'pointerup' && backdropDown && !moved) {
    mode = 'idle';
    emit('close');
    return;
  }
  if (pointers.size === 0) mode = 'idle';
}

function onCancel(e: PointerEvent): void {
  pointers.delete(e.pointerId);
  if (pointers.size === 0) mode = 'idle';
}

function onKey(e: KeyboardEvent): void {
  if (!props.open) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    emit('close');
  } else if (e.key === 'ArrowLeft' && hasPrev.value) {
    emit('update:index', props.index - 1);
  } else if (e.key === 'ArrowRight' && hasNext.value) {
    emit('update:index', props.index + 1);
  }
}

watch(
  () => props.index,
  () => resetView(),
);
watch(
  () => props.open,
  (open) => {
    if (open) {
      resetView();
      window.addEventListener('keydown', onKey);
    } else {
      window.removeEventListener('keydown', onKey);
      pointers.clear();
      mode = 'idle';
      resetView();
    }
  },
);

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="m-lb">
      <div v-if="open" class="m-lightbox" role="dialog" aria-modal="true" aria-label="图片预览">
        <div class="m-lb-top">
          <span class="m-lb-count">{{ current ? `${Math.min(index + 1, total)} / ${total}` : '' }}</span>
          <button type="button" class="m-lb-icon m-lb-close" aria-label="关闭图片预览" @click="emit('close')">
            <MIcon name="close" :size="22" />
          </button>
        </div>

        <div
          ref="stage"
          class="m-lb-stage"
          :class="{ 'is-zoomed': zoomed }"
          @pointerdown="onDown"
          @pointermove="onMove"
          @pointerup="onUp"
          @pointercancel="onCancel"
        >
          <img
            :key="current"
            class="m-lb-img"
            :class="{ 'is-animating': animating }"
            :src="current"
            :alt="alt || '图片'"
            :style="imgStyle"
            draggable="false"
          />
        </div>

        <div class="m-lb-bar">
          <button
            type="button"
            class="m-lb-icon m-lb-prev"
            aria-label="上一张图片"
            :disabled="!hasPrev"
            @click="emit('update:index', index - 1)"
          >
            <MIcon name="chevron" :size="20" style="transform: rotate(180deg)" />
          </button>
          <button
            type="button"
            class="m-lb-zoom"
            :aria-label="zoomed ? '还原缩放' : '放大图片'"
            :aria-pressed="zoomed"
            @click="toggleZoom"
          >
            {{ zoomLabel }}
          </button>
          <button
            type="button"
            class="m-lb-icon m-lb-next"
            aria-label="下一张图片"
            :disabled="!hasNext"
            @click="emit('update:index', index + 1)"
          >
            <MIcon name="chevron" :size="20" />
          </button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.m-lightbox {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  flex-direction: column;
  background: var(--m-lightbox-bg);
  color: var(--m-lightbox-fg);
  touch-action: none;
}
.m-lb-top {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: calc(10px + var(--safe-top, 0px)) 14px 8px;
}
.m-lb-count {
  padding: 6px 12px;
  border-radius: var(--r-pill, 999px);
  background: var(--m-lightbox-btn);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.m-lb-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-pill, 999px);
  background: var(--m-lightbox-btn);
  color: var(--m-lightbox-fg);
  transition:
    transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease),
    opacity var(--m-dur-1, 140ms) var(--m-ease-out, ease);
}
.m-lb-icon:active {
  transform: scale(0.94);
}
.m-lb-icon:disabled {
  opacity: 0.32;
  transform: none;
}
.m-lb-stage {
  position: relative;
  z-index: 1;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  touch-action: none;
  cursor: zoom-in;
}
.m-lb-stage.is-zoomed {
  cursor: grab;
}
.m-lb-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: var(--r-md, 16px);
  user-select: none;
  -webkit-user-drag: none;
  touch-action: none;
  will-change: transform;
}
.m-lb-img.is-animating {
  transition: transform 220ms var(--m-ease-out, ease-out);
}
.m-lb-bar {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 10px 14px calc(12px + var(--safe-bottom, 0px));
}
.m-lb-zoom {
  height: 40px;
  min-width: 72px;
  padding: 0 18px;
  border-radius: var(--r-pill, 999px);
  background: var(--m-lightbox-btn-strong);
  color: var(--m-lightbox-fg);
  font-size: 14px;
  font-weight: 600;
  transition: transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease);
}
.m-lb-zoom:active {
  transform: scale(0.96);
}

.m-lb-enter-active,
.m-lb-leave-active {
  transition: opacity 200ms var(--m-ease-out, ease-out);
}
.m-lb-enter-active .m-lb-img {
  animation: m-lb-in 260ms var(--m-ease-out, ease-out) both;
}
.m-lb-leave-active .m-lb-img {
  transition: transform 200ms var(--m-ease-out, ease-out);
  transform: scale(0.94);
}
.m-lb-enter-from,
.m-lb-leave-to {
  opacity: 0;
}
@keyframes m-lb-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .m-lb-enter-active,
  .m-lb-leave-active,
  .m-lb-img.is-animating,
  .m-lb-icon,
  .m-lb-zoom {
    transition: none !important;
  }
  .m-lb-enter-active .m-lb-img,
  .m-lb-leave-active .m-lb-img {
    animation: none;
    transition: none;
  }
}
</style>
