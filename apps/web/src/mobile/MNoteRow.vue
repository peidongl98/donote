<script setup lang="ts">
/**
 * 笔记列表行（移动端，列表页 / 文件夹页 / 搜索页共用）。
 *
 * 点按打开阅读页；长按弹出操作菜单；左滑露出「删除」（进回收站，可恢复）。
 * 多选态下点按切换勾选，左滑和长按都停用 —— 与 Material 的 selection 态一致。
 * 有子笔记的笔记行显示「N 篇子笔记 / N 个子项」徽标；在文件夹 Tab 里还带右侧
 * 下钻按钮，进入它的子笔记浏览（点击主区域仍是打开这篇笔记）。
 */
import { computed } from 'vue';
import type { NoteSummaryDTO } from '@donote/shared';
import MSwipeRow, { type SwipeAction } from './MSwipeRow.vue';
import { createLongPress } from './gestures';
import MIcon from './MIcon.vue';

const props = withDefaults(
  defineProps<{
    note: NoteSummaryDTO;
    selecting?: boolean;
    picked?: boolean;
    /** 是否显示日期 / 所属文件夹那一行（全部笔记页显示，文件夹与搜索页不显示） */
    meta?: boolean;
    folderLabel?: string;
    swipe?: boolean;
    /** 有子项时显示右侧下钻按钮（进入它的子项浏览） */
    drillable?: boolean;
    /** 搜索关键词：标题与摘要按命中分片高亮（纯文本插值，不拼 HTML） */
    highlight?: string;
    /** 这篇笔记有另一端的冲突快照：标题旁显示小徽标（不弹窗、不吵闹） */
    conflict?: boolean;
  }>(),
  { selecting: false, picked: false, meta: false, folderLabel: '', swipe: true, drillable: false, highlight: '', conflict: false },
);

const emit = defineEmits<{
  open: [note: NoteSummaryDTO];
  /** 下钻：进入这篇笔记的子项浏览 */
  drill: [note: NoteSummaryDTO];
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

function onDrill(): void {
  if (props.selecting) return;
  emit('drill', props.note);
}

function onSwipe(key: string): void {
  if (key === 'delete') emit('remove', props.note);
}

/**
 * 摘要展示层清理（不改数据）：摘要派生可能残留原始 Markdown，直接显示像乱码 ——
 * 去掉图片（含 data: URI，换成 [图片] 占位避免整段 base64）、代码围栏行、表格分隔行与竖线、行首记号。
 */
function clean(text: string): string {
  return (
    text
      // 完整图片语法 → 占位；摘要可能把 data:image 长 URI 截断（无右括号），再兜底去 data URI 与残缺前缀
      .replace(/!\[[^\]]*\]\([^)\n]*\)/g, ' ［图片］ ')
      .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ')
      .replace(/!\[[^\]]*\]\(?/g, ' ［图片］ ')
      // 摘要派生把换行压成了空格（excerptOf）：围栏与表格分隔行要按「单行内」清理，不能只靠 ^$ 锚点
      .replace(/```[a-zA-Z0-9_+-]*/g, ' ')
      .replace(/~~~+/g, ' ')
      .replace(/\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+/g, ' ')
      .replace(/\|/g, ' ')
      .replace(/^[\s>#*\-+`]+/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

const dateText = computed(() =>
  props.note.updated_at ? new Date(props.note.updated_at).toLocaleDateString('zh-CN') : '',
);
const folderText = computed(() => props.folderLabel || props.note.path_label || '');

function segments(text: string): Array<{ text: string; hit: boolean }> {
  const q = props.highlight.trim();
  if (!q || !text) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: Array<{ text: string; hit: boolean }> = [];
  let at = 0;
  while (at < text.length) {
    const idx = lower.indexOf(needle, at);
    if (idx < 0) {
      out.push({ text: text.slice(at), hit: false });
      break;
    }
    if (idx > at) out.push({ text: text.slice(at, idx), hit: false });
    out.push({ text: text.slice(idx, idx + q.length), hit: true });
    at = idx + q.length;
  }
  return out;
}
const titleParts = computed(() => segments(props.note.title || '无标题笔记'));
const excerptParts = computed(() => segments(clean(props.note.excerpt || '')));

/** 子笔记 / 子文件夹徽标：无子项不占位 */
const childText = computed(() => {
  const notes = props.note.child_note_count ?? 0;
  const folders = props.note.child_folder_count ?? 0;
  const total = notes + folders;
  if (!total) return '';
  return folders === 0 ? `${total} 篇子笔记` : `${total} 个子项`;
});
const showDrill = computed(() => props.drillable && !props.selecting);
</script>

<template>
  <MSwipeRow :id="note.id" :actions="swipeActions" :disabled="selecting || !swipe" @action="onSwipe">
    <div class="m-note-row-shell" :class="{ 'has-drill': showDrill }">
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
            <span class="m-row-title">
              <span
                v-for="(part, i) in titleParts"
                :key="i"
                :class="{ 'm-hi': part.hit }"
              >{{ part.text }}</span>
            </span>
            <span v-if="meta && dateText" class="m-row-date">{{ dateText }}</span>
          </span>
          <span v-if="note.excerpt" class="m-row-sub">
            <span
              v-for="(part, i) in excerptParts"
              :key="i"
              :class="{ 'm-hi': part.hit }"
            >{{ part.text }}</span>
          </span>
          <span v-if="meta && folderText" class="m-row-folder">{{ folderText }}</span>
          <span v-if="childText" class="m-row-children">{{ childText }}</span>
          <span v-if="conflict && !selecting" class="m-row-conflict" title="有另一版本待处理">
            <span class="m-row-conflict-dot" aria-hidden="true"></span>另一版本
          </span>
        </span>
      </button>
      <button
        v-if="showDrill"
        type="button"
        class="note-drill"
        :aria-label="`查看「${note.title || '无标题笔记'}」的子笔记`"
        @click.stop="onDrill"
      >
        <MIcon name="chevron" :size="18" />
      </button>
    </div>
  </MSwipeRow>
</template>

<style scoped>
.m-note-row-shell {
  display: flex;
  align-items: center;
  width: 100%;
}
.m-note-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  flex: 1 1 auto;
  min-width: 0;
  width: auto;
}
.m-note-row-shell.has-drill .m-note-row {
  padding-right: 6px;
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
  border-radius: var(--r-pill, 999px);
  font-size: 11px;
  color: var(--accent);
  background: var(--accent-soft);
}
.m-hi {
  padding: 0 2px;
  border-radius: var(--r-xs, 8px);
  color: var(--accent);
  background: var(--accent-soft);
  font-weight: 700;
}
.m-row-children {
  display: inline-flex;
  align-items: center;
  margin-top: 6px;
  padding: 2px 8px;
  border-radius: var(--r-pill, 999px);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--accent);
  background: var(--accent-soft);
  white-space: nowrap;
}
.note-drill {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  margin-right: 6px;
  border-radius: var(--r-pill, 999px);
  color: var(--text-2);
  transition:
    background-color var(--m-dur-1) var(--m-ease-out),
    color var(--m-dur-1) var(--m-ease-out),
    transform var(--m-dur-1) var(--m-ease-spring);
}
.note-drill:active {
  background: var(--accent-soft);
  color: var(--accent);
  transform: scale(0.94);
}
.m-row-conflict {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 5px;
  padding: 1px 8px 1px 6px;
  border-radius: var(--r-pill, 999px);
  font-size: 11px;
  font-weight: 650;
  line-height: 1.6;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 11%, transparent);
  vertical-align: middle;
}
.m-row-children + .m-row-conflict {
  margin-left: 6px;
}
.m-row-conflict-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill, 999px);
  background: var(--accent);
}
</style>
