<script setup lang="ts">
/**
 * 带单行输入框的底部抽屉：重命名、新建文件夹都用它。
 * 不用系统 prompt()：ArkWeb / Tauri WebView 里那个框又小又不跟主题。
 */
import { nextTick, ref, watch } from 'vue';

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

watch(
  () => props.open,
  async (open) => {
    if (!open) return;
    value.value = props.initial;
    await nextTick();
    setTimeout(() => {
      input.value?.focus();
      input.value?.select();
    }, 80);
  },
);

function submit(): void {
  const text = value.value.trim();
  if (!text) return;
  emit('submit', text);
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="m-mask" @click.self="emit('close')">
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
  </Teleport>
</template>
