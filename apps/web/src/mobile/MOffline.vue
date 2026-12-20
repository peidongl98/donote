<script setup lang="ts">
/**
 * 离线占位（移动端阅读态 / 写作态共用）。
 *
 * 打开一篇本机没有副本的笔记、又恰好连不上网时，不显示空笔记也不直接弹回列表：
 * 给一个明确的状态 + 说明 + 「重试」（联网后原地重试）与「返回」。
 */
import MIcon from './MIcon.vue';

withDefaults(
  defineProps<{
    title?: string;
    description?: string;
    retrying?: boolean;
    retryLabel?: string;
  }>(),
  {
    title: '离线时打不开这篇笔记',
    description: '这篇笔记还没有下载到本机，连上网络后点「重试」就能打开。',
    retrying: false,
    retryLabel: '重试',
  },
);

const emit = defineEmits<{ retry: []; back: [] }>();
</script>

<template>
  <div class="m-offline" role="alert">
    <span class="m-offline-ico" aria-hidden="true">
      <MIcon name="offline" :size="30" />
    </span>
    <strong class="m-offline-title">{{ title }}</strong>
    <p class="m-offline-desc">{{ description }}</p>
    <div class="m-offline-actions">
      <button type="button" class="m-offline-retry" :disabled="retrying" @click="emit('retry')">
        {{ retrying ? '正在重试…' : retryLabel }}
      </button>
      <button type="button" class="m-offline-back" @click="emit('back')">返回</button>
    </div>
  </div>
</template>

<style scoped>
.m-offline {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 58dvh;
  padding: 40px 24px calc(32px + var(--safe-bottom, 0px));
  text-align: center;
  animation: m-offline-in var(--m-dur-2, 220ms) var(--m-ease-out, cubic-bezier(0.22, 1, 0.36, 1));
}

.m-offline-ico {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 64px;
  height: 64px;
  margin-bottom: 16px;
  border-radius: var(--r-lg, 20px);
  color: var(--text-2);
  background: color-mix(in srgb, var(--text) 6%, transparent);
}

.m-offline-title {
  display: block;
  font-size: 17px;
  font-weight: 650;
  line-height: 1.4;
  color: var(--text);
}

.m-offline-desc {
  max-width: 272px;
  margin-top: 8px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--text-2);
}

.m-offline-actions {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  width: min(220px, 100%);
  margin-top: 22px;
}

.m-offline-retry {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 46px;
  padding: 0 22px;
  border-radius: var(--r-md, 16px);
  font-size: 15px;
  font-weight: 600;
  color: var(--on-accent, #fff);
  background: var(--accent);
  transition:
    transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease),
    opacity var(--m-dur-1, 140ms) var(--m-ease-out, ease);
}
.m-offline-retry:active:not(:disabled) {
  transform: scale(0.96);
}
.m-offline-retry:disabled {
  opacity: 0.6;
}

.m-offline-back {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 44px;
  border-radius: var(--r-md, 16px);
  font-size: 15px;
  font-weight: 550;
  color: var(--text-2);
  transition: background-color var(--m-dur-1, 140ms) var(--m-ease-out, ease);
}
.m-offline-back:active {
  background: color-mix(in srgb, var(--text) 5%, transparent);
  color: var(--text);
}

@keyframes m-offline-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .m-offline {
    animation: none;
  }
  .m-offline-retry,
  .m-offline-back {
    transition: none;
  }
}
</style>
