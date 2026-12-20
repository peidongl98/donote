<script setup lang="ts">
/**
 * 文件夹列表行（移动端）。
 *
 * 纯文件夹：色块文件夹图标 + 名称 + 「x 篇 · y 个子文件夹」+ 子文件夹预览 + chevron；
 * 点按进入文件夹，长按弹菜单，左滑露出「重命名 / 删除」。
 * （笔记行由 MNoteRow 负责；旧「页面行」概念已合并进统一笔记模型。）
 */
import { computed } from 'vue';
import type { FolderDTO } from '@donote/shared';
import MSwipeRow, { type SwipeAction } from './MSwipeRow.vue';
import { createLongPress } from './gestures';
import MIcon from './MIcon.vue';

export type FolderMenuMode = 'menu' | 'rename' | 'newSub' | 'move' | 'remove';

const props = withDefaults(
  defineProps<{
    folder: FolderDTO;
    /** 名称下方那行小字，例如「12 篇 · 2 个子文件夹」 */
    meta?: string;
    /** 前 3 个子文件夹名，用「 · 」连好（如 期末 · 教案 · +2） */
    preview?: string;
    selecting?: boolean;
    picked?: boolean;
  }>(),
  { meta: '', preview: '', selecting: false, picked: false },
);

const emit = defineEmits<{
  open: [folder: FolderDTO];
  toggle: [folder: FolderDTO];
  menu: [folder: FolderDTO, mode: FolderMenuMode];
}>();

const swipeActions: SwipeAction[] = [
  { key: 'rename', label: '重命名' },
  { key: 'delete', label: '删除', danger: true },
];

const press = createLongPress(() => {
  if (!props.selecting) emit('menu', props.folder, 'menu');
});

function onClick(): void {
  if (press.swallow()) return;
  if (props.selecting) emit('toggle', props.folder);
  else emit('open', props.folder);
}

function onSwipe(key: string): void {
  emit('menu', props.folder, key === 'rename' ? 'rename' : 'remove');
}

/**
 * 8 组低饱和色按路径稳定分配：同一个文件夹在哪一层都是同一个色块。
 * 具体颜色走 tokens.css 的 --folder-tone-N-bg / -fg（亮色浅底深字，暗色低透明度底 + 提亮前景）。
 */
const TONE_COUNT = 8;

const badge = computed(() => {
  let sum = 0;
  for (const ch of props.folder.id + props.folder.name) sum = (sum + ch.charCodeAt(0)) % 9973;
  const tone = (sum % TONE_COUNT) + 1;
  return { background: `var(--folder-tone-${tone}-bg)`, color: `var(--folder-tone-${tone}-fg)` };
});
</script>

<template>
  <MSwipeRow
    :id="'f:' + folder.id"
    :actions="swipeActions"
    :disabled="selecting"
    :full-swipe="false"
    @action="onSwipe"
  >
    <button
      type="button"
      class="m-row m-folder-row"
      :class="{ 'is-select': selecting, 'is-picked': picked }"
      @click="onClick"
      @pointerdown="press.down"
    >
      <span v-if="selecting" class="m-check" :class="{ on: picked }" aria-hidden="true" />
      <span class="folder-badge" :style="badge" aria-hidden="true">
        <MIcon name="folder" :size="21" />
      </span>
      <span class="m-row-main">
        <span class="m-row-title">{{ folder.name }}</span>
        <span v-if="meta" class="m-row-meta">{{ meta }}</span>
        <span v-if="preview" class="folder-preview">{{ preview }}</span>
      </span>
      <span v-if="!selecting" class="chev" aria-hidden="true">
        <MIcon name="chevron" :size="18" />
      </span>
    </button>
  </MSwipeRow>
</template>

<style scoped>
.m-folder-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 64px;
  width: 100%;
}
.m-row-main {
  flex: 1 1 auto;
  display: block;
  min-width: 0;
}
.folder-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--r-sm, 12px);
}
.m-row-meta {
  display: block;
  margin-top: 2px;
}
.folder-preview {
  display: block;
  margin-top: 2px;
  font-size: 13px;
  color: var(--text-2);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chev {
  flex: none;
  display: inline-flex;
  color: var(--text-2);
  opacity: 0.55;
}
</style>
