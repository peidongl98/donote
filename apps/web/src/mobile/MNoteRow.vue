<script setup lang="ts">
/**
 * 笔记列表行（移动端，列表页 / 文件夹页 / 搜索页共用）。
 *
 * 点按打开；长按弹出操作菜单；左滑露出「删除」（划到底直接删，进回收站，可恢复）。
 * 多选态下点按切换勾选，左滑和长按都停用 —— 与 Material 的 selection 态一致。
 */
import { computed } from 'vue';
import type { NoteSummaryDTO } from '@donote/shared';
import MSwipeRow, { type SwipeAction } from './MSwipeRow.vue';
import { createLongPress } from './gestures';

const props = withDefaults(
  defineProps<{
    note: NoteSummaryDTO;
    selecting?: boolean;
    picked?: boolean;
    /** 是否显示日期 / 所属文件夹那一行（全部笔记页显示，文件夹与搜索页不显示） */
    meta?: boolean;
    folderLabel?: string;
    swipe?: boolean;
  }>(),
  { selecting: false, picked: false, meta: false, folderLabel: '', swipe: true },
);

const emit = defineEmits<{
  open: [note: NoteSummaryDTO];
  toggle: [note: NoteSummaryDTO];
  menu: [note: NoteSummaryDTO];
  remove: [note: NoteSummaryDTO];
}>();

const swipeActions: SwipeAction[] = [{ key: 'delete', label: '删除', danger: true }];

const press = createLongPress(() => {
  if (!props.selecting) emit('menu', props.note);
});

function onClick(): void {
  if (press.swallow()) return;
  if (props.selecting) emit('toggle', props.note);
  else emit('open', props.note);
}

function onSwipe(key: string): void {
  if (key === 'delete') emit('remove', props.note);
}

/** 摘要开头的 Markdown 记号（#、>、-）直接显示像乱码，只做展示层清理 */
function clean(text: string): string {
  return text
    .replace(/^[\s>#*\-+`]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const dateText = computed(() =>
  props.note.updated_at ? new Date(props.note.updated_at).toLocaleDateString('zh-CN') : '',
);
const folderText = computed(() => props.folderLabel || props.note.path_label || '');
</script>

<template>
  <MSwipeRow :id="note.id" :actions="swipeActions" :disabled="selecting || !swipe" @action="onSwipe">
    <button
      type="button"
      class="m-row m-note-row"
      :class="{ 'is-select': selecting, 'is-picked': picked }"
      @click="onClick"
      @pointerdown="press.down"
    >
      <span v-if="selecting" class="m-check" :class="{ on: picked }" aria-hidden="true" />
      <span class="m-row-main">
        <span class="m-note-head">
          <span class="m-row-title">{{ note.title || '无标题笔记' }}</span>
          <span v-if="meta && dateText" class="m-row-date">{{ dateText }}</span>
        </span>
        <span v-if="note.excerpt" class="m-row-sub">{{ clean(note.excerpt) }}</span>
        <span v-if="meta && folderText" class="m-row-folder">{{ folderText }}</span>
      </span>
    </button>
  </MSwipeRow>
</template>

<style scoped>
.m-note-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
}
.m-row-main {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
}
.m-note-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.m-note-head .m-row-title {
  flex: 1 1 auto;
  min-width: 0;
}
.m-row-date {
  flex: none;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
  opacity: 0.8;
}
.m-row-sub {
  display: -webkit-box;
  margin-top: 4px;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.m-row-folder {
  display: inline-block;
  margin-top: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--accent);
  background: var(--accent-soft);
}
</style>
