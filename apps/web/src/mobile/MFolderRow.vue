<script setup lang="ts">
/**
 * 文件夹 / 页面列表行（移动端）。
 *
 * 桌面侧栏的口径：目录里有 index.md 时，这个目录本身是一个**页面**（笔记）——
 *   · 页面行：文档色块图标 + 标题 + 「页面 · N 个子项」，点按打开这篇 index.md 笔记；
 *     右侧单独的下钻按钮进入目录看它的子项（子页面 / 子文件夹 / 子笔记）；
 *   · 纯文件夹行（page_id 为空）：色块文件夹图标 + 名称 + 「x 篇 · y 个子文件夹」+ 子文件夹预览，
 *     点按进入文件夹。
 * 两种行都支持长按菜单、左滑「重命名 / 删除」与多选。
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
    /** 名称下方那行小字，例如「12 篇 · 2 个子文件夹」或「页面 · 3 个子项」 */
    meta?: string;
    /** 前 3 个子文件夹名，用「 · 」连好（如 期末 · 教案 · +2） */
    preview?: string;
    selecting?: boolean;
    picked?: boolean;
  }>(),
  { meta: '', preview: '', selecting: false, picked: false },
);

const emit = defineEmits<{
  /** 主操作：页面行 = 打开笔记，文件夹行 = 进入文件夹 */
  open: [folder: FolderDTO];
  /** 页面行右侧下钻：进入这个页面目录查看它的子项 */
  drill: [folder: FolderDTO];
  toggle: [folder: FolderDTO];
  menu: [folder: FolderDTO, mode: FolderMenuMode];
}>();

const isPage = computed(() => !!props.folder.page_id);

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

function onDrill(): void {
  if (props.selecting) return;
  emit('drill', props.folder);
}

function onSwipe(key: string): void {
  emit('menu', props.folder, key === 'rename' ? 'rename' : 'remove');
}

/** 8 组低饱和色按路径稳定分配：同一个文件夹 / 页面在哪一层都是同一个色块 */
const PALETTE = [
  ['#e8f0fb', '#3f6fb0'],
  ['#eaf5ee', '#3b8a5a'],
  ['#f7efe3', '#a5742f'],
  ['#f2ecf9', '#7757b3'],
  ['#e9f5f7', '#2f8391'],
  ['#fbeeee', '#b45454'],
  ['#f0f1f5', '#5b6578'],
  ['#fbf3df', '#9c7a1f'],
] as const;

const badge = computed(() => {
  let sum = 0;
  for (const ch of props.folder.id + props.folder.name) sum = (sum + ch.charCodeAt(0)) % 9973;
  const [bg, fg] = PALETTE[sum % PALETTE.length];
  return { background: bg, color: fg };
});
</script>

<template>
  <MSwipeRow
    :id="(isPage ? 'p:' : 'f:') + folder.id"
    :actions="swipeActions"
    :disabled="selecting"
    :full-swipe="false"
    @action="onSwipe"
  >
    <!-- 页面行：点主区域打开 index.md 笔记，右侧按钮下钻看子项 -->
    <div
      v-if="isPage"
      class="m-row m-folder-row m-page-row"
      :class="{ 'is-select': selecting, 'is-picked': picked }"
    >
      <button
        type="button"
        class="page-hit"
        :class="{ 'is-select': selecting }"
        :aria-label="`打开页面 ${folder.name}`"
        @click="onClick"
        @pointerdown="press.down"
      >
        <span v-if="selecting" class="m-check" :class="{ on: picked }" aria-hidden="true" />
        <span class="folder-badge is-page-badge" :style="badge" aria-hidden="true">
          <MIcon name="note" :size="20" />
        </span>
        <span class="m-row-main">
          <span class="m-row-title">{{ folder.name }}</span>
          <span v-if="meta" class="m-row-meta">{{ meta }}</span>
          <span v-if="preview" class="folder-preview">{{ preview }}</span>
        </span>
      </button>
      <template v-if="!selecting">
        <span class="page-divider" aria-hidden="true" />
        <button
          type="button"
          class="page-drill"
          :aria-label="`查看 ${folder.name} 的子项`"
          @click.stop="onDrill"
        >
          <MIcon name="chevron" :size="18" />
        </button>
      </template>
    </div>

    <!-- 纯文件夹行 -->
    <button
      v-else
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
  border-radius: 12px;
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

/* ------------------------------ 页面行 ------------------------------ */

.m-page-row {
  padding: 0;
  gap: 0;
  align-items: stretch;
}
.page-hit {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 64px;
  padding: 14px 8px 14px var(--m-pad);
  text-align: left;
  transition: background-color var(--m-dur-1, 140ms) var(--m-ease-out, ease);
}
.page-hit:active {
  background: color-mix(in srgb, var(--text) 4%, transparent);
}
.page-hit.is-select {
  padding-left: 12px;
}
.page-divider {
  flex: none;
  align-self: center;
  width: 1px;
  height: 22px;
  background: color-mix(in srgb, var(--surface-border) 75%, transparent);
}
.page-drill {
  flex: none;
  align-self: center;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  margin: 0 6px 0 4px;
  border-radius: 50%;
  color: var(--text-2);
  transition:
    background-color var(--m-dur-1, 140ms) var(--m-ease-out, ease),
    color var(--m-dur-1, 140ms) var(--m-ease-out, ease);
}
.page-drill:active {
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
