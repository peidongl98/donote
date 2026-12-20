<script setup lang="ts">
/**
 * 图片灯箱（0.4.29）：点正文里的图片全屏查看，滚轮/按钮缩放，←/→ 切换本篇图片，Esc 关闭。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { closeImageLightbox, lightboxState, stepImageLightbox } from '@/utils/lightbox';
import UiIcon from '@/components/UiIcon.vue';

const zoom = ref(1);
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;

const current = computed(() => lightboxState.images[lightboxState.index] ?? '');
const count = computed(() => lightboxState.images.length);
const hasMultiple = computed(() => count.value > 1);

function reset(): void {
  zoom.value = 1;
}

function zoomBy(delta: number): void {
  zoom.value = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round((zoom.value + delta) * 100) / 100));
}

function onWheel(e: WheelEvent): void {
  if (!lightboxState.open) return;
  e.preventDefault();
  zoomBy(e.deltaY < 0 ? 0.2 : -0.2);
}

function onKey(e: KeyboardEvent): void {
  if (!lightboxState.open) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeImageLightbox();
    return;
  }
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    e.stopPropagation();
    reset();
    stepImageLightbox(-1);
    return;
  }
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    e.stopPropagation();
    reset();
    stepImageLightbox(1);
    return;
  }
  if (e.key === '+' || e.key === '=') {
    e.preventDefault();
    zoomBy(0.25);
    return;
  }
  if (e.key === '-') {
    e.preventDefault();
    zoomBy(-0.25);
  }
}

function step(delta: number): void {
  reset();
  stepImageLightbox(delta);
}

watch(
  () => lightboxState.open,
  (open) => {
    if (open) {
      reset();
      window.addEventListener('keydown', onKey, true);
    } else {
      window.removeEventListener('keydown', onKey, true);
    }
  },
);
onBeforeUnmount(() => window.removeEventListener('keydown', onKey, true));
</script>

<template>
  <Teleport to="body">
    <Transition name="lightbox">
      <div
        v-if="lightboxState.open"
        class="lightbox-mask"
        role="dialog"
        aria-modal="true"
        aria-label="图片查看"
        @click.self="closeImageLightbox()"
        @wheel.prevent="onWheel"
      >
        <header class="lb-bar" @click.stop>
          <span class="lb-count">{{ lightboxState.index + 1 }} / {{ count }}</span>
          <span class="lb-zoom">{{ Math.round(zoom * 100) }}%</span>
          <span class="lb-spacer" />
          <button type="button" class="lb-btn" aria-label="缩小" title="缩小 (-)" @click="zoomBy(-0.25)">
            <UiIcon name="minus" :size="18" />
          </button>
          <button type="button" class="lb-btn" aria-label="放大" title="放大 (+)" @click="zoomBy(0.25)">
            <UiIcon name="plus" :size="18" />
          </button>
          <button type="button" class="lb-btn" aria-label="原始大小" title="原始大小" @click="reset">1:1</button>
          <button type="button" class="lb-btn" aria-label="关闭" title="关闭 (Esc)" @click="closeImageLightbox()">
            <UiIcon name="close" :size="18" />
          </button>
        </header>

        <button
          v-if="hasMultiple"
          type="button"
          class="lb-nav is-prev"
          aria-label="上一张"
          @click.stop="step(-1)"
        >
          <UiIcon name="chevron" :size="24" class="flip" />
        </button>

        <div class="lb-stage" @click.self="closeImageLightbox()">
          <img
            :key="current"
            class="lb-img"
            :src="current"
            :alt="`图片 ${lightboxState.index + 1}`"
            :style="{ transform: `scale(${zoom})` }"
            draggable="false"
          />
        </div>

        <button
          v-if="hasMultiple"
          type="button"
          class="lb-nav is-next"
          aria-label="下一张"
          @click.stop="step(1)"
        >
          <UiIcon name="chevron" :size="24" />
        </button>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.lightbox-mask {
  position: fixed;
  inset: 0;
  z-index: 45;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay-bg);
  backdrop-filter: blur(8px);
}

.lb-bar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 16px;
  color: var(--on-accent);
  background: linear-gradient(to bottom, var(--overlay-bg), transparent);
  z-index: 2;
}

.lb-count,
.lb-zoom {
  font-size: var(--fs-sm);
  font-variant-numeric: tabular-nums;
  opacity: 0.9;
}

.lb-zoom {
  opacity: 0.65;
}

.lb-spacer {
  flex: 1 1 auto;
}

.lb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 34px;
  padding: 0 8px;
  border-radius: var(--r-pill);
  color: var(--on-accent);
  font-size: var(--fs-xs);
  background: var(--hover-bg);
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.lb-btn:hover {
  background: var(--active-bg);
}

.lb-stage {
  max-width: 92vw;
  max-height: 86vh;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 48px 48px 24px;
}

.lb-img {
  max-width: min(88vw, 1400px);
  max-height: 82vh;
  border-radius: var(--r-sm);
  box-shadow: var(--shadow-3);
  transition: transform var(--dur-fast) var(--ease-smooth);
  user-select: none;
  background: var(--surface);
}

.lb-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-pill);
  color: var(--on-accent);
  background: var(--hover-bg);
  transition: background-color var(--dur-fast) var(--ease-smooth);
  z-index: 2;
}

.lb-nav:hover {
  background: var(--active-bg);
}

.lb-nav.is-prev {
  left: 16px;
}

.lb-nav.is-next {
  right: 16px;
}

.lb-nav .flip {
  transform: rotate(180deg);
}

.lightbox-enter-active,
.lightbox-leave-active {
  transition: opacity var(--dur) var(--ease-smooth);
}

.lightbox-enter-active .lb-img,
.lightbox-leave-active .lb-img {
  transition: transform var(--dur) var(--ease-smooth);
}

.lightbox-enter-from,
.lightbox-leave-to {
  opacity: 0;
}

.lightbox-enter-from .lb-img,
.lightbox-leave-to .lb-img {
  transform: scale(0.94) !important;
}

@media (prefers-reduced-motion: reduce) {
  .lightbox-enter-active,
  .lightbox-leave-active,
  .lightbox-enter-active .lb-img,
  .lightbox-leave-active .lb-img,
  .lb-img {
    transition: none;
  }
}
</style>
