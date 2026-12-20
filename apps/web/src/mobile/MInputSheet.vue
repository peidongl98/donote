<script setup lang="ts">
/**
 * 带单行输入框的底部抽屉：重命名、新建文件夹都用它。
 * 不用系统 prompt()：ArkWeb / Tauri WebView 里那个框又小又不跟主题。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { nativeIme, syncNativeIme } from './keyboard';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    placeholder?: string;
    initial?: string;
    confirmLabel?: string;
    maxlength?: number;
  }>(),
  { placeholder: '', initial: '', confirmLabel: '确定', maxlength: 60 },
);

const emit = defineEmits<{ submit: [value: string]; close: [] }>();

const value = ref('');
const input = ref<HTMLInputElement | null>(null);

/**
 * 软键盘避让：底部抽屉会被键盘整个盖住，把键盘高度垫到遮罩底部。
 * 两个来源取大者：
 *   - visualViewport 高度差（鸿蒙 ArkWeb / 浏览器，vv 会缩）；
 *   - 安卓壳原生 IME 高度（Tauri WebView 弹键盘时 vv 不缩，靠 MainActivity 推/拉，见 keyboard.ts）。
 */
const kb = ref(0);
function onViewport(): void {
  const vv = window.visualViewport;
  const vvKb = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
  kb.value = Math.max(vvKb, nativeIme.value);
}

watch(nativeIme, () => {
  if (props.open) onViewport();
});

watch(
  () => props.open,
  async (open) => {
    if (!open) {
      kb.value = 0;
      return;
    }
    value.value = props.initial;
    await nextTick();
    syncNativeIme();
    onViewport();
    setTimeout(() => {
      input.value?.focus();
      input.value?.select();
      // 键盘可能已经弹起（推过）或刚弹（下一次 insets 推送）；这里两端都补拉/重算一次
      syncNativeIme();
      onViewport();
    }, 80);
  },
);

onMounted(() => {
  syncNativeIme();
  onViewport();
  window.visualViewport?.addEventListener('resize', onViewport);
  window.visualViewport?.addEventListener('scroll', onViewport);
});

onBeforeUnmount(() => {
  window.visualViewport?.removeEventListener('resize', onViewport);
  window.visualViewport?.removeEventListener('scroll', onViewport);
});

function submit(): void {
  const text = value.value.trim();
  if (!text) return;
  emit('submit', text);
}
</script>

<template>
  <Teleport to="body">
    <Transition name="m-sheet-t">
      <div
        v-if="open"
        class="m-mask m-input-mask"
        :style="{ paddingBottom: kb ? `${kb}px` : undefined }"
        @click.self="emit('close')"
      >
        <div class="m-sheet" role="dialog" aria-modal="true">
          <div class="m-sheet-grip" />
          <h2>{{ title }}</h2>
          <form class="m-input-form" @submit.prevent="submit">
            <input
              ref="input"
              v-model="value"
              class="m-input"
              type="text"
              :placeholder="placeholder"
              :maxlength="maxlength"
              enterkeyhint="done"
            />
            <button type="submit" class="m-input-ok" :disabled="!value.trim()">{{ confirmLabel }}</button>
          </form>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 键盘升起时抽屉贴着键盘上沿，过渡跟键盘动画接近、不要跳 */
.m-input-mask {
  transition: padding-bottom 120ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .m-input-mask {
    transition: none;
  }
}
</style>
