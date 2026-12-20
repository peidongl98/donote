<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { foldersApi, hydrateExcerpts, notesApi } from '@/storage/notes';
import { useSelectionStore } from '@/stores/selection';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { flattenFolders } from '@/utils/folder-tree';
import { createLatest } from '@/utils/latest';
import { useLongPress } from '@/utils/long-press';
import AppHeader from '@/components/AppHeader.vue';
import BatchToolbar from '@/components/BatchToolbar.vue';
import NoteCard from '@/components/NoteCard.vue';
import NoteActionMenu from '@/components/NoteActionMenu.vue';
import SelectToggle from '@/components/SelectToggle.vue';
import EmptyState from '@/components/EmptyState.vue';
import ImportButton from '@/components/ImportButton.vue';
import DeskSkeleton from '@/components/DeskSkeleton.vue';
import UiIcon from '@/components/UiIcon.vue';
import { listConflicts } from '@/services/conflicts';
import { hydrateSearchBodiesOnce } from '@/services/sync-status';
import { parseSearchQuery, stripScopeToken, type SearchScope } from '@/utils/search-query';
import { navArea } from '@/utils/overlay-state';
import EmptyArt from '@/components/EmptyArt.vue';

const route = useRoute();

const notes = ref<NoteSummaryDTO[]>([]);
const folders = ref<FolderDTO[]>([]);
const loading = ref(true);
/** 首屏是否已完成过一轮加载：之后的 quiet 刷新不再把 loading 打回 true，避免闪骨架/空态 */
let loadedOnce = false;
const foldersReady = ref(false);
const keyword = ref(String(route.query.q ?? '').trim());
const searchInput = ref<HTMLInputElement | null>(null);
/** 搜索范围 chip */
const searchScope = ref<SearchScope>('all');
const SCOPES: Array<{ id: SearchScope; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'title', label: '标题' },
  { id: 'body', label: '正文' },
  { id: 'tag', label: '标签' },
];
/** 语法解析：tag:xxx / in:xxx（非法 token 当普通词） */
const parsedQuery = computed(() => parseSearchQuery(keyword.value));
/** 范围：`in:` 优先于 chip；无 `in:` 时用 chip */
const effectiveScope = computed<SearchScope>(() =>
  parsedQuery.value.scope !== 'all' ? parsedQuery.value.scope : searchScope.value,
);
/** 高亮只针对去掉语法 token 后的普通关键词 */
const highlightText = computed(() => parsedQuery.value.text);
function selectScope(id: SearchScope): void {
  searchScope.value = id;
  // 点 chip 时让 chip 接管范围：去掉输入里的 in:xxx，否则它会一直压着 chip
  if (parsedQuery.value.scope !== 'all') keyword.value = stripScopeToken(keyword.value);
}
/** 正文/标签渐进补齐提示（冷缓存时 hydrateSearchBodies 在后台跑） */
const hydratingBodies = ref(false);
/** 最近搜索（localStorage 最近 8 条） */
const RECENT_KEY = 'donote.recent-search';
const recents = ref<string[]>(readRecents());
const recentOpen = ref(false);
let recentTimer: ReturnType<typeof setTimeout> | null = null;

function readRecents(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
}

function saveRecents(): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recents.value));
  } catch {
    /* 无痕模式忽略 */
  }
}

function addRecent(term: string): void {
  const value = term.trim();
  if (!value) return;
  recents.value = [value, ...recents.value.filter((item) => item !== value)].slice(0, 8);
  saveRecents();
}

function removeRecent(term: string): void {
  recents.value = recents.value.filter((item) => item !== term);
  saveRecents();
}

function clearRecents(): void {
  recents.value = [];
  saveRecents();
}

function pickRecent(term: string): void {
  recentOpen.value = false;
  searchScope.value = 'all';
  keyword.value = term;
  addRecent(term);
}

function onSearchFocus(): void {
  recentOpen.value = !keyword.value.trim() && recents.value.length > 0;
}

function onSearchBlur(): void {
  window.setTimeout(() => {
    recentOpen.value = false;
  }, 120);
}
/** 侧栏点标签进来的：只看带这个标签的 */
const activeTag = ref(String(route.query.tag ?? '').trim());
const total = ref(0);
/** 右键 / 「更多」打开的那篇笔记 */
const menuNote = ref<NoteSummaryDTO | null>(null);

const router = useRouter();

function clearTag(): void {
  activeTag.value = '';
  void router.replace({ path: '/', query: keyword.value ? { q: keyword.value } : {} });
}
const ui = useUiStore();
const sync = useSyncStore();
const sel = useSelectionStore();

/* ------------------------------ 多选 ------------------------------ */

/** 按搜索范围 chip / tag: / in: 过滤服务器返回的结果（正文按摘要命中近似；标签按 tags） */
const visibleNotes = computed(() => {
  const parsed = parsedQuery.value;
  let list = notes.value;
  if (parsed.tags.length) {
    list = list.filter((n) =>
      parsed.tags.every((needle) => {
        const t = needle.toLowerCase();
        return n.tags.some((tag) => {
          const lower = tag.toLowerCase();
          return lower === t || lower.includes(t);
        });
      }),
    );
  }
  const kw = parsed.text.trim().toLowerCase();
  const scope = effectiveScope.value;
  if (!kw || scope === 'all') return list;
  if (scope === 'title') return list.filter((n) => n.title.toLowerCase().includes(kw));
  if (scope === 'body') return list.filter((n) => n.excerpt.toLowerCase().includes(kw));
  return list.filter((n) => n.tags.some((tag) => tag.toLowerCase().includes(kw)));
});

/** 有另一端版本的笔记 id（NoteCard 标题旁显示「有另一版本」徽标） */
const conflictNoteIds = ref<Set<string>>(new Set());
async function loadConflicts(): Promise<void> {
  const list = await listConflicts();
  conflictNoteIds.value = new Set(list.map((item) => item.note_id));
}

/* ------------------------------ 键盘导航 ------------------------------ */

const kbIndex = ref(-1);
const menuIntent = ref<'rename' | 'delete' | null>(null);
const menuSeq = ref(0);

function focusNoteAt(index: number): void {
  const list = visibleNotes.value;
  if (!list.length) return;
  const next = Math.max(0, Math.min(list.length - 1, index));
  kbIndex.value = next;
  void nextTick(() => {
    const id = list[next]?.id;
    if (!id) return;
    document.querySelector(`[data-note-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

/** F2 / Delete：直接弹已有重命名 / 删除确认框（复用 NoteActionMenu 的对话框） */
function openMenuIntent(note: NoteSummaryDTO, intent: 'rename' | 'delete'): void {
  menuNote.value = note;
  menuIntent.value = intent;
  menuSeq.value += 1;
}

function onMenuOpen(note: NoteSummaryDTO): void {
  menuIntent.value = null;
  menuNote.value = note;
}

function onMenuClose(): void {
  menuNote.value = null;
  menuIntent.value = null;
}

watch(
  () => visibleNotes.value.map((n) => n.id).join(','),
  () => {
    if (kbIndex.value >= visibleNotes.value.length) kbIndex.value = visibleNotes.value.length - 1;
  },
);

/** 选中，但只认当前列表里还在的（搜索过滤 / 缓存刷新之后要忽略残留的 id） */
const selectedIds = computed(() => visibleNotes.value.map((n) => n.id).filter((id) => sel.has(id)));
const allIds = computed(() => visibleNotes.value.map((n) => n.id));
/** 笔记本身没有子树，任何文件夹都能当目标 */
const batchTargets = computed(() => flattenFolders(folders.value));
const labelOf = (id: string): string =>
  visibleNotes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

/** 真·空库（用于首次使用引导，区别于搜索无结果） */
const isTrulyEmpty = computed(
  () =>
    !loading.value &&
    foldersReady.value &&
    !keyword.value.trim() &&
    !activeTag.value &&
    !visibleNotes.value.length &&
    !folders.value.length,
);

/** 长按：一次只可能有一条被按住，所以复用同一个计时器 */
const pressId = ref('');
const press = useLongPress(() => enterSelect(pressId.value));

function startPress(id: string, event: PointerEvent): void {
  pressId.value = id;
  press.start(event);
}

function enterSelect(id: string): void {
  if (!sel.selecting) sel.enterSelecting('notes');
  if (id) sel.toggle(id);
}

/**
 * 顶栏「选择」：进入多选并选中第一条。
 *
 * 不选任何一条的话，底下的批量栏会显示「已选 0 项」，所有操作都按不动 ——
 * 用户会以为按钮坏了。选上第一条，栏里的动作立刻可用，也给了 Shift 范围选的锚点。
 */
function startSelect(): void {
  if (sel.selecting) return;
  sel.enterSelecting('notes');
  const first = visibleNotes.value[0];
  if (first) sel.toggle(first.id);
}

/** 右键菜单里的「选择」：关菜单 + 从这一条开始多选 */
function selectFromMenu(note: NoteSummaryDTO): void {
  menuNote.value = null;
  enterSelect(note.id);
}

/** 点页面空白处退出多选（列表以外的区域） */
function onBlank(): void {
  if (sel.selecting) sel.exitSelecting();
}

/**
 * 鼠标一进列表区，就开始取编辑器那个 chunk（817KB）。
 *
 * 从「划过列表」到「真的点开某篇」通常有几百毫秒，正好够下载与解析；
 * 不这么做的话，点开笔记那一下要先等 chunk 到齐，白屏半秒。只跑一次。
 */
let editorWarmed = false;
function warmEditor(): void {
  if (editorWarmed) return;
  editorWarmed = true;
  setTimeout(() => void import('@/views/NoteEditView.vue'), 220);
}

function onPick(id: string): void {
  if (sel.selecting) sel.toggle(id);
  else enterSelect(id);
}

function onToggle(id: string): void {
  sel.toggle(id);
}

/** Shift+点击：从锚点整段选中；还没进多选就先进入再选 */
function onRange(id: string): void {
  if (!sel.selecting) sel.enterSelecting('notes');
  sel.selectRange(allIds.value, id);
}

const folderNames = computed<Record<string, string>>(() =>
  Object.fromEntries(folders.value.map((f) => [f.id, f.name])),
);

const listLatest = createLatest();
async function load(): Promise<void> {
  const token = listLatest.begin();
  if (!loadedOnce) loading.value = true;
  try {
    const parsed = parsedQuery.value;
    const res = await notesApi.list({
      q: parsed.text.trim() || undefined,
      tag: parsed.tags[0] || activeTag.value || undefined,
    });
    // 连续输入搜索词 / 删除后重载可能并发，只认最后一次的结果
    if (!listLatest.isLatest(token)) return;
    notes.value = res.items;
    total.value = res.total;
    loadedOnce = true;
  } catch {
    if (listLatest.isLatest(token)) ui.toast('笔记加载失败，请检查网络');
  } finally {
    if (listLatest.isLatest(token)) loading.value = false;
  }
}

/** 摘要要先读过正文才有，补齐一轮；补到了就再刷一次列表 */
let hydrating = false;
async function hydrate(): Promise<void> {
  if (hydrating) return;
  hydrating = true;
  try {
    if ((await hydrateExcerpts()) > 0) await load();
  } catch {
    // 摘要补齐失败不打扰用户，列表本身已经可用
  } finally {
    hydrating = false;
  }
}

/** 冷缓存逐批补齐正文/标签（0.4.29）：补到了就刷新结果，过程中显示提示 */
let bodiesHydrated = false;
async function hydrateBodies(): Promise<void> {
  if (bodiesHydrated || hydratingBodies.value) return;
  if (!parsedQuery.value.text.trim() && keyword.value.trim()) return; // 只搜 tag: 时不急着补正文
  bodiesHydrated = true;
  hydratingBodies.value = true;
  try {
    const n = await hydrateSearchBodiesOnce();
    if (n === null) bodiesHydrated = false; // 数据层还没提供 / 失败，下次再试
    else if (n > 0) await load();
  } finally {
    hydratingBodies.value = false;
  }
}

const foldersLatest = createLatest();
async function loadFolders(): Promise<void> {
  const token = foldersLatest.begin();
  try {
    const res = await foldersApi.list();
    if (!foldersLatest.isLatest(token)) return;
    folders.value = res.items;
  } catch {
    // 文件夹拉取失败不影响笔记列表展示
  } finally {
    if (foldersLatest.isLatest(token)) foldersReady.value = true;
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(keyword, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(load, 300);
  if (recentTimer) clearTimeout(recentTimer);
  const term = keyword.value.trim();
  if (term) {
    recentOpen.value = false;
    recentTimer = setTimeout(() => addRecent(term), 700);
  } else if (document.activeElement === searchInput.value && recents.value.length) {
    recentOpen.value = true;
  }
});

async function create(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/notes/${res.note.id}?new=1`);
  } catch {
    ui.toast('新建失败，请稍后重试');
  }
}

/** 菜单里的重命名 / 移动 / 删除都会动到列表与文件夹计数，两个都要刷 */
function refresh(): void {
  void load();
  void loadFolders();
  void loadConflicts();
}

/** 缓存层在后台校验出云端有更新（别的设备改过），列表跟着刷一次 */
watch(() => sync.dataVersion, () => {
  refresh();
  kbIndex.value = -1;
});

/** 列表空闲态快捷键：Ctrl/⌘+A 全选；↑/↓ 或 j/k 移动焦点，Home/End，Enter 打开，F2 重命名，Delete 删除 */
function onWindowKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return;
  if (event.ctrlKey || event.metaKey || event.altKey) {
    if (sel.selecting) return;
    const mod = event.ctrlKey || event.metaKey;
    if (!mod || event.altKey || event.key.toLowerCase() !== 'a') return;
    const active = document.activeElement as HTMLElement | null;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
    if (document.querySelector('.mask, .sheet-mask, [role="menu"], [role="dialog"]')) return;
    if (!allIds.value.length) return;
    event.preventDefault();
    sel.enterSelecting('notes');
    sel.selectAll(allIds.value);
    return;
  }
  if (sel.selecting) return;
  const active = document.activeElement as HTMLElement | null;
  if (
    active &&
    (active.tagName === 'INPUT' ||
      active.tagName === 'TEXTAREA' ||
      active.tagName === 'SELECT' ||
      active.isContentEditable ||
      active.closest('.ProseMirror'))
  ) {
    return;
  }
  if (document.querySelector('.mask, .sheet-mask, [role="menu"], [role="dialog"]')) return;
  if (navArea.current === 'sidebar') return;
  const list = visibleNotes.value;
  if (!list.length) return;
  const key = event.key;
  if (key === 'ArrowDown' || key === 'j') {
    event.preventDefault();
    focusNoteAt(kbIndex.value < 0 ? 0 : kbIndex.value + 1);
  } else if (key === 'ArrowUp' || key === 'k') {
    event.preventDefault();
    focusNoteAt(kbIndex.value < 0 ? 0 : kbIndex.value - 1);
  } else if (key === 'Home') {
    event.preventDefault();
    focusNoteAt(0);
  } else if (key === 'End') {
    event.preventDefault();
    focusNoteAt(list.length - 1);
  } else if (key === 'Enter' && kbIndex.value >= 0) {
    const note = list[kbIndex.value];
    if (!note) return;
    event.preventDefault();
    void router.push(`/notes/${note.id}`);
  } else if (key === 'F2' && kbIndex.value >= 0) {
    const note = list[kbIndex.value];
    if (!note) return;
    event.preventDefault();
    openMenuIntent(note, 'rename');
  } else if ((key === 'Delete' || key === 'Backspace') && kbIndex.value >= 0) {
    const note = list[kbIndex.value];
    if (!note) return;
    event.preventDefault();
    openMenuIntent(note, 'delete');
  } else if (key === 'Escape' && kbIndex.value >= 0) {
    kbIndex.value = -1;
  }
}

let conflictPoll: ReturnType<typeof setInterval> | null = null;
let hydrateTimer: ReturnType<typeof setTimeout> | null = null;

onMounted(() => {
  window.addEventListener('keydown', onWindowKey);
  loadFolders();
  loadConflicts();
  // 两轮补齐串行、并稍晚于首屏启动：刚删除/移动后立刻用旧目录缓存去读正文，会把已搬进
  // 回收站的路径重新写回缓存索引（恢复父目录被误判「已存在」）。等结构操作落定再补摘要。
  void load();
  hydrateTimer = setTimeout(() => {
    hydrateTimer = null;
    void (async () => {
      await hydrate();
      await hydrateBodies();
    })();
  }, 450);
  conflictPoll = setInterval(() => void loadConflicts(), 15000);
});

// 已经在首页时再用侧边栏搜一次，路由 query 变了但组件没重建，得跟着走
watch(
  () => route.query.q,
  (q) => {
    const term = String(q ?? '').trim();
    if (term && term !== keyword.value) keyword.value = term;
  },
);

// 侧栏换标签时路由变了但组件没重建，得跟着重取
watch(
  () => route.query.tag,
  (tag) => {
    activeTag.value = String(tag ?? '').trim();
    void load();
  },
);

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKey);
  if (searchTimer) clearTimeout(searchTimer);
  if (recentTimer) clearTimeout(recentTimer);
  if (conflictPoll) clearInterval(conflictPoll);
  if (hydrateTimer) clearTimeout(hydrateTimer);
});
</script>

<template>
  <div class="page" @click.self="onBlank" @pointerenter="navArea.current = 'main'">
    <AppHeader :crumbs="[{ label: '全部笔记' }]">
      <template #actions>
        <SelectToggle
          v-if="!loading && notes.length"
          :selecting="sel.selecting"
          @start="startSelect"
          @exit="sel.exitSelecting()"
        />
        <!-- 顶栏也放一个导入：拖放之外还得有个明确入口（触屏尤其）。多选时让位 -->
        <ImportButton v-if="!sel.selecting" label="导入" @done="refresh" />
      </template>
    </AppHeader>

    <div class="page-body">
      <!-- 侧栏点了标签：顶上挂一条筛选条，点 × 回到全部 -->
      <div v-if="activeTag" class="tag-filter">
        <span class="tag-filter-label">标签</span>
        <span class="tag-chip">
          #{{ activeTag }}
          <button type="button" aria-label="清除标签筛选" @click="clearTag">×</button>
        </span>
      </div>

      <div class="search-wrap">
        <div class="search">
          <UiIcon name="search" :size="18" />
          <input
            ref="searchInput"
            v-model="keyword"
            type="search"
            placeholder="搜索标题或正文"
            aria-label="搜索笔记"
            title="支持 tag:标签 与 in:title / in:body / in:tag 语法"
            autocomplete="off"
            @focus="onSearchFocus"
            @blur="onSearchBlur"
            @keydown.enter="addRecent(keyword); recentOpen = false"
          />
          <span v-if="hydratingBodies" class="hydrate-hint" role="status">正在补齐正文…</span>
          <!-- 篇数并进搜索框右侧：原来是单独一行「117 篇笔记」，白占一条横带 -->
          <span v-if="total" class="search-count">{{ effectiveScope === 'all' ? total : visibleNotes.length }} 篇</span>
        </div>

        <div v-if="keyword.trim()" class="search-filters" role="tablist" aria-label="搜索范围">
          <button
            v-for="item in SCOPES"
            :key="item.id"
            type="button"
            class="filter-chip"
            :class="{ 'is-active': effectiveScope === item.id }"
            role="tab"
            :aria-selected="effectiveScope === item.id"
            @click="selectScope(item.id)"
          >
            {{ item.label }}
          </button>
          <span v-if="parsedQuery.hasSyntax" class="filter-syntax-tip">
            <template v-if="parsedQuery.tags.length">标签：{{ parsedQuery.tags.map((t) => '#' + t).join(' ') }}</template>
            <template v-if="parsedQuery.tags.length && parsedQuery.scope !== 'all'"> · </template>
            <template v-if="parsedQuery.scope !== 'all'">范围：{{ SCOPES.find((s) => s.id === parsedQuery.scope)?.label }}</template>
          </span>
        </div>

        <div
          v-if="recentOpen && !keyword.trim() && recents.length"
          class="recent-panel glass"
          role="listbox"
          aria-label="最近搜索"
        >
          <div class="recent-head">
            <span>最近搜索</span>
            <button type="button" class="recent-clear" @mousedown.prevent @click="clearRecents">清空</button>
          </div>
          <div class="recent-item" v-for="term in recents" :key="term">
            <button type="button" class="recent-pick" @mousedown.prevent @click="pickRecent(term)">
              <UiIcon name="search" :size="14" />
              <span>{{ term }}</span>
            </button>
            <button
              type="button"
              class="recent-del"
              aria-label="删除最近搜索"
              @mousedown.prevent
              @click.stop="removeRecent(term)"
            >
              <UiIcon name="close" :size="12" />
            </button>
          </div>
        </div>
      </div>

      <div class="list-wrap" :class="{ 'is-searching': !!keyword.trim() }" @pointerenter="warmEditor">
        <DeskSkeleton v-if="loading" kind="cards" :count="4" />

        <section v-else-if="isTrulyEmpty" class="onboard" aria-label="首次使用引导">
          <div class="onboard-head">
            <span class="onboard-mark"><UiIcon name="note" :size="24" /></span>
            <div>
              <h2>开始使用 DoNote</h2>
              <p>三步就绪：写第一篇笔记、导入现有 Markdown，或连接你的网盘。</p>
            </div>
            <EmptyArt class="onboard-art" />
          </div>
          <div class="onboard-grid">
            <article class="onboard-card">
              <span class="onboard-ico"><UiIcon name="note" :size="20" /></span>
              <h3>新建第一篇笔记</h3>
              <p>随手记录，自动保存；之后还能嵌套子笔记。</p>
              <button type="button" class="btn-major" @click="create">新建笔记</button>
            </article>
            <article class="onboard-card">
              <span class="onboard-ico"><UiIcon name="upload" :size="20" /></span>
              <h3>导入现有文件</h3>
              <p>把本机 .md 或整个文件夹拖进来，自动整理成笔记。</p>
              <ImportButton label="导入文件" @done="refresh" />
            </article>
            <article class="onboard-card">
              <span class="onboard-ico"><UiIcon name="offlineCloud" :size="20" /></span>
              <h3>连接你的网盘</h3>
              <p>数据存在你自己的 WebDAV / 坚果云，换设备自动同步。</p>
              <button type="button" class="btn-ghost" @click="router.push('/settings')">连接网盘</button>
            </article>
          </div>
        </section>

        <EmptyState
          v-else-if="!visibleNotes.length"
          :title="keyword ? '没有匹配的笔记' : '还没有笔记'"
          :hint="keyword ? '换个关键词或搜索范围试试' : '随时记录，自动保存'"
        >
          <template #icon><UiIcon name="note" :size="24" /></template>
          <button v-if="!keyword" class="btn-major" type="button" @click="create">写第一条笔记</button>
        </EmptyState>

        <TransitionGroup v-else name="list" tag="div" class="stack">
          <NoteCard
            v-for="(note, index) in visibleNotes"
            :key="note.id"
            :note="note"
            :keyword="highlightText"
            :folder-name="note.path_label || (note.folder_id ? folderNames[note.folder_id] : null)"
            :selectable="sel.selecting"
            :selected="sel.has(note.id)"
            :focused="index === kbIndex"
            :conflict="conflictNoteIds.has(note.id)"
            @menu="onMenuOpen"
            @enter="enterSelect"
            @toggle="onToggle"
            @range="onRange"
            @longpress="enterSelect($event.id)"
          />
        </TransitionGroup>
      </div>
    </div>

    <Transition name="fab">
      <button v-if="!sel.selecting" class="fab" type="button" aria-label="新建笔记" @click="create">
        <UiIcon name="plus" :size="22" />
      </button>
    </Transition>

    <BatchToolbar
      v-if="sel.selecting && sel.source === 'list'"
      context="notes"
      :ids="selectedIds"
      :all-ids="allIds"
      :label-of="labelOf"
      :targets="batchTargets"
      @done="refresh"
    />

    <NoteActionMenu
      :note="menuNote"
      :intent="menuIntent"
      :intent-seq="menuSeq"
      @close="onMenuClose"
      @done="refresh"
      @select="selectFromMenu"
    />
  </div>
</template>

<style scoped>
.list-wrap {
  margin-top: 0;
}

/*
 * 搜索结果通常是一屏内的短列表，关掉卡片的 content-visibility：
 * 既能立刻让结果全部参与绘制（滚动条长度准确），也避免屏幕外卡片被跳过绘制后
 * innerText / 复制等读取拿到空标题。普通大列表仍保留 content-visibility: auto。
 */
.list-wrap.is-searching :deep(.card) {
  content-visibility: visible;
  contain-intrinsic-size: none;
}

/* 搜索框右侧的篇数：不参与输入区拉伸，窗口再窄也留在那一行的右端 */
.search-count {
  flex: none;
  padding-left: 4px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}

.hydrate-hint {
  flex: none;
  padding: 2px 8px;
  border-radius: var(--r-pill);
  font-size: var(--fs-xs);
  color: var(--accent);
  background: var(--accent-soft);
}

.filter-syntax-tip {
  display: inline-flex;
  align-items: center;
  padding: 0 4px;
  font-size: var(--fs-xs);
  color: var(--text-2);
}

/* 列表项错位淡入 */
.pop {
  animation: pop-in var(--dur-slow) var(--ease-smooth) both;
}

@keyframes pop-in {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.search-wrap {
  position: relative;
}

.search-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: var(--sp-1);
}

.filter-chip {
  height: 30px;
  padding: 0 12px;
  border-radius: var(--r-pill);
  font-size: var(--fs-sm);
  color: var(--text-2);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  transition:
    background-color var(--dur-fast) var(--ease-smooth),
    color var(--dur-fast) var(--ease-smooth),
    border-color var(--dur-fast) var(--ease-smooth);
}

.filter-chip:hover {
  background: var(--accent-soft);
  color: var(--text);
}

.filter-chip.is-active {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.recent-panel {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  z-index: 18;
  padding: var(--sp-1);
  border-radius: var(--r-lg);
  background: var(--glass-bg);
  box-shadow: var(--shadow-2);
}

.recent-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 6px 6px;
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.recent-clear {
  padding: 2px 8px;
  border-radius: var(--r-pill);
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.recent-clear:hover {
  background: var(--accent-soft);
  color: var(--text);
}

.recent-item {
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: var(--r-md);
}

.recent-pick {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--r-md);
  font-size: var(--fs-sm);
  color: var(--text);
  text-align: left;
}

.recent-pick span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent-pick:hover {
  background: var(--accent-soft);
}

.recent-del {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--r-pill);
  color: var(--text-2);
}

.recent-del:hover {
  background: var(--accent-soft);
  color: var(--text);
}

.onboard {
  padding: var(--sp-2) 0;
}

.onboard-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-bottom: var(--sp-2);
}

.onboard-art {
  flex: none;
  width: 200px;
  margin-left: auto;
}

@media (max-width: 820px) {
  .onboard-art {
    display: none;
  }
}

.onboard-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  border-radius: var(--r-lg);
  background: var(--accent-soft);
  color: var(--accent);
}

.onboard-head h2 {
  font-size: var(--fs-lg);
  font-weight: 650;
}

.onboard-head p {
  margin-top: 4px;
  font-size: var(--fs-sm);
  color: var(--text-2);
}

.onboard-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--sp-2);
}

.onboard-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--sp-1);
  padding: var(--sp-2);
  border-radius: var(--r-xl);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  box-shadow: var(--shadow-1);
  transition:
    transform var(--dur) var(--ease-spring),
    box-shadow var(--dur) var(--ease-smooth);
}

.onboard-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-2);
}

.onboard-ico {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--r-md);
  background: var(--accent-soft);
  color: var(--accent);
}

.onboard-card h3 {
  font-size: var(--fs-base);
  font-weight: 620;
}

.onboard-card p {
  flex: 1 1 auto;
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--text-2);
}

.onboard-card .btn-major,
.onboard-card .btn-ghost {
  height: 38px;
  padding: 0 var(--sp-2);
  font-size: var(--fs-sm);
}

.fab {
  position: fixed;
  /* 贴着内容列的右缘；窗口比内容列窄时退化成普通的右下角悬浮按钮 */
  right: max(var(--sp-3), calc((100vw - var(--content-offset) - var(--content-max)) / 2 + var(--sp-3)));
  bottom: var(--sp-4);
  z-index: 7;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  border-radius: var(--r-pill);
  background: var(--accent);
  color: var(--on-accent);
  box-shadow: var(--shadow-2);
  transition:
    right var(--dur) var(--ease-smooth),
    transform var(--dur) var(--ease-spring),
    box-shadow var(--dur) var(--ease-smooth);
}

.fab:hover {
  transform: translateY(-2px);
}

.fab:active {
  transform: scale(0.94);
}

/* 触屏：贴到底部的悬浮按钮要给系统手势条让位，否则会被盖住一半 */
html[data-touch='1'] .fab {
  right: var(--sp-2);
  bottom: calc(var(--sp-3) + var(--safe-bottom));
}

.tag-filter {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: var(--sp-1);
}

.tag-filter-label {
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px 0 10px;
  border-radius: var(--r-pill);
  font-size: var(--fs-sm);
  color: var(--accent);
  background: var(--accent-soft);
}

.tag-chip button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--r-pill);
  font-size: 14px;
  line-height: 1;
  color: inherit;
}

.tag-chip button:hover {
  background: var(--surface);
}
</style>
