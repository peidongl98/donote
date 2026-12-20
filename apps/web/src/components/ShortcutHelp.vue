<script setup lang="ts">
/** 快捷键总览（? / Ctrl+/ 打开，Esc 关闭）—— 玻璃 modal */
import { onBeforeUnmount, watch } from 'vue';
import UiIcon from '@/components/UiIcon.vue';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

interface Shortcut {
  keys: string[];
  desc: string;
}
const GROUPS: Array<{ title: string; icon: string; items: Shortcut[] }> = [
  {
    title: '多选',
    icon: 'selectAll',
    items: [
      { keys: ['Ctrl/⌘', '点击'], desc: '切换单条并进入多选' },
      { keys: ['Shift', '点击'], desc: '从锚点连选一段' },
      { keys: ['Shift', '↑/↓'], desc: '逐条扩选 / 收选' },
      { keys: ['Ctrl/⌘', 'A'], desc: '全选当前列表' },
      { keys: ['Esc'], desc: '退出多选 / 关闭弹层' },
    ],
  },
  {
    title: '剪贴板',
    icon: 'copy',
    items: [
      { keys: ['Ctrl/⌘', 'C'], desc: '复制编辑器选区 / 选中笔记' },
      { keys: ['Ctrl/⌘', 'X'], desc: '剪切编辑器选区 / 选中笔记' },
      { keys: ['Ctrl/⌘', 'V'], desc: '粘贴（多选笔记=副本或移动）' },
    ],
  },
  {
    title: '编辑',
    icon: 'edit',
    items: [
      { keys: ['Ctrl/⌘', 'Z'], desc: '撤销' },
      { keys: ['Ctrl/⌘', 'Shift', 'Z'], desc: '重做（也支持 Ctrl+Y）' },
      { keys: ['Ctrl/⌘', 'B'], desc: '加粗' },
      { keys: ['Ctrl/⌘', 'I'], desc: '斜体' },
      { keys: ['Ctrl/⌘', '/'], desc: '打开本快捷键总览' },
    ],
  },
  {
    title: '导航与通用',
    icon: 'keyboard',
    items: [
      { keys: ['Ctrl/⌘', 'K'], desc: '打开命令面板（也支持 Ctrl+P）' },
      { keys: ['Ctrl/⌘', 'F'], desc: '聚焦搜索框' },
      { keys: ['Ctrl/⌘', 'N'], desc: '新建笔记' },
      { keys: ['↑/↓ 或 J/K'], desc: '在列表中移动焦点' },
      { keys: ['Enter'], desc: '打开焦点项 / 弹层确认 / 补全选择' },
      { keys: ['F2'], desc: '重命名焦点项' },
      { keys: ['Delete'], desc: '删除焦点项（沿用确认流程）' },
      { keys: ['Alt', '←/→'], desc: '应用内后退 / 前进（鼠标侧键同样支持）' },
      { keys: ['Esc'], desc: '取消 / 关闭' },
      { keys: ['?'], desc: '打开快捷键总览' },
    ],
  },
  {
    title: '鼠标 / 触控',
    icon: 'move',
    items: [
      { keys: ['Ctrl/⌘', '拖动正文边缘'], desc: '调整正文框宽度' },
      { keys: ['右键'], desc: '打开笔记 / 文件夹菜单' },
      { keys: ['拖动侧栏节点'], desc: '移入文件夹或笔记' },
      { keys: ['左滑列表行（触屏）'], desc: '删除 / 恢复' },
    ],
  },
];

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    emit('close');
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) window.addEventListener('keydown', onKey);
    else window.removeEventListener('keydown', onKey);
  },
);
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <Teleport to="body">
    <Transition name="shortcut">
      <div v-if="open" class="shortcut-mask" @click.self="emit('close')">
        <section class="shortcut-panel glass" role="dialog" aria-modal="true" aria-label="快捷键总览">
          <header class="shortcut-head">
            <div class="shortcut-title">
              <UiIcon name="keyboard" :size="20" />
              <h2>快捷键总览</h2>
            </div>
            <button type="button" class="shortcut-close" aria-label="关闭" @click="emit('close')">
              <UiIcon name="close" :size="18" />
            </button>
          </header>
          <div class="shortcut-grid">
            <section v-for="group in GROUPS" :key="group.title" class="shortcut-group">
              <h3><UiIcon :name="group.icon" :size="15" />{{ group.title }}</h3>
              <div v-for="item in group.items" :key="`${group.title}-${item.desc}`" class="shortcut-row">
                <span class="shortcut-keys">
                  <template v-for="(key, i) in item.keys" :key="i">
                    <kbd>{{ key }}</kbd>
                    <span v-if="i < item.keys.length - 1" class="plus">+</span>
                  </template>
                </span>
                <span class="shortcut-desc">{{ item.desc }}</span>
              </div>
            </section>
          </div>
          <footer class="shortcut-foot">按 <kbd>Esc</kbd> 或点击空白处关闭</footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.shortcut-mask {
  position: fixed;
  inset: 0;
  z-index: 25;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--sp-2);
  padding-left: calc(var(--sp-2) + var(--content-offset));
  background: var(--overlay-bg);
}

.shortcut-panel {
  width: min(880px, 100%);
  max-height: min(82vh, 720px);
  overflow-y: auto;
  padding: var(--sp-3);
  border-radius: var(--r-xl);
  background: var(--glass-bg);
  box-shadow: var(--shadow-3);
}

.shortcut-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--sp-2);
}

.shortcut-title {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text);
}

.shortcut-title h2 {
  font-size: var(--fs-md);
  font-weight: 650;
}

.shortcut-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--r-pill);
  color: var(--text-2);
  transition: background-color var(--dur-fast) var(--ease-smooth), transform var(--dur-fast) var(--ease-spring);
}

.shortcut-close:hover {
  background: var(--accent-soft);
  color: var(--text);
}

.shortcut-close:active {
  transform: scale(0.94);
}

.shortcut-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
  gap: var(--sp-2);
}

.shortcut-group {
  padding: var(--sp-2);
  border-radius: var(--r-lg);
  background: var(--surface);
  border: 1px solid var(--surface-border);
}

.shortcut-group h3 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: var(--sp-1);
  font-size: var(--fs-sm);
  font-weight: 650;
  color: var(--text);
}

.shortcut-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-1);
  padding: 5px 0;
  font-size: var(--fs-xs);
}

.shortcut-keys {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  flex: none;
}

kbd {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  border-radius: var(--r-xs);
  background: var(--surface-2);
  border: 1px solid var(--surface-border);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text);
}

.plus {
  color: var(--text-2);
  font-size: 11px;
}

.shortcut-desc {
  color: var(--text-2);
  text-align: right;
}

.shortcut-foot {
  margin-top: var(--sp-2);
  text-align: center;
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.shortcut-enter-active,
.shortcut-leave-active {
  transition: opacity var(--dur) var(--ease-smooth);
}

.shortcut-enter-active .shortcut-panel,
.shortcut-leave-active .shortcut-panel {
  transition: transform var(--dur) var(--ease-spring);
}

.shortcut-enter-from,
.shortcut-leave-to {
  opacity: 0;
}

.shortcut-enter-from .shortcut-panel,
.shortcut-leave-to .shortcut-panel {
  transform: translateY(14px) scale(0.97);
}

@media (prefers-reduced-motion: reduce) {
  .shortcut-enter-active,
  .shortcut-leave-active,
  .shortcut-enter-active .shortcut-panel,
  .shortcut-leave-active .shortcut-panel {
    transition: none;
  }
}
</style>
