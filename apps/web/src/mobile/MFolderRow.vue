<script setup lang="ts">
/**
 * 文件夹列表行（移动端）。
 *
 * 点按进入；长按弹文件夹操作菜单；左滑露出「重命名」「删除」。
 * 文件夹删除会带走里面的内容，所以不做划到底直接删（`:full-swipe="false"`），
 * 点「删除」也由菜单再确认一次。
 */
import type { FolderDTO } from '@donote/shared';
import MSwipeRow, { type SwipeAction } from './MSwipeRow.vue';
import { createLongPress } from './gestures';

export type FolderMenuMode = 'menu' | 'rename' | 'newSub' | 'move' | 'remove';

const props = withDefaults(
  defineProps<{
    folder: FolderDTO;
    /** 名称下方那行小字，例如「12 篇 · 2 个子文件夹」 */
    meta?: string;
    selecting?: boolean;
    picked?: boolean;
  }>(),
  { meta: '', selecting: false, picked: false },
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
</script>

<template>
  <MSwipeRow
    :id="'f:' + folder.id"
    :actions="swipeActions"
    :disabled="selecting"
    :full-swipe="false"
    @action="onSwipe"
  >
    <button type="button" class="m-row m-folder-row" :class="{ 'is-select': selecting }" @click="onClick" @pointerdown="press.down">
      <span v-if="selecting" class="m-check" :class="{ on: picked }" />
      <span class="glyph" aria-hidden="true">📁</span>
      <span class="m-row-main">
        <span class="m-row-title">{{ folder.name }}</span>
        <span v-if="meta" class="m-row-meta">{{ meta }}</span>
      </span>
      <span v-if="!selecting" class="chev" aria-hidden="true">›</span>
    </button>
  </MSwipeRow>
</template>

<style scoped>
.m-folder-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.m-row-main {
  flex: 1 1 auto;
  min-width: 0;
}

.glyph {
  flex: 0 0 auto;
  font-size: 20px;
  line-height: 1;
}

.chev {
  flex: 0 0 auto;
  color: var(--text-2);
  font-size: 22px;
  opacity: 0.5;
}
</style>
