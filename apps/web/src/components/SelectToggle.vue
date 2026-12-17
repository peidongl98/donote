<script setup lang="ts">
/**
 * 顶栏的「选择 / 完成」。
 *
 * 桌面端进入多选的唯一明确入口。以前只能靠「鼠标划过卡片时冒出来的小勾选框」，
 * 或者 Ctrl+A / Delete 这些快捷键 —— 没有鼠标的人、或者没发现勾选框的人，
 * 根本不知道有批量操作这回事。
 *
 * 三个视图（全部笔记、文件夹详情、文件夹页）用同一个组件，状态由 selection store 持有，
 * 所以这里只负责显示与下发两个动作。
 */
defineProps<{ selecting: boolean }>();
const emit = defineEmits<{ start: []; exit: [] }>();
</script>

<template>
  <button
    v-if="!selecting"
    type="button"
    class="select-btn"
    title="进入多选（也可以 Ctrl/⌘ 点卡片、或右键选「选择」）"
    @click="emit('start')"
  >
    选择
  </button>
  <button
    v-else
    type="button"
    class="select-btn is-active"
    title="退出多选（Esc）"
    @click="emit('exit')"
  >
    完成
  </button>
</template>

<style scoped>
.select-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 38px;
  padding: 0 14px;
  border-radius: var(--r-sm);
  font-size: var(--fs-base);
  font-weight: 540;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  transition:
    background-color var(--dur-fast) var(--ease-smooth),
    border-color var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth);
}

.select-btn:hover {
  border-color: var(--accent-ring);
}

/* 多选中：按钮转成「完成」，用强调色边框表明现在处于一种模式里 */
.select-btn.is-active {
  color: var(--accent);
  border-color: var(--accent-ring);
  background: var(--accent-soft);
}
</style>
