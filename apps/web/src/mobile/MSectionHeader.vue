<script setup lang="ts">
/** 分组标题（子文件夹 N / 笔记 N），空组由父级隐藏 */
defineProps<{ label: string; count: number }>();
</script>

<template>
  <div class="m-section-head">
    <span class="label">{{ label }}</span>
    <span class="count">{{ count }}</span>
  </div>
</template>

<style scoped>
.m-section-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 14px 4px 6px;
  font-size: 13px;
  font-weight: 650;
  letter-spacing: 0.04em;
  color: var(--text-2);
}
.count {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  opacity: 0.75;
}
</style>
