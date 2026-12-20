<script setup lang="ts">
import { computed } from 'vue';
import type { NoteSummaryDTO } from '@donote/shared';
import { cleanExcerpt, formatTime } from '@/utils/format';
import { useSyncStore } from '@/stores/sync';
import { useLongPress } from '@/utils/long-press';
import UiIcon from '@/components/UiIcon.vue';

const props = defineProps<{
  note: NoteSummaryDTO;
  folderName?: string | null;
  /** 多选态：卡片不再跳转，点一下就是切换选中 */
  selectable?: boolean;
  selected?: boolean;
  /** 搜索关键词：标题/摘要安全高亮（分片渲染，禁止 v-html） */
  keyword?: string;
  /** 键盘导航焦点（↑/↓ 或 j/k 移动） */
  focused?: boolean;
  /** 存在同一篇笔记的另一端冲突快照（标题旁小徽标） */
  conflict?: boolean;
}>();
const emit = defineEmits<{
  menu: [note: NoteSummaryDTO];
  /** 悬停勾选框：进入多选并选中这一条 */
  enter: [id: string];
  toggle: [id: string];
  /** Shift+点击：从锚点整段选中 */
  range: [id: string];
  longpress: [note: NoteSummaryDTO];
}>();

const sync = useSyncStore();
const excerpt = computed(() => cleanExcerpt(props.note.excerpt).slice(0, 90));
/** 本机还没有正文副本 —— 断网时这篇打不开，所以画成浅灰 */
const uncached = computed(() => !props.note.deleted_at && !sync.hasCopy(props.note.id));
const childCount = computed(() => props.note.child_note_count ?? 0);

interface TextPart {
  text: string;
  hit: boolean;
}

/** 按关键词切成安全文本片段（大小写不敏感；正则元字符转义），模板逐片渲染 */
function splitParts(text: string, raw: string): TextPart[] {
  const query = raw.trim();
  if (!query) return [{ text, hit: false }];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped, 'gi');
  const out: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(re)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ text: text.slice(last, index), hit: false });
    out.push({ text: match[0], hit: true });
    last = index + match[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out.length ? out : [{ text, hit: false }];
}

const titleParts = computed(() => splitParts(props.note.title, props.keyword ?? ''));
const excerptParts = computed(() => splitParts(excerpt.value, props.keyword ?? ''));

const press = useLongPress(() => emit('longpress', props.note));

/**
 * 多选、长按、修饰键都要拦掉跳转。
 *
 * 🔴 必须在**捕获阶段**拦：`RouterLink` 自己的 `onClick` 挂在 `<a>` 上、在目标阶段跑，
 * 比模板上写的冒泡处理器更早，它那边 `guardEvent` 已经检查过 `defaultPrevented` 了 ——
 * 在冒泡里 `preventDefault` 是拦不住的，实测会照跳。捕获阶段在卡片上先跑才来得及改这次事件。
 *
 * 三个入口共用这一处：
 * - Shift+点击 → 从锚点整段选中（资源管理器的语义）
 * - Ctrl/⌘+点击 → 切换这一条（不进多选也能开始选）
 * - 多选态下点击 → 切换；非多选态 → 交给 RouterLink 跳转
 */
function onCapture(event: MouseEvent): void {
  // 卡片上的按钮各有各的活（勾选框切换、⋯ 开菜单），放它们走自己的路
  if ((event.target as HTMLElement | null)?.closest('button')) return;
  const long = press.consume();
  const range = event.shiftKey;
  const mod = event.ctrlKey || event.metaKey;
  if (!props.selectable && !long && !range && !mod) return;
  event.preventDefault();
  event.stopPropagation();
  if (range) emit('range', props.note.id);
  else if (props.selectable && !long) emit('toggle', props.note.id);
  else emit('enter', props.note.id);
}

/** 悬停勾选框既是「进多选」也是「在多选里换选中」 */
function onPick(): void {
  if (props.selectable) emit('toggle', props.note.id);
  else emit('enter', props.note.id);
}

/** 触屏长按会同时补一个 contextmenu，别让它再叠一层单条菜单 */
function onMenu(): void {
  if (press.recent()) return;
  emit('menu', props.note);
}
</script>

<template>
  <div
    class="card glass"
    :class="{
      'is-uncached': uncached,
      'is-selectable': selectable,
      'is-selected': selected,
      'is-kb-focus': focused,
    }"
    :data-note-id="note.id"
    @contextmenu.prevent="onMenu"
    @click.capture="onCapture"
    @pointerdown="press.start"
    @pointerup="press.cancel"
    @pointercancel="press.cancel"
    @pointerleave="press.cancel"
  >
    <button
      type="button"
      class="pick"
      :aria-pressed="!!selected"
      :aria-label="selected ? '取消选择' : '选择'"
      @click.stop="onPick"
    >
      <UiIcon name="check" :size="14" :stroke="2.4" />
    </button>

    <RouterLink class="main" :to="`/notes/${note.id}`">
      <div class="top">
        <!--
          目录名与笔记名可以同名，靠图标区分两者。
          用 SVG 而不是 📄 emoji：emoji 在 Windows / 鸿蒙 / 安卓上字形各不一样，
          同一份列表在三端看着像三套字体。
        -->
        <h3 class="title">
          <UiIcon class="kind" name="note" :size="15" />
          <span class="t"><template v-for="(part, i) in titleParts" :key="i"><mark v-if="part.hit" class="hl">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
        </h3>
        <span v-if="conflict" class="conflict-badge" title="这篇笔记在另一端也有修改，打开后可对比">有另一版本</span>
        <time class="time">{{ formatTime(note.updated_at) }}</time>
      </div>
      <p v-if="excerpt" class="excerpt"><template v-for="(part, i) in excerptParts" :key="i"><mark v-if="part.hit" class="hl">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></p>
      <span v-if="childCount > 0" class="child-badge">{{ childCount }} 篇子笔记</span>
      <span v-if="folderName" class="folder">
        <UiIcon name="folder" :size="13" />
        {{ folderName }}
      </span>
      <span v-if="note.deleted_at" class="deleted">已删除</span>
    </RouterLink>

    <button class="more" type="button" aria-label="更多操作" @click.prevent.stop="emit('menu', note)">
      <UiIcon name="more" :size="18" />
    </button>
  </div>
</template>

<style scoped>
.card {
  position: relative;
  border-radius: var(--r-lg);
  /*
   * 视口外的卡片不参与布局与绘制。
   *
   * 117 篇一次排完，每张卡里还有标题、两行摘要、时间、勾选框 —— 首屏要算一千多个
   * 布局节点。content-visibility 让浏览器跳过屏幕外那些，滚动时才补。
   * contain-intrinsic-size 给一个估算高度，滚动条长度不会随着渲染推进乱跳。
   */
  content-visibility: auto;
  contain-intrinsic-size: auto 112px;
  transition:
    transform var(--dur) var(--ease-spring),
    box-shadow var(--dur) var(--ease-smooth);
}

/*
 * 悬停只提阴影，不做位移。
 *
 * 原来整卡 translateY(-2px)：一屏十几张卡，鼠标从上划到下，走过的每一行都往上跳一下，
 * 长列表里看久了很闹。阴影变化同样能说明「鼠标在这儿」，但不牵动布局。
 */
.card:hover {
  box-shadow: var(--shadow-2);
}

.card:active {
  transform: scale(0.995);
}

.main {
  display: block;
  /* 左侧永久留出勾选框的位置。只在悬停时才让位会让标题横向跳一下，
     所以宁可一直空着 —— 与列表里其它选中控件的位置也保持一致。 */
  padding: var(--sp-2) var(--sp-2) var(--sp-2) var(--sp-5);
  text-decoration: none;
  color: inherit;
}

.top {
  display: flex;
  align-items: baseline;
  gap: var(--sp-1);
  /* 给右上角的「更多」让位，否则时间会被压住 */
  padding-right: 30px;
}

.title {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 16px;
  font-weight: 600;
}

.title .kind {
  flex: none;
  color: var(--text-2);
}

/* 省略号要落在文字这一层：flex 容器自己不做 text-overflow */
.title .t {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hl {
  padding: 0 1px;
  border-radius: var(--r-xs);
  background: var(--accent-soft);
  color: inherit;
  font-weight: 650;
}

.child-badge {
  display: inline-flex;
  align-items: center;
  margin-top: 6px;
  padding: 1px 7px;
  border-radius: var(--r-pill, 999px);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-2);
  background: var(--surface);
  border: 1px solid var(--surface-border);
}

.time {
  flex: none;
  font-size: 12px;
  color: var(--text-2);
}

.conflict-badge {
  flex: none;
  padding: 1px 7px;
  border-radius: var(--r-pill);
  font-size: 11px;
  line-height: 1.5;
  font-weight: 600;
  color: var(--status-warn);
  background: var(--status-warn-soft);
  white-space: nowrap;
}

.more {
  position: absolute;
  top: 8px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--r-pill);
  color: var(--text-2);
  opacity: 0;
  transition:
    opacity var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth),
    background-color var(--dur-fast) var(--ease-smooth);
}

.card:hover .more,
.more:focus-visible {
  opacity: 1;
}

.more:hover {
  color: var(--text);
  background: var(--surface);
}

/* 触屏没有 hover，常显 */
@media (hover: none) {
  .more {
    opacity: 1;
  }
}

/* 触屏：30px 的行内按钮手指点不准，抬到 40；摘要行字号跟着令牌走 */
html[data-touch='1'] .more {
  width: 40px;
  height: 40px;
  top: 4px;
  right: 2px;
}

html[data-touch='1'] .excerpt {
  font-size: var(--fs-sm);
}

.excerpt {
  margin-top: 6px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.folder,
.deleted {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: var(--sp-1);
  padding: 2px 8px;
  border-radius: var(--r-pill);
  font-size: 11px;
  background: var(--accent-soft);
  color: var(--accent);
}

.deleted {
  margin-left: 6px;
  background: var(--danger-soft);
  color: var(--danger);
}

/*
 * 悬停勾选框：桌面端进多选的入口。
 * 收起时 `pointer-events: none`，不挡卡片本身的跳转；触屏没有 hover，
 * 能切到这条规则的只有 `.is-selectable` —— 触屏是靠长按进多选的，两条路各管各的。
 *
 * 🔴 z-index 必须 > 2：glass.css 有一条全局的 `.glass > * { position: relative; z-index: 2 }`，
 * 卡片里的 `.main` 也被抬到 2 了。同层的话按 DOM 顺序排，勾选框在前面就会被标题盖住，
 * 看起来「能看见」但点不到。
 */
.pick {
  position: absolute;
  top: 16px;
  left: 14px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--r-pill);
  border: 1.5px solid var(--surface-border);
  background: var(--surface);
  color: transparent;
  opacity: 0;
  pointer-events: none;
  transition:
    opacity var(--dur-fast) var(--ease-smooth),
    background-color var(--dur-fast) var(--ease-smooth),
    border-color var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth);
}

.card:hover .pick,
.card.is-selectable .pick,
.pick:focus-visible {
  opacity: 1;
  pointer-events: auto;
}

.pick:hover {
  border-color: var(--accent);
}

.pick[aria-pressed='true'] {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

/* 多选态给勾选框让位 —— 位置已在 .main 里永久留出，这里只加重选中态 */
.card.is-selected {
  box-shadow: 0 0 0 2px var(--accent);
}

/* 没缓存的笔记：正文还没落到本机，断网读不到，画浅一点提示用户 */
.card.is-uncached .title,
.card.is-uncached .excerpt {
  color: var(--text-2);
  opacity: 0.6;
}
</style>
