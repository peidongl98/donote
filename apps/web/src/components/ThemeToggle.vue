<script setup lang="ts">
import { computed } from 'vue';
import { useThemeStore } from '@/stores/theme';
import UiIcon from '@/components/UiIcon.vue';

const theme = useThemeStore();
const label = computed(() => (theme.theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'));
</script>

<template>
  <button class="toggle glass" :aria-label="label" :title="label" @click="theme.toggle()">
    <UiIcon :name="theme.theme === 'dark' ? 'sun' : 'moon'" :size="18" :stroke="1.7" />
  </button>
</template>

<style scoped>
.toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill);
  color: var(--text-2);
  transition:
    color var(--dur) var(--ease-smooth),
    transform var(--dur) var(--ease-spring);
}

.toggle:hover {
  color: var(--text);
}

.toggle:active {
  transform: scale(0.94);
}
</style>
