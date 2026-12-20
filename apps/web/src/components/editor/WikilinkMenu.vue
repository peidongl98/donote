<script setup lang="ts">
/**
 * `[[` 笔记链接的补全菜单。
 *
 * 和 SlashMenu 同一套做法（不引 TipTap suggestion）：盯编辑器 DOM 的事件，
 * 每次从**光标前那段文字**重新解析出「`[[` + 查询词」，所以退格、粘贴、撤销都自然跟上。
 *
 * 与 SlashMenu 的两处不同：
 * - 查询词允许空格（笔记名里有空格），所以用 `[^[\]\n]*` 而不是 `\S*`。
 * - 候选不是固定命令表，而是**所有笔记名**（来自 titleIndex），模糊匹配后列出；
 *   没有同名笔记时多出一行「创建『X』」，选中即建。
 *
 * 落盘只插 `[[名字]]` 这五个字符的原文，不插路径 —— 笔记改名 / 搬家后引用不失效（见 storage/notes.ts）。
 *
 * 定位：按光标上下可用空间决定向下还是向上翻，高度取 `min(320, 可用空间)`，
 * 整块永远落在视口内（四周留 8px 边距）；候选多于高度时列表可滚、键盘选中项自动滚入可见区。
 *
 * 键位：↑↓ 选，回车 / Tab 选中，Esc 关闭。菜单开着时这几个键在**捕获阶段**拦下来，
 * 否则会被 ProseMirror 的 keymap 先吃掉（回车会变成换行）。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import type { Editor } from '@milkdown/kit/core';
import type { EditorView } from '@milkdown/kit/prose/view';
import { editorViewCtx } from '@milkdown/kit/core';
import { listenerCtx } from '@milkdown/kit/plugin/listener';
import { lookupTitle } from '@/utils/note-title';

const props = defineProps<{
  editor: Editor | null;
  /** 笔记名 → 笔记 id。菜单只用来列候选，不解析链接（那件事在 wikilink.ts 的插件里） */
  titleIndex: Record<string, string>;
}>();

const emit = defineEmits<{
  /** 选中了「创建『X』」——插入正文之外还要真的把这篇建出来 */
  create: [name: string];
}>();

interface Row {
  kind: 'note' | 'create';
  title: string;
}

const MENU_W = 240;
const MAX_ROWS = 12;
const MAX_H = 320;
const MARGIN = 8;
const GAP = 6;
/** 菜单外框的纵向内边距 + 边框：测量内容高度时补回去 */
const CHROME_H = 12;

const open = ref(false);
const query = ref('');
const active = ref(0);
const left = ref(0);
const top = ref(0);
const bottom = ref<number | null>(null);
const width = ref(MENU_W);
const maxHeight = ref(MAX_H);
/** 「[[查询」在文档里的范围，选中后要整体换掉 */
const range = ref({ from: 0, to: 0 });

const menuEl = ref<HTMLElement | null>(null);
const scrollEl = ref<HTMLElement | null>(null);
/** 光标在视口里的位置（coordsAtPos 的结果：顶边 / 底边 / 左边） */
let anchor: { left: number; top: number; bottom: number } | null = null;

const rows = computed<Row[]>(() => {
  const q = query.value.trim();
  const all = Object.keys(props.titleIndex);
  const hit = q
    ? all.filter((title) => title.toLowerCase().includes(q.toLowerCase()))
    : all;
  const out: Row[] = hit
    .sort((a, b) => a.localeCompare(b, 'zh'))
    .slice(0, MAX_ROWS)
    .map((title) => ({ kind: 'note' as const, title }));
  // 没有同名笔记才给「创建」——已经有那一篇时，写进去的就是链接
  if (q && !lookupTitle(props.titleIndex, q)) out.unshift({ kind: 'create', title: q });
  return out;
});

const menuStyle = computed<Record<string, string>>(() => ({
  left: `${left.value}px`,
  width: `${width.value}px`,
  maxHeight: `${maxHeight.value}px`,
  ...(bottom.value !== null ? { bottom: `${bottom.value}px` } : { top: `${top.value}px` }),
}));

let detach: (() => void) | null = null;
/** 建编辑器时拿到的视图。**同步**读它，不走 editor.action（异步队列会慢一拍） */
let view: EditorView | null = null;
/** Esc 关掉之后别被 keyup 立刻重新打开 —— 记下被关掉的那个 `[[` 的位置 */
let dismissedAt = -1;

function close(): void {
  open.value = false;
  query.value = '';
  active.value = 0;
  bottom.value = null;
}

/** 估算菜单内容高度（还没渲染 / 测量前用）：每行 30px，行间 1px，外框 12px */
function estimateHeight(): number {
  return rows.value.length * 31 + CHROME_H;
}

/** 按光标位置摆菜单：下方够就向下，否则翻到上方；高度封顶并始终留在视口内 */
function place(wantedHeight?: number): void {
  if (!anchor) return;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(MENU_W, Math.max(160, vw - MARGIN * 2));
  width.value = w;
  left.value = Math.max(MARGIN, Math.min(anchor.left, vw - w - MARGIN));

  const below = vh - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;
  const wanted = Math.min(MAX_H, Math.max(44, wantedHeight ?? estimateHeight()));
  // 下方放得下完整内容就向下；放不下则挑空间更大的一侧（一样大时优先下方）
  const down = below >= wanted || below >= above;
  const space = Math.max(0, down ? below : above);
  maxHeight.value = Math.max(0, Math.min(MAX_H, space));
  if (down) {
    top.value = anchor.bottom + GAP;
    bottom.value = null;
  } else {
    bottom.value = vh - anchor.top + GAP;
    top.value = 0;
  }
}

/** 渲染后按真实内容高度再摆一次（触屏行高不同，估算会有偏差） */
function refinePlace(): void {
  if (!open.value) return;
  const measured = scrollEl.value?.scrollHeight ?? 0;
  place(measured > 0 ? measured + CHROME_H : undefined);
  ensureActiveVisible();
}

/** 让当前高亮项滚进列表可见区（只滚列表，不滚整页） */
function ensureActiveVisible(): void {
  const el = scrollEl.value;
  if (!el) return;
  const item = el.querySelector<HTMLElement>(`[data-index="${active.value}"]`);
  if (!item) return;
  const itemTop = item.offsetTop;
  const itemBottom = itemTop + item.offsetHeight;
  if (itemTop < el.scrollTop) el.scrollTop = itemTop;
  else if (itemBottom > el.scrollTop + el.clientHeight) el.scrollTop = itemBottom - el.clientHeight;
}

function measureAnchor(): boolean {
  if (!view) return false;
  try {
    const coords = view.coordsAtPos(range.value.to);
    anchor = { left: coords.left, top: coords.top, bottom: coords.bottom };
    return true;
  } catch {
    anchor = null;
    return false;
  }
}

/** 视口尺寸 / 页面滚动变化时只重摆位置，不动列表滚动条与高亮 */
function onViewportChange(event?: Event): void {
  if (!open.value) return;
  if (event && event.target instanceof Node && menuEl.value?.contains(event.target)) return;
  if (!measureAnchor()) return;
  place();
  void nextTick(() => {
    if (open.value) place(scrollEl.value?.scrollHeight ? scrollEl.value.scrollHeight + CHROME_H : undefined);
  });
}

let listening = false;
function listenViewport(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onViewportChange, true);
}
function unlistenViewport(): void {
  if (!listening) return;
  listening = false;
  window.removeEventListener('resize', onViewportChange);
  window.removeEventListener('scroll', onViewportChange, true);
}

watch(open, (isOpen) => {
  if (isOpen) listenViewport();
  else unlistenViewport();
});

watch(active, () => {
  if (open.value) void nextTick(ensureActiveVisible);
});

/** 从「光标前那段文字」里解析 `[[查询`；解析不到就把菜单收起来 */
function readTrigger(): { from: number; to: number; query: string } | null {
  const state = view?.state;
  if (!state) return null;
  const { selection } = state;
  const $from = selection.$from;
  // 代码块里不打补全（那里 `[[` 多半是代码）
  if (!selection.empty || !$from.parent.isTextblock || $from.parent.type.name === 'code_block') {
    return null;
  }
  const text = $from.parent.textContent.slice(0, $from.parentOffset);
  const hit = /\[\[([^[\]\n]*)$/.exec(text);
  if (!hit) return null;
  /*
   * 光标在一条**已经写好名字**的完整 `[[…]]` 里面（点进旧链接改字）时不弹补全：
   * 前后至少一边有内容、且后半段以 `]]` 收尾，说明这条链接已经写完了。
   * 刚插入的空 `[[]]`（两边都空）仍要弹菜单，否则没法接着选笔记。
   */
  const after = $from.parent.textContent.slice($from.parentOffset);
  const closed = /^([^[\]]*)\]\]/.exec(after);
  if (closed && (hit[1].trim() !== '' || closed[1].trim() !== '')) return null;
  return { from: $from.start() + hit.index, to: $from.pos, query: hit[1] };
}

function sync(): void {
  const hit = readTrigger();
  if (!hit) {
    dismissedAt = -1;
    return close();
  }
  if (dismissedAt === hit.from) return close();

  if (hit.query !== query.value) {
    active.value = 0;
    if (scrollEl.value) scrollEl.value.scrollTop = 0;
  }
  query.value = hit.query;
  range.value = { from: hit.from, to: hit.to };

  // 贴着光标定位（fixed 定位，不受正文 overflow 影响）；上下方向由可用空间决定
  open.value = true;
  if (measureAnchor()) place();
  void nextTick(refinePlace);
}

function confirm(row: Row | undefined): void {
  if (!row) return;
  // 落点以**当前**选区为准；删除与插入放进同一个事务，顺序是确定的
  const hit = readTrigger() ?? range.value;
  const name = row.title.trim();
  close();
  if (!view || !name) return;
  if (hit.to < hit.from || hit.to > view.state.doc.content.size) return;
  /*
   * 刚插入的空链接 `[[|]]`：光标后面已经有一对闭合括号。
   * 只替换 `[[` 会留下多余的 `]]`（变成 `[[名字]]]]`），要连闭合括号一起换掉。
   */
  let end = hit.to;
  const size = view.state.doc.content.size;
  if (end + 2 <= size && view.state.doc.textBetween(end, end + 2) === ']]') end += 2;
  view.dispatch(view.state.tr.insertText(`[[${name}]]`, hit.from, end));
  view.focus();
  if (row.kind === 'create') emit('create', name);
}

function onKeyDown(event: KeyboardEvent): void {
  if (!open.value) return;
  const list = rows.value;
  switch (event.key) {
    case 'ArrowDown':
      active.value = list.length ? (active.value + 1) % list.length : 0;
      break;
    case 'ArrowUp':
      active.value = list.length ? (active.value - 1 + list.length) % list.length : 0;
      break;
    case 'Enter':
    case 'Tab':
      confirm(list[active.value]);
      break;
    case 'Escape':
      dismissedAt = range.value.from;
      close();
      break;
    default:
      return;
  }
  // 捕获阶段拦下：不然回车会先被 ProseMirror 的 keymap 当成换行
  event.preventDefault();
  event.stopPropagation();
}

function onOutside(event: MouseEvent): void {
  if (!open.value) return;
  const el = event.target as HTMLElement | null;
  if (el?.closest('.wikilink-menu')) return;
  dismissedAt = range.value.from;
  close();
}

function attach(editor: Editor | null): void {
  detach?.();
  detach = null;
  view = null;
  if (!editor) return;

  void editor.action((ctx) => {
    const instance = ctx.get(editorViewCtx);
    const dom = instance?.dom as HTMLElement | undefined;
    if (!instance || !dom) return;
    view = instance;

    // 🔴 不能只听 DOM 的 input/keyup：ProseMirror 处理 DOM 变更是**异步**的，
    // 在 input 回调里读 view.state 会少掉最后一个字。走 listener 的
    // updated / selectionUpdated，这两个是在事务落地之后才发的。
    const bus = ctx.get(listenerCtx);
    bus.updated(() => sync());
    bus.selectionUpdated(() => sync());

    dom.addEventListener('keydown', onKeyDown, true);
    dom.addEventListener('blur', close);
    window.addEventListener('mousedown', onOutside, true);

    detach = () => {
      dom.removeEventListener('keydown', onKeyDown, true);
      dom.removeEventListener('blur', close);
      window.removeEventListener('mousedown', onOutside, true);
      view = null;
    };
  });
}

watch(() => props.editor, attach, { immediate: true });
onBeforeUnmount(() => {
  unlistenViewport();
  detach?.();
});
</script>

<template>
  <div
    v-if="open && rows.length"
    ref="menuEl"
    class="wikilink-menu"
    role="listbox"
    aria-label="链接到笔记"
    :style="menuStyle"
  >
    <div ref="scrollEl" class="wikilink-scroll">
      <button
        v-for="(row, i) in rows"
        :key="`${row.kind}:${row.title}`"
        type="button"
        class="wikilink-item"
        :class="{ 'is-active': i === active, 'is-create': row.kind === 'create' }"
        :data-index="i"
        role="option"
        :aria-selected="i === active"
        @mousedown.prevent
        @mouseenter="active = i"
        @click="confirm(row)"
      >
        <span class="wikilink-icon" aria-hidden="true">{{ row.kind === 'create' ? '＋' : '📄' }}</span>
        <span class="wikilink-label">{{ row.kind === 'create' ? `创建「${row.title}」` : row.title }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.wikilink-menu {
  position: fixed;
  z-index: 16;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 5px;
  border-radius: var(--r-md);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  box-shadow: var(--shadow-3);
  overflow: hidden;
}

.wikilink-scroll {
  position: relative;
  flex: 0 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  touch-action: pan-y;
  scrollbar-width: thin;
  scrollbar-color: var(--surface-border) transparent;
}

.wikilink-scroll::-webkit-scrollbar {
  width: 6px;
}

.wikilink-scroll::-webkit-scrollbar-thumb {
  border-radius: var(--r-pill);
  background: var(--surface-border);
}

.wikilink-item {
  display: flex;
  align-items: center;
  flex: none;
  gap: 7px;
  height: 30px;
  padding: 0 9px;
  border-radius: var(--r-xs);
  text-align: left;
  font-size: var(--fs-sm);
  color: var(--text);
}

.wikilink-item.is-active {
  background: var(--accent-soft);
  color: var(--accent);
}

.wikilink-item.is-create {
  color: var(--accent);
}

.wikilink-icon {
  flex: none;
  font-size: 12px;
  opacity: 0.85;
}

.wikilink-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 触屏 / 手机上候选项加高到 40px，单指好点 */
@media (pointer: coarse), (max-width: 640px) {
  .wikilink-item {
    height: 40px;
  }
}
</style>
