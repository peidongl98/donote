<script setup lang="ts">
/** 桌面首屏骨架（.sk-block）：与最终卡片/行同形，避免加载跳版 */
withDefaults(
  defineProps<{
    kind?: 'cards' | 'rows' | 'editor';
    count?: number;
  }>(),
  { kind: 'cards', count: 4 },
);
</script>

<template>
  <div class="desk-sk" :class="`is-${kind}`" aria-label="加载中" aria-busy="true">
    <template v-if="kind === 'editor'">
      <div class="sk-block sk-title" />
      <div class="sk-block sk-line w90" />
      <div class="sk-block sk-line w100" />
      <div class="sk-block sk-line w75" />
      <div class="sk-block sk-line w95" />
      <div class="sk-block sk-line w60" />
    </template>
    <template v-else>
      <div v-for="i in count" :key="i" class="sk-card" :class="{ 'is-row': kind === 'rows' }">
        <div class="sk-row-top">
          <div class="sk-block sk-line w40" />
          <div class="sk-block sk-pill" />
        </div>
        <div class="sk-block sk-line w90" />
        <div v-if="kind === 'cards'" class="sk-block sk-line w65" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.desk-sk {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
}

.sk-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: var(--sp-2);
  border-radius: var(--r-lg);
  background: var(--surface);
  border: 1px solid var(--surface-border);
}

.sk-card.is-row {
  padding: 14px var(--sp-2);
}

.sk-row-top {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}

.sk-line {
  height: 13px;
}

.sk-title {
  height: 30px;
  width: 52%;
  margin-bottom: var(--sp-1);
}

.sk-pill {
  height: 13px;
  width: 64px;
  margin-left: auto;
}

.w40 { width: 40%; }
.w60 { width: 60%; }
.w65 { width: 65%; }
.w75 { width: 75%; }
.w90 { width: 90%; }
.w95 { width: 95%; }
.w100 { width: 100%; }
</style>
