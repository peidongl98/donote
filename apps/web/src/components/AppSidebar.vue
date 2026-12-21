<script setup lang="ts">
/**
 * 桌面端常驻侧边栏 / 移动端抽屉。
 *
 * 宽度由 CSS 变量 --sidebar-w 定，主内容让位靠 <html data-sidebar> 推导出的
 * --content-offset，两侧不会各算各的。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { createLatest } from '@/utils/latest';
import { notesApi } from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useWebdavStore } from '@/stores/webdav';
import { useLayoutStore } from '@/stores/layout';
import { LOGO_SRC } from '@/utils/logo';
import { useUiStore } from '@/stores/ui';
import { useSelectionStore } from '@/stores/selection';
import SidebarTree from '@/components/SidebarTree.vue';
import ImportButton from '@/components/ImportButton.vue';
import UiIcon from '@/components/UiIcon.vue';
import ShortcutHelp from '@/components/ShortcutHelp.vue';
import { helpState, paletteState } from '@/utils/overlay-state';

const layout = useLayoutStore();
const ui = useUiStore();
const sel = useSelectionStore();
const route = useRoute();
const router = useRouter();

/**
 * 侧栏多选的可见入口：跟「新建笔记 / 导入」同一行，鼠标不用记 Ctrl 点。
 * 只负责进/出多选态；默认勾哪一条由 SidebarTree 按当前看得见的行补。
 */
const sidebarSelecting = computed(() => sel.selecting && sel.source === 'sidebar');
function toggleSelect(): void {
  if (sidebarSelecting.value) sel.exitSelecting();
  else sel.enterSelecting('notes', 'sidebar');
}

const creating = ref(false);
const helpOpen = computed({
  get: () => helpState.open,
  set: (open: boolean) => {
    helpState.open = open;
  },
});

function onGlobalShortcut(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.isComposing) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('input, textarea, select, [contenteditable="true"], .ProseMirror')) return;
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === '?' || (e.shiftKey && e.key === '/') || (mod && !e.altKey && e.key === '/')) {
    // 命令面板开着时 ? 归面板输入框，不再叠一层总览
    if (paletteState.open) return;
    e.preventDefault();
    helpState.open = true;
    return;
  }
  if (e.key === 'Escape' && helpState.open) {
    e.preventDefault();
    helpState.open = false;
  }
}

onMounted(() => window.addEventListener('keydown', onGlobalShortcut));
onBeforeUnmount(() => window.removeEventListener('keydown', onGlobalShortcut));
/** 导入完递增一次，让树重取目录（导入走 notesApi.create，不经过 sync.dataVersion） */
const reloadToken = ref(0);

/**
 * 侧边栏搜索。
 *
 * 真正的搜索逻辑只有一份，在笔记列表页（它要拿 keyword 去问 notesApi.list）。
 * 这里不重复实现，只把关键词交给它 —— 搜完落在 `/`，关键词走 query，
 * 刷新和后退都能复现同一个结果。
 */
const keyword = ref('');

function search(): void {
  const term = keyword.value.trim();
  // 空关键词什么都不做：回车会把 form 的 submit 和 input 的 keydown 各触发一次，
  // 第二次进来时 keyword 已经清空，靠这个直接返回，不会把刚带上的 query 抹掉
  if (!term) return;
  keyword.value = '';
  void router.push({ path: '/', query: { q: term } });
}

interface NavItem {
  kind: 'nav';
  to: string;
  label: string;
  icon: 'notes' | 'folder' | 'trash' | 'gear';
  match: (path: string) => boolean;
}

const notesItem: NavItem = {
  kind: 'nav',
  to: '/',
  label: '全部笔记',
  icon: 'notes',
  match: (p) => p === '/' || p.startsWith('/notes'),
};
const foldersItem: NavItem = {
  kind: 'nav',
  to: '/folders',
  label: '文件夹',
  icon: 'folder',
  // 只有 /folders 列表页算「文件夹」这一项；进了某个文件夹之后由树里那一行高亮，
  // 两边都亮会看不出「现在到底在哪一层」
  match: (p) => p === '/folders',
};
const trashItem: NavItem = {
  kind: 'nav',
  to: '/trash',
  label: '回收站',
  icon: 'trash',
  match: (p) => p.startsWith('/trash'),
};
const settingsItem: NavItem = {
  kind: 'nav',
  to: '/settings',
  label: '设置',
  icon: 'gear',
  match: (p) => p.startsWith('/settings'),
};

/**
 * 导航排布：全部笔记 / 文件夹 → **文件夹树** → 回收站 / 设置。
 * 树用 `{ kind: 'tree' }` 占位，这样一个 v-for 就能排完，不用把图标那几十行 SVG 复制成两组。
 *
 * 🔴 树挂在 `layout.open` 上：折叠时不挂载 —— 一直挂着就等于折叠状态下也白付一次目录遍历；
 * 展开时再挂，数据走 `tree()` 的模块缓存，立刻就有。
 */
type NavEntry = NavItem | { kind: 'tree' };

const entries: NavEntry[] = [notesItem, foldersItem, { kind: 'tree' }];

/**
 * 标签清单。数据变了（新建 / 改名 / 存盘 / 后台校验出云端有更新）就重算一次 ——
 * 用 sync store 已有的 dataVersion 当信号，不再自己订阅一次 subscribeData。
 * 标签是从摘要那份缓存里来的，重算不额外发请求。
 */
const allTags = ref<Array<{ name: string; count: number }>>([]);
const sync = useSyncStore();
const webdav = useWebdavStore();

/** 侧栏底部那句「数据存在哪」：本地模式不该说成网盘 */
const dataPlaceText = computed(() => (webdav.isLocal ? '数据存在这台电脑上' : '数据存在你自己的网盘'));

const tagsLatest = createLatest();
async function loadTags(): Promise<void> {
  const token = tagsLatest.begin();
  if (!layout.open) {
    allTags.value = [];
    return;
  }
  try {
    const tags = await notesApi.tags();
    if (tagsLatest.isLatest(token)) allTags.value = tags;
  } catch {
    // 标签拉不到不影响导航
  }
}

/**
 * 标签重算带一点防抖（0.4.29）：notesApi.tags() 内部会 hydrateExcerpts，删除/移动后的
 * 路由切换瞬间立即重算会拿旧目录快照去读刚搬进回收站的路径，把缓存行又写回原位置。
 * 让结构操作先落定，再补标签。
 */
let tagTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleLoadTags(): void {
  if (tagTimer) clearTimeout(tagTimer);
  tagTimer = setTimeout(() => {
    tagTimer = null;
    void loadTags();
  }, 380);
}

onMounted(async () => {
  await loadTags();
  watch(() => sync.dataVersion, scheduleLoadTags);
});
watch(() => layout.open, scheduleLoadTags);
watch(() => route.fullPath, scheduleLoadTags);
onBeforeUnmount(() => {
  if (tagTimer) clearTimeout(tagTimer);
  tagTimer = null;
});

async function create(): Promise<void> {
  if (creating.value) return;
  creating.value = true;
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/notes/${res.note.id}?new=1`);
  } catch {
    ui.toast('新建失败，请稍后重试');
  } finally {
    creating.value = false;
  }
}

/** 导入完：树重取一次（新文件夹 / 新笔记要立刻看得见），标签也跟着重算 */
async function onImported(): Promise<void> {
  reloadToken.value += 1;
  await loadTags();
}

/**
 * 侧边栏宽度拖拽。
 *
 * 栏贴在视口左边，所以指针的 clientX 就是想要的宽度 —— 不用减去栏的 left，也不用记按下时的偏移，
 * 手柄始终跟着指针走。宽度写进 store 后就自动落到 --sidebar-w，主内容让位是同一个变量，
 * 这里不需要同步任何别的东西。
 */
function startResize(e: PointerEvent): void {
  if (e.button !== 0) return;
  // 必须吃掉 pointerdown 的默认行为。否则按住往左快拖时，指针一旦离开侧栏落到正文上，
  // Chromium 会把它当成「拖选那段文字」，发一个 dragstart 并立刻用 pointercancel 掐断
  // 整个指针序列 —— 表现是「往左拖到一半就停住，再拖没反应」（实测停在 391px）。
  // 往右拖之所以看不出问题，是因为指针始终在栏内，没发生这次命中判定。
  e.preventDefault();
  const handle = e.currentTarget as HTMLElement;
  // preventDefault 会挡掉点按聚焦这个默认行为，键盘操作要靠它，所以手动补回来
  handle.focus();
  // 捕获指针：手快速拖到栏外（甚至窗口外）也不丢事件
  handle.setPointerCapture(e.pointerId);
  layout.beginResize();
  const move = (ev: PointerEvent): void => layout.setWidth(ev.clientX);
  const finish = (): void => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', finish);
    handle.removeEventListener('pointercancel', finish);
    layout.commitWidth();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
}

/** 键盘备选：手柄拿到焦点后用左右方向键推，每次 16px */
const RESIZE_STEP = 16;

function onResizeKey(e: KeyboardEvent): void {
  const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (dir === 0) return;
  e.preventDefault();
  layout.setWidth(layout.width + dir * RESIZE_STEP);
  layout.commitWidth();
}
</script>

<template>
  <aside class="rail" aria-label="主导航">
    <div class="brand">
      <span class="logo" aria-hidden="true">
        <img :src="LOGO_SRC" alt="" width="28" height="28" />
      </span>
      <span class="name">DoNote</span>
      <button class="rail-close" type="button" aria-label="收起侧边栏" @click="layout.toggle()">
        <UiIcon name="sidebar" :size="18" />
      </button>
    </div>

    <form class="rail-search" role="search" @submit.prevent="search">
      <UiIcon name="search" :size="16" />
      <input
        v-model="keyword"
        type="search"
        placeholder="搜索笔记"
        aria-label="在侧边栏搜索笔记"
        @keydown.enter.prevent="search"
      />
    </form>

    <div class="new-row">
      <button class="new" type="button" :disabled="creating" @click="create">
        <UiIcon name="plus" :size="18" />
        新建笔记
      </button>
      <ImportButton compact label="导入" @done="onImported" />
      <button
        class="pick-toggle"
        :class="{ 'is-active': sidebarSelecting }"
        type="button"
        :aria-pressed="sidebarSelecting"
        :aria-label="sidebarSelecting ? '退出多选' : '多选笔记'"
        :title="sidebarSelecting ? '退出多选' : '多选笔记'"
        @click="toggleSelect"
      >
        <UiIcon :name="sidebarSelecting ? 'close' : 'check'" :size="17" />
      </button>
    </div>

    <nav class="nav">
      <template v-for="entry in entries" :key="entry.kind === 'tree' ? '__tree__' : entry.to">
        <template v-if="entry.kind === 'tree'">
          <SidebarTree v-if="layout.open" :reload-token="reloadToken" />
        </template>

        <RouterLink
          v-else
          :to="entry.to"
          class="nav-item"
          :class="{ 'is-active': entry.match(route.path) && route.path !== '/login' }"

        >
          <UiIcon :name="entry.icon === 'notes' ? 'list' : entry.icon === 'gear' ? 'settings' : entry.icon" :size="18" />
          {{ entry.label }}
        </RouterLink>
      </template>

      <!-- 标签：列出所有出现过的标签，点一个就只看带它的笔记。
           数据取 notesApi.tags()（走摘要那份缓存，不额外发请求），列表变了跟着刷。 -->
      <div v-if="layout.open && allTags.length" class="tag-block">
        <p class="tag-title">标签</p>
        <RouterLink
          v-for="tag in allTags"
          :key="tag.name"
          class="tag-item"
          :class="{ 'is-active': route.query.tag === tag.name }"
          :to="{ path: '/', query: { tag: tag.name } }"

        >
          <span class="tag-hash">#</span>
          <span class="tag-name">{{ tag.name }}</span>
          <span class="tag-count">{{ tag.count }}</span>
        </RouterLink>
      </div>
    </nav>

    <!-- 工具与设置：独立分组，与上面的笔记 / 文件夹列表明确区分；四行等高等距 -->
    <div class="rail-utility" role="navigation" aria-label="工具与设置">
      <RouterLink
        :to="trashItem.to"
        class="utility-item"
        :class="{ 'is-active': trashItem.match(route.path) && route.path !== '/login' }"
      >
        <UiIcon name="trash" :size="18" />
        <span>回收站</span>
      </RouterLink>
      <RouterLink
        :to="settingsItem.to"
        class="utility-item"
        :class="{ 'is-active': settingsItem.match(route.path) && route.path !== '/login' }"
      >
        <UiIcon name="settings" :size="18" />
        <span>设置</span>
      </RouterLink>
      <button type="button" class="utility-item" title="命令面板 (Ctrl+K / Ctrl+P)" @click="paletteState.open = true">
        <UiIcon name="command" :size="18" />
        <span>命令面板</span>
        <kbd>Ctrl K</kbd>
      </button>
      <button type="button" class="utility-item" title="快捷键总览 (?)" @click="helpState.open = true">
        <UiIcon name="keyboard" :size="18" />
        <span>快捷键</span>
        <kbd>?</kbd>
      </button>
    </div>

    <div class="rail-foot">
      <span class="hint">{{ dataPlaceText }}</span>
    </div>

    <ShortcutHelp :open="helpState.open" @close="helpState.open = false" />

    <!--
      宽度手柄。双击回到默认宽度，键盘左右方向键也能推。
    -->
    <div
      class="rail-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整侧边栏宽度"
      :aria-valuenow="layout.width"
      :aria-valuemin="layout.minWidth"
      :aria-valuemax="layout.maxWidth"
      tabindex="0"
      @pointerdown="startResize"
      @dblclick="layout.resetWidth()"
      @keydown="onResizeKey"
    />
  </aside>
</template>

<style scoped>
.rail {
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  z-index: 20;
  width: var(--sidebar-w);
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  padding: var(--sp-2) 12px;
  padding-top: calc(var(--sp-2) + var(--safe-top));
  background: var(--rail-bg);
  border-right: 1px solid var(--surface-border);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  transform: translateX(0);
  transition:
    transform var(--dur) var(--ease-smooth),
    background-color var(--dur) var(--ease-smooth);
}

/*
 * 收起：滑出画面，主内容靠 --content-offset 收回宽度
 */
html[data-sidebar='closed'] .rail {
  transform: translateX(-100%);
}

/*
 * 宽度手柄：骑在栏的右边界上（左右各占 3px），视觉上是一条 6px 的透明带，
 * 平时不可见、不占布局宽度，悬停 / 聚焦 / 拖拽时才亮出一条强调色细线。
 * touch-action 关掉是必须的 —— 否则触屏/精密触控板会把手势判成滚动，pointermove 直接断掉。
 */
.rail-resizer {
  position: absolute;
  top: 0;
  right: -3px;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  z-index: 2;
  outline: none;
}

.rail-resizer::after {
  content: '';
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 3px;
  width: 1px;
  border-radius: var(--r-pill);
  background: var(--accent);
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease-smooth);
}

.rail-resizer:hover::after,
.rail-resizer:focus-visible::after,
html[data-resizing] .rail-resizer::after {
  opacity: 0.5;
}

.brand {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 4px 8px 0;
}

.logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--r-xs);
  overflow: hidden;
  flex: none;
}

/* 图标自带蓝渐变底，容器不再叠一层 accent 底色 */
.logo img {
  display: block;
  width: 100%;
  height: 100%;
}

.name {
  font-size: var(--fs-md);
  font-weight: 680;
  letter-spacing: -0.01em;
  flex: 1 1 auto;
  min-width: 0;
}

.rail-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--r-xs);
  color: var(--text-2);
  flex: none;
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.rail-close:hover {
  background: var(--surface);
  color: var(--text);
}

.rail-search {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--r-sm);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  color: var(--text-2);
  flex: none;
}

.rail-search:focus-within {
  border-color: var(--accent-ring);
  color: var(--text);
}

.rail-search input {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  font-size: var(--fs-sm);
  color: var(--text);
  background: none;
  border: none;
}

.rail-search input:focus {
  outline: none;
}

.rail-search input::placeholder {
  color: var(--text-2);
  opacity: 0.75;
}

/* 新建笔记 + 导入：两个入口并排，导入只占一个方块 */
.new-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  flex: none;
}

/* 侧栏多选开关：与「导入」同一形制（38px 方块），进入多选后换成 × 并亮起强调色 */
.pick-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  flex: none;
  border-radius: var(--r-sm);
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  transition:
    background-color var(--dur-fast) var(--ease-smooth),
    border-color var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth);
}

.pick-toggle:hover {
  border-color: var(--accent-ring);
}

.pick-toggle.is-active {
  color: var(--accent);
  border-color: var(--accent-ring);
  background: var(--accent-soft);
}

.new {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  height: 38px;
  padding: 0 10px;
  border-radius: var(--r-sm);
  font-size: var(--fs-base);
  font-weight: 560;
  color: var(--on-accent);
  background: var(--accent);
  box-shadow: var(--shadow-1);
  transition:
    transform var(--dur-fast) var(--ease-spring),
    opacity var(--dur-fast) var(--ease-smooth);
}

.new:hover:not(:disabled) {
  transform: translateY(-1px);
}

.new:disabled {
  opacity: 0.6;
}

.nav {
  /*
   * 导航整体吃掉剩余高度：里面的树（SidebarTree）靠 flex:1 + overflow-y 自己滚，
   * 下面的 rail-foot 因此不用再靠 margin-top:auto 顶到底。
   */
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.nav-item {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--r-xs);
  font-size: var(--fs-sm);
  color: var(--text-2);
  text-decoration: none;
  transition:
    background-color var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth);
}

.nav-item svg {
  flex: none;
  opacity: 0.85;
}

.nav-item:hover {
  background: var(--surface);
  color: var(--text);
}

.nav-item.is-active {
  background: var(--rail-active);
  color: var(--text);
  font-weight: 600;
}

.nav-item.is-active svg {
  color: var(--accent);
  opacity: 1;
}

/* 底部工具区：四行（回收站 / 设置 / 命令面板 / 快捷键）同高、同内边距、同间距，
   用独立圆角浅底分组与上方笔记/文件夹列表区分；横向负外边距抵消容器内边距，与导航文字左对齐 */
.rail-utility {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 4px -4px 0;
  padding: 4px;
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--surface) 58%, transparent);
  border: 1px solid var(--surface-border);
}

.utility-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--r-xs);
  font-size: var(--fs-sm);
  text-align: left;
  text-decoration: none;
  color: var(--text-2);
  transition:
    background-color var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth);
}

.utility-item svg {
  flex: none;
  opacity: 0.85;
}

.utility-item:hover {
  background: var(--surface);
  color: var(--text);
}

.utility-item.is-active {
  background: var(--rail-active);
  color: var(--text);
  font-weight: 600;
}

.utility-item.is-active svg {
  color: var(--accent);
  opacity: 1;
}

.utility-item kbd {
  margin-left: auto;
  padding: 1px 7px;
  border-radius: var(--r-xs);
  background: var(--surface-2);
  border: 1px solid var(--surface-border);
  font-family: var(--font-mono);
  font-size: 11px;
}

.rail-foot {
  margin-top: auto;
  padding: 0 10px;
}

.hint {
  font-size: var(--fs-xs);
  color: var(--text-2);
  opacity: 0.75;
}

/* 标签块：与树同一档缩进，行内三段（# / 名字 / 计数） */
.tag-block {
  margin: 10px 0 2px;
  padding: 0 8px;
}

.tag-title {
  margin: 0 0 4px 4px;
  font-size: var(--fs-xs);
  color: var(--text-2);
  opacity: 0.8;
}

.tag-item {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  border-radius: var(--r-xs);
  font-size: var(--fs-sm);
  color: var(--text-2);
  text-decoration: none;
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.tag-item:hover {
  background: var(--surface);
  color: var(--text);
}

.tag-item.is-active {
  background: var(--rail-active);
  color: var(--accent);
}

.tag-hash {
  opacity: 0.6;
}

.tag-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-count {
  font-size: var(--fs-xs);
  opacity: 0.7;
}

/*
 * 触屏（平板 / 手机，<html data-touch> 由壳上报）。
 * 栏还是常驻的，只把行高抬到 40px —— 手指点 34px 高的行，两边各露一半是常事。
 */
html[data-touch='1'] .rail {
  padding-left: 10px;
  padding-right: 10px;
}

html[data-touch='1'] .rail-search {
  height: 38px;
}

html[data-touch='1'] .new {
  height: 42px;
}

html[data-touch='1'] .nav-item,
html[data-touch='1'] .tag-item,
html[data-touch='1'] .utility-item {
  height: 40px;
}

</style>
