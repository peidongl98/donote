<script setup lang="ts">
import MarkdownIt from 'markdown-it';
import { computed, ref } from 'vue';
import { lookupTitle } from '@/utils/note-title';
import { openImageLightbox } from '@/utils/lightbox';

const props = defineProps<{
  source: string;
  empty?: string;
  /** 笔记名 → 笔记 id：决定 `[[…]]` 是蓝色可点还是红色缺失 */
  titleIndex?: Record<string, string>;
}>();

const emit = defineEmits<{
  /** 点开了 `[[…]]`。`exists` 为 false 时由上层决定要不要建出来 */
  'open-wikilink': [name: string, exists: boolean];
}>();

// html: false —— 不允许原始 HTML 穿透，避免把笔记内容变成 XSS 载体
const md = new MarkdownIt({ html: false, linkify: true, breaks: false });

// 表格包一层滚动容器：窄屏上列多的时候要能左右滑，而 <table> 自己设 overflow-x 是无效的
// （它不是块级滚动容器）。容器本身在宽屏下不产生滚动条，样式见下面 html[data-touch] 那条。
md.renderer.rules.table_open = () => '<div class="table-scroll"><table>';
md.renderer.rules.table_close = () => '</table></div>';

// 正文图片懒加载 + 异步解码（0.4.29 大库/渲染优化）
const imageRule = md.renderer.rules.image;
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet('loading', 'lazy');
  tokens[idx].attrSet('decoding', 'async');
  return imageRule
    ? imageRule(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
};

/** 当前这次渲染用的存在性判断（由 html computed 在 render 前换掉） */
let existsNow: (name: string) => boolean = () => false;

/*
 * 读出视图同样把 `[[名字]]` 渲染成链接（和编辑器里同一套语法）：
 * 命中笔记 → 蓝色可点；没命中 → 红色虚下划线。
 * 做成 markdown-it 行内规则而不是事后正则替换，代码块 / 行内代码里的 `[[…]]` 才不会被误伤。
 * 反斜杠可选：磁盘原文可能是序列化器转义过的 `\[\[名字]]`。
 */
md.inline.ruler.before('escape', 'wikilink', (state, silent) => {
  const start = state.pos;
  const src = state.src;
  const ch = src.charCodeAt(start);
  if (ch !== 0x5b && ch !== 0x5c) return false;
  const hit = /^(?:\\?\[){2}([^[\]\n]+)(?:\\?\]){2}/.exec(src.slice(start, state.posMax));
  if (!hit) return false;
  const name = hit[1].trim();
  if (!name) return false;
  if (!silent) {
    const token = state.push('wikilink', '', 0);
    token.content = name;
  }
  state.pos = start + hit[0].length;
  return true;
});

md.renderer.rules.wikilink = (tokens, idx) => {
  const token = tokens[idx];
  const name = token.content;
  const cls = [existsNow(name) ? 'md-wikilink' : 'md-wikilink is-missing'];
  if (token.meta?.block) cls.push('is-block');
  const esc = md.utils.escapeHtml(name);
  return `<a class="${cls.join(' ')}" href="#" data-wikilink="${esc}" role="link">${esc}</a>`;
};

// 整段只有一个 `[[名字]]` → 标记成页面块（和编辑器同一判据）
md.core.ruler.push('wikilink_block', (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i].type !== 'paragraph_open') continue;
    const inline = tokens[i + 1];
    if (inline?.type !== 'inline' || inline.children?.length !== 1) continue;
    const child = inline.children[0];
    if (child.type === 'wikilink') child.meta = { ...(child.meta as object | null), block: true };
  }
});

const mdRef = ref<HTMLElement | null>(null);

function onClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  const el = target?.closest?.('a.md-wikilink') as HTMLElement | null;
  if (el) {
    event.preventDefault();
    const name = el.dataset.wikilink ?? '';
    if (!name) return;
    emit('open-wikilink', name, !el.classList.contains('is-missing'));
    return;
  }
  // 图片灯箱：点在图片上且不在链接里（链接不触发）
  const img = target?.closest?.('img') as HTMLImageElement | null;
  if (!img || !mdRef.value?.contains(img)) return;
  if (target?.closest?.('a')) return;
  const imgs = Array.from(mdRef.value.querySelectorAll('img'));
  const urls = imgs.map((item) => item.currentSrc || item.src);
  const index = imgs.indexOf(img);
  if (urls.length) {
    event.preventDefault();
    openImageLightbox(urls, Math.max(0, index));
  }
}

const html = computed(() => {
  if (!props.source.trim()) return '';
  existsNow = (name) => lookupTitle(props.titleIndex ?? {}, name) !== null;
  return md.render(props.source);
});
</script>

<template>
  <div v-if="html" ref="mdRef" class="md" v-html="html" @click="onClick" />
  <p v-else class="md-empty">{{ empty ?? '还没有内容' }}</p>
</template>

<style scoped>
.md {
  font-size: var(--reader-font-size, 16px);
  line-height: var(--reader-line-height, 1.75);
  font-family: var(--reader-font-family, var(--font-sans));
  color: var(--text);
  word-break: break-word;
}

.md :deep(h1),
.md :deep(h2),
.md :deep(h3),
.md :deep(h4) {
  margin: var(--sp-3) 0 var(--sp-1);
  line-height: 1.35;
  font-weight: 650;
}

.md :deep(h1) {
  font-size: 24px;
}

.md :deep(h2) {
  font-size: 20px;
}

.md :deep(h3) {
  font-size: 17px;
}

.md :deep(h4) {
  font-size: 16px;
}

.md :deep(p) {
  margin: var(--sp-2) 0;
}

.md :deep(a) {
  color: var(--accent);
  text-decoration: none;
  border-bottom: 1px solid var(--accent-ring);
}

/* `[[…]]` 行内链接：和编辑器里同一种蓝色底 */
.md :deep(a.md-wikilink) {
  padding: 0 3px;
  border-radius: var(--r-xs);
  border-bottom: none;
  background: var(--accent-soft);
  cursor: pointer;
}

.md :deep(a.md-wikilink.is-missing) {
  color: var(--danger);
  background: var(--danger-soft);
  text-decoration: underline dotted;
  text-underline-offset: 2px;
}

/* 独占一段的 `[[…]]`：页面块，图标 + 整行可点，对齐编辑器里的样子 */
.md :deep(a.md-wikilink.is-block) {
  display: flex;
  align-items: center;
  gap: 0.55em;
  padding: 0.4em 0.7em;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text);
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.md :deep(a.md-wikilink.is-block:hover) {
  background: var(--accent-soft);
}

.md :deep(a.md-wikilink.is-block::before) {
  content: '';
  flex: none;
  width: 17px;
  height: 17px;
  background-color: currentColor;
  opacity: 0.7;
  -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M7 3h7.2L19 7.8V21H7Z' fill='none' stroke='%23000' stroke-width='1.7' stroke-linejoin='round'/%3E%3Cpath d='M15 3v5h4' fill='none' stroke='%23000' stroke-width='1.7' stroke-linejoin='round'/%3E%3C/svg%3E")
    center / contain no-repeat;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M7 3h7.2L19 7.8V21H7Z' fill='none' stroke='%23000' stroke-width='1.7' stroke-linejoin='round'/%3E%3Cpath d='M15 3v5h4' fill='none' stroke='%23000' stroke-width='1.7' stroke-linejoin='round'/%3E%3C/svg%3E")
    center / contain no-repeat;
}

.md :deep(a.md-wikilink.is-block.is-missing) {
  color: var(--danger);
  background: transparent;
  text-decoration: none;
}

/*
 * 列表的缩进与每级标记不在这里：编辑器和这里必须是同一套，
 * 统一由 `styles/list-style.css` 提供（`.md` 已在它的选择器里）。
 * 这里再写一份 padding-left 就会把层级缩进盖掉。
 */

.md :deep(code) {
  padding: 2px 7px;
  border-radius: var(--r-xs);
  background: var(--surface-2);
  border: 1px solid var(--surface-border);
  font-family: var(--font-mono);
  font-size: 0.9em;
}

.md :deep(pre) {
  margin: var(--sp-2) 0;
  padding: var(--sp-2);
  border-radius: var(--r-md);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  overflow-x: auto;
}

.md :deep(pre code) {
  padding: 0;
  border: none;
  background: none;
  font-size: 14px;
  line-height: 1.6;
}

.md :deep(blockquote) {
  margin: var(--sp-2) 0;
  padding: 12px 16px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--surface-border);
  border-left: 3px solid var(--accent-ring);
  color: var(--text-2);
}

.md :deep(table) {
  width: 100%;
  margin: var(--sp-2) 0;
  border-collapse: separate;
  border-spacing: 0;
  border: 1px solid var(--divider);
  border-radius: var(--r-sm);
  overflow: hidden;
  font-size: 15px;
}

.md :deep(h1), .md :deep(h2), .md :deep(h3), .md :deep(h4) {
  line-height: 1.35;
  margin: 1.4em 0 0.5em;
}

.md :deep(p) {
  line-height: var(--reader-line-height, var(--lh-relaxed));
}

/*
 * 触屏：表格按内容定宽，超出正文就左右滑（容器由 markdown-it 的 table_open 规则包出来）。
 * 桌面端保持原样 —— 那里表格本来就该占满正文宽度。
 */
html[data-touch='1'] .md :deep(.table-scroll) {
  overflow-x: auto;
  overscroll-behavior-x: contain;
  -webkit-overflow-scrolling: touch;
  margin: var(--sp-2) 0;
  scrollbar-width: none;
}

html[data-touch='1'] .md :deep(.table-scroll)::-webkit-scrollbar {
  display: none;
}

html[data-touch='1'] .md :deep(.table-scroll) table {
  width: max-content;
  min-width: 100%;
  margin: 0;
}

html[data-touch='1'] .md :deep(.table-scroll) th,
html[data-touch='1'] .md :deep(.table-scroll) td {
  min-width: 92px;
}

.md :deep(th),
.md :deep(td) {
  padding: 9px 12px;
  border: none;
  border-right: 1px solid var(--divider);
  border-bottom: 1px solid var(--divider);
  text-align: left;
}

.md :deep(th:last-child),
.md :deep(td:last-child) {
  border-right: none;
}

.md :deep(tr:last-child td) {
  border-bottom: none;
}

.md :deep(th) {
  background: var(--surface);
  font-weight: 600;
}

.md :deep(hr) {
  margin: var(--sp-3) 0;
  border: none;
  border-top: 1px solid var(--divider);
}

.md :deep(img) {
  max-width: 100%;
  border-radius: var(--r-sm);
  cursor: zoom-in;
}

.md-empty {
  color: var(--text-2);
  font-size: 15px;
}
</style>
