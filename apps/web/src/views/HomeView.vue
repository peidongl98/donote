<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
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

const route = useRoute();

const notes = ref<NoteSummaryDTO[]>([]);
const folders = ref<FolderDTO[]>([]);
const loading = ref(true);
const keyword = ref(String(route.query.q ?? '').trim());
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

/** 选中，但只认当前列表里还在的（搜索过滤 / 缓存刷新之后要忽略残留的 id） */
const selectedIds = computed(() => notes.value.map((n) => n.id).filter((id) => sel.has(id)));
const allIds = computed(() => notes.value.map((n) => n.id));
/** 笔记本身没有子树，任何文件夹都能当目标 */
const batchTargets = computed(() => flattenFolders(folders.value));
const labelOf = (id: string): string =>
  notes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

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
  const first = notes.value[0];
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

const folderNames = computed<Record<string, string>>(() =>
  Object.fromEntries(folders.value.map((f) => [f.id, f.name])),
);

const listLatest = createLatest();
async function load(): Promise<void> {
  const token = listLatest.begin();
  loading.value = true;
  try {
    const res = await notesApi.list({
      q: keyword.value.trim() || undefined,
      tag: activeTag.value || undefined,
    });
    // 连续输入搜索词 / 删除后重载可能并发，只认最后一次的结果
    if (!listLatest.isLatest(token)) return;
    notes.value = res.items;
    total.value = res.total;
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

const foldersLatest = createLatest();
async function loadFolders(): Promise<void> {
  const token = foldersLatest.begin();
  try {
    const res = await foldersApi.list();
    if (!foldersLatest.isLatest(token)) return;
    folders.value = res.items;
  } catch {
    // 文件夹拉取失败不影响笔记列表展示
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(keyword, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(load, 300);
});

async function create(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/notes/${res.note.id}`);
  } catch {
    ui.toast('新建失败，请稍后重试');
  }
}

/** 菜单里的重命名 / 移动 / 删除都会动到列表与文件夹计数，两个都要刷 */
function refresh(): void {
  void load();
  void loadFolders();
}

/** 缓存层在后台校验出云端有更新（别的设备改过），列表跟着刷一次 */
watch(() => sync.dataVersion, refresh);

onMounted(() => {
  loadFolders();
  load().then(hydrate);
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
  if (searchTimer) clearTimeout(searchTimer);
});
</script>

<template>
  <div class="page" @click.self="onBlank">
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

      <div class="search">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.6" />
          <path d="m16 16 4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
        <input v-model="keyword" type="search" placeholder="搜索标题或正文" aria-label="搜索笔记" />
        <!-- 篇数并进搜索框右侧：原来是单独一行「117 篇笔记」，白占一条横带 -->
        <span v-if="total" class="search-count">{{ total }} 篇</span>
      </div>

      <div class="list-wrap" @pointerenter="warmEditor">
        <EmptyState v-if="loading" loading title="加载中" />

        <EmptyState
          v-else-if="!notes.length"
          :title="keyword ? '没有匹配的笔记' : '还没有笔记'"
          :hint="keyword ? '换个关键词试试' : '随时记录，自动保存'"
        >
          <template #icon>
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
              <path
                d="M6 3.75h9.5a2.75 2.75 0 0 1 2.75 2.75v13.75H8.75A2.75 2.75 0 0 1 6 17.5V3.75Z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linejoin="round"
              />
              <path d="M9.5 9h5M9.5 12.5h5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </template>
          <button v-if="!keyword" class="btn-major" type="button" @click="create">写第一条笔记</button>
        </EmptyState>

        <div v-else class="stack">
          <NoteCard
            v-for="(note, index) in notes"
            :key="note.id"
            :note="note"
            :folder-name="note.path_label || (note.folder_id ? folderNames[note.folder_id] : null)"
            :selectable="sel.selecting"
            :selected="sel.has(note.id)"
            :class="{ pop: index < 6 }"
            :style="index < 6 ? { animationDelay: `${index * 40}ms` } : undefined"
            @menu="menuNote = $event"
            @enter="enterSelect"
            @toggle="onToggle"
            @range="sel.selectRange(allIds, $event)"
            @longpress="enterSelect($event.id)"
          />
        </div>
      </div>
    </div>

    <button v-if="!sel.selecting" class="fab" type="button" aria-label="新建笔记" @click="create">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path d="M12 6v12M6 12h12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      </svg>
    </button>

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
      @close="menuNote = null"
      @done="refresh"
      @select="selectFromMenu"
    />
  </div>
</template>

<style scoped>
.list-wrap {
  margin-top: 0;
}

/* 搜索框右侧的篇数：不参与输入区拉伸，窗口再窄也留在那一行的右端 */
.search-count {
  flex: none;
  padding-left: 4px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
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
