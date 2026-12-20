<script setup lang="ts">
/**
 * 阅读设置面板（0.4.29）：字号 / 行距 / 正文字体 / 页宽。
 * - 编辑页：以玻璃 modal 弹出（默认）
 * - 设置页：inline 直接铺在卡片里
 */
import { computed, onBeforeUnmount, watch } from 'vue';
import UiIcon from '@/components/UiIcon.vue';
import type { ReaderFontFamily, ReaderFontSize, ReaderLineHeight, ReaderPrefs } from '@/services/reader-prefs';

const props = withDefaults(
  defineProps<{
    open?: boolean;
    inline?: boolean;
    prefs: ReaderPrefs;
    /** 当前正文框宽度（px）；null = 默认满宽 */
    width?: number | null;
  }>(),
  { open: true, inline: false, width: null },
);
const emit = defineEmits<{
  'update:prefs': [prefs: ReaderPrefs];
  'update:width': [width: number | null];
  close: [];
}>();

const SIZE_OPTIONS: Array<{ id: ReaderFontSize; label: string }> = [
  { id: 's', label: '小' },
  { id: 'm', label: '标准' },
  { id: 'l', label: '大' },
];
const LH_OPTIONS: Array<{ id: ReaderLineHeight; label: string }> = [
  { id: 'tight', label: '紧凑' },
  { id: 'normal', label: '标准' },
  { id: 'loose', label: '宽松' },
];
const FONT_OPTIONS: Array<{ id: ReaderFontFamily; label: string }> = [
  { id: 'sans', label: '系统' },
  { id: 'serif', label: '衬线' },
];
const WIDTH_OPTIONS: Array<{ id: number | null; label: string }> = [
  { id: null, label: '默认' },
  { id: 720, label: '舒适' },
  { id: 840, label: '标准' },
  { id: 980, label: '宽' },
];

function pick<K extends keyof ReaderPrefs>(key: K, value: ReaderPrefs[K]): void {
  if (props.prefs[key] === value) return;
  emit('update:prefs', { ...props.prefs, [key]: value });
}

const widthNow = computed(() => props.width ?? null);

function onKey(e: KeyboardEvent): void {
  if (props.inline || !props.open) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}

watch(
  () => [props.open, props.inline] as const,
  ([open, inline]) => {
    if (open && !inline) window.addEventListener('keydown', onKey, true);
    else window.removeEventListener('keydown', onKey, true);
  },
);
onBeforeUnmount(() => window.removeEventListener('keydown', onKey, true));
</script>

<template>
  <Teleport to="body" :disabled="inline">
    <Transition :name="inline ? '' : 'reader-panel'">
      <div
        v-if="inline || open"
        :class="inline ? 'reader-inline' : 'reader-mask'"
        @click.self="emit('close')"
      >
        <section
          class="reader-panel glass"
          :class="{ 'is-inline': inline }"
          :role="inline ? 'group' : 'dialog'"
          :aria-modal="inline ? undefined : 'true'"
          aria-label="阅读设置"
          @keydown="onKey"
        >
          <header v-if="!inline" class="rp-head">
            <div class="rp-title">
              <UiIcon name="eye" :size="18" />
              <h2>阅读设置</h2>
            </div>
            <button type="button" class="rp-close" aria-label="关闭" @click="emit('close')">
              <UiIcon name="close" :size="17" />
            </button>
          </header>

          <div class="rp-row">
            <span class="rp-label">字号</span>
            <div class="rp-seg" role="group" aria-label="字号">
              <button
                v-for="opt in SIZE_OPTIONS"
                :key="opt.id"
                type="button"
                class="rp-seg-btn"
                :class="{ 'is-on': prefs.fontSize === opt.id }"
                :aria-pressed="prefs.fontSize === opt.id"
                @click="pick('fontSize', opt.id)"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>

          <div class="rp-row">
            <span class="rp-label">行距</span>
            <div class="rp-seg" role="group" aria-label="行距">
              <button
                v-for="opt in LH_OPTIONS"
                :key="opt.id"
                type="button"
                class="rp-seg-btn"
                :class="{ 'is-on': prefs.lineHeight === opt.id }"
                :aria-pressed="prefs.lineHeight === opt.id"
                @click="pick('lineHeight', opt.id)"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>

          <div class="rp-row">
            <span class="rp-label">正文字体</span>
            <div class="rp-seg" role="group" aria-label="正文字体">
              <button
                v-for="opt in FONT_OPTIONS"
                :key="opt.id"
                type="button"
                class="rp-seg-btn"
                :class="{ 'is-on': prefs.fontFamily === opt.id }"
                :aria-pressed="prefs.fontFamily === opt.id"
                @click="pick('fontFamily', opt.id)"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>

          <div class="rp-row">
            <span class="rp-label">页宽</span>
            <div class="rp-seg" role="group" aria-label="页宽">
              <button
                v-for="opt in WIDTH_OPTIONS"
                :key="String(opt.id)"
                type="button"
                class="rp-seg-btn"
                :class="{ 'is-on': widthNow === opt.id }"
                :aria-pressed="widthNow === opt.id"
                @click="emit('update:width', opt.id)"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>

          <p v-if="!inline" class="rp-hint">
            设置只保存在这台设备，编辑与阅读共用；页宽也可以按住 Ctrl 拖动正文边缘调整。
          </p>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.reader-mask {
  position: fixed;
  inset: 0;
  z-index: 34;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--sp-2);
  padding-left: calc(var(--sp-2) + var(--content-offset));
  background: var(--overlay-bg);
}

.reader-panel {
  width: min(430px, 100%);
  padding: var(--sp-2);
  border-radius: var(--r-xl);
  background: var(--glass-bg);
  box-shadow: var(--shadow-3);
}

.reader-inline .reader-panel.is-inline {
  width: 100%;
  padding: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.rp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--sp-1);
}

.rp-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.rp-title h2 {
  font-size: var(--fs-md);
  font-weight: 650;
}

.rp-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--r-pill);
  color: var(--text-2);
}

.rp-close:hover {
  background: var(--hover-bg);
  color: var(--text);
}

.rp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-1);
  padding: 8px 0;
}

.rp-row + .rp-row {
  border-top: 1px solid var(--divider);
}

.rp-label {
  flex: none;
  font-size: var(--fs-sm);
  color: var(--text-2);
}

.rp-seg {
  display: inline-flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  padding: 3px;
  border-radius: var(--r-pill);
  background: var(--surface-2);
}

.rp-seg-btn {
  height: 28px;
  padding: 0 12px;
  border-radius: var(--r-pill);
  font-size: var(--fs-xs);
  color: var(--text-2);
  transition:
    background-color var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth);
}

.rp-seg-btn:hover {
  color: var(--text);
  background: var(--hover-bg);
}

.rp-seg-btn.is-on {
  color: var(--on-accent);
  background: var(--accent);
}

.rp-hint {
  margin-top: var(--sp-1);
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--text-2);
}

.reader-panel-enter-active,
.reader-panel-leave-active {
  transition: opacity var(--dur) var(--ease-smooth);
}

.reader-panel-enter-active .reader-panel,
.reader-panel-leave-active .reader-panel {
  transition: transform var(--dur) var(--ease-smooth);
}

.reader-panel-enter-from,
.reader-panel-leave-to {
  opacity: 0;
}

.reader-panel-enter-from .reader-panel,
.reader-panel-leave-to .reader-panel {
  transform: translateY(8px) scale(0.98);
}

@media (prefers-reduced-motion: reduce) {
  .reader-panel-enter-active,
  .reader-panel-leave-active,
  .reader-panel-enter-active .reader-panel,
  .reader-panel-leave-active .reader-panel {
    transition: none;
  }
}
</style>
