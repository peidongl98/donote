<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { createLatest } from '@/utils/latest';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { foldersApi, notesApi } from '@/storage/notes';
import { useSelectionStore } from '@/stores/selection';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { flattenFolders } from '@/utils/folder-tree';
import { useLongPress } from '@/utils/long-press';
import AppHeader from '@/components/AppHeader.vue';
import AppDialog from '@/components/AppDialog.vue';
import DeskSkeleton from '@/components/DeskSkeleton.vue';
import UiIcon from '@/components/UiIcon.vue';
import BatchToolbar from '@/components/BatchToolbar.vue';
import NoteCard from '@/components/NoteCard.vue';
import NoteActionMenu from '@/components/NoteActionMenu.vue';
import SelectToggle from '@/components/SelectToggle.vue';
import EmptyState from '@/components/EmptyState.vue';
import { listConflicts } from '@/services/conflicts';
import { navArea } from '@/utils/overlay-state';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();
const sel = useSelectionStore();

/**
 * 正在看的是哪个文件夹。必须是响应式的：`/folders/:id` 是同一条路由记录，
 * 由 A 切到 B 时**组件被复用、不会重建**，写死在 setup 里的话地址栏变了、
 * 画面还是上一个文件夹（列表页点行看着正常，是因为那是另一次挂载）。
 */
const folderId = ref(String(route.params.id));
const folderName = ref('文件夹');
const folders = ref<FolderDTO[]>([]);
const notes = ref<NoteSummaryDTO[]>([]);
const loading = ref(true);
let loadedOnce = false;
/** 右键 / 「更多」打开的那篇笔记 */
const menuNote = ref<NoteSummaryDTO | null>(null);

/** 直系纯文件夹子项（旧页面目录由笔记代表，不算文件夹行） */
const subFolders = computed(() =>
  folders.value
    .filter(
      (folder) =>
        folder.page_id == null &&
        !folder.parent_note_id &&
        folder.parent_id === folderId.value,
    )
    .sort((a, b) => a.name.localeCompare(b.name, 'zh')),
);
const subtitle = computed(() => {
  const parts = [`${notes.value.length} 篇笔记`];
  if (subFolders.value.length) parts.push(`${subFolders.value.length} 个子文件夹`);
  return parts.join(' · ');
});

/* ------------------------------ 多选 ------------------------------ */

const selectedIds = computed(() => notes.value.map((n) => n.id).filter((id) => sel.has(id)));
const allIds = computed(() => notes.value.map((n) => n.id));
const batchTargets = computed(() => flattenFolders(folders.value));
const labelOf = (id: string): string => notes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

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

/** 顶栏「选择」：进入多选并选中第一条，见 HomeView 同名方法的说明 */
function startSelect(): void {
  if (sel.selecting) return;
  sel.enterSelecting('notes');
  const first = notes.value[0];
  if (first) sel.toggle(first.id);
}

function selectFromMenu(note: NoteSummaryDTO): void {
  menuNote.value = null;
  enterSelect(note.id);
}

function onBlank(): void {
  if (sel.selecting) sel.exitSelecting();
}

/** Shift+点击：从锚点整段选中；还没进多选就先进入再选 */
function onRange(id: string): void {
  if (!sel.selecting) sel.enterSelecting('notes');
  sel.selectRange(allIds.value, id);
}

const loadLatest = createLatest();
async function load(): Promise<void> {
  const id = folderId.value; // 记下这批结果属于哪个文件夹
  const token = loadLatest.begin();
  if (!loadedOnce) loading.value = true;
  try {
    const [list, noteList] = await Promise.all([
      foldersApi.list(),
      notesApi.list({ folder_id: id }),
    ]);
    // 拉到一半用户又切走了 / 又触发了新一轮重载：这批结果作废
    if (id !== folderId.value || !loadLatest.isLatest(token)) return;
    const folder = list.items.find((f) => f.id === id);
    if (!folder) {
      ui.toast('文件夹不存在');
      await router.replace('/folders');
      return;
    }
    folders.value = list.items;
    folderName.value = folder.name;
    notes.value = noteList.items;
    loadedOnce = true;
  } catch {
    ui.toast('加载失败');
  } finally {
    if (id === folderId.value) loading.value = false;
  }
}

async function create(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '', folder_id: folderId.value });
    await router.push(`/notes/${res.note.id}?new=1`);
  } catch {
    ui.toast('新建失败');
  }
}

/* 在此文件夹新建子文件夹 */
const folderOpen = ref(false);
const folderNameDraft = ref('');
const folderBusy = ref(false);

function openCreateFolder(): void {
  folderNameDraft.value = '';
  folderOpen.value = true;
}

async function submitCreateFolder(): Promise<void> {
  const name = folderNameDraft.value.trim();
  if (!name || folderBusy.value) return;
  folderBusy.value = true;
  try {
    await foldersApi.create({ name, parent_id: folderId.value });
    folderOpen.value = false;
    ui.toast('已创建子文件夹');
    await load();
  } catch (err) {
    ui.toast(err instanceof Error ? err.message : '创建失败');
  } finally {
    folderBusy.value = false;
  }
}

/** 有另一端版本的笔记 id（NoteCard 徽标） */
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
  const list = notes.value;
  if (!list.length) return;
  const next = Math.max(0, Math.min(list.length - 1, index));
  kbIndex.value = next;
  void nextTick(() => {
    const id = list[next]?.id;
    if (!id) return;
    document.querySelector(`[data-note-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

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

/** 列表快捷键：Ctrl/⌘+A 全选；↑/↓ 或 j/k 移动焦点，Home/End，Enter 打开，F2 重命名，Delete 删除 */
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
  const list = notes.value;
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

onMounted(() => {
  window.addEventListener('keydown', onWindowKey);
  void load();
  void loadConflicts();
  conflictPoll = setInterval(() => void loadConflicts(), 15000);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKey);
  if (conflictPoll) clearInterval(conflictPoll);
});

watch(
  () => notes.value.map((n) => n.id).join(','),
  () => {
    if (kbIndex.value >= notes.value.length) kbIndex.value = notes.value.length - 1;
  },
);

/**
 * 换文件夹：A → B 时组件被复用（同一条路由记录），不监听就没人去重取。
 * 与 `NoteEditView` 的同名处理是一回事 —— 两个带 param 的详情页都得管这件事；
 * 别的页面（`/`、`/trash`、`/settings`…）每次导航都是新挂载，不需要。
 */
watch(
  () => (route.name === 'folder' ? String(route.params.id) : ''),
  (id) => {
    if (!id || id === folderId.value) return;
    folderId.value = id;
    notes.value = []; // 先清空，免得旧文件夹的笔记在加载期间留在画面上
    loading.value = true;
    kbIndex.value = -1;
    void load();
    void loadConflicts();
  },
);

/** 缓存层在后台校验出云端有更新，列表跟着刷一次 */
watch(() => sync.dataVersion, () => {
  void load();
  void loadConflicts();
  kbIndex.value = -1;
});
</script>

<template>
  <div class="page page-full" @click.self="onBlank" @pointerenter="navArea.current = 'main'">
    <AppHeader
      :crumbs="[{ label: '文件夹', to: '/folders' }, { label: folderName }]"
      back
      back-to="/folders"
    >
      <template #actions>
        <SelectToggle
          v-if="!loading && notes.length"
          :selecting="sel.selecting"
          @start="startSelect"
          @exit="sel.exitSelecting()"
        />
        <button class="add" type="button" aria-label="在此文件夹新建子文件夹" title="新建子文件夹" @click="openCreateFolder">
          <UiIcon name="folderPlus" :size="20" />
        </button>
        <button class="add" type="button" aria-label="在此文件夹新建笔记" title="新建笔记" @click="create">
          <UiIcon name="plus" :size="20" />
        </button>
      </template>
    </AppHeader>

    <div class="page-body">
      <DeskSkeleton v-if="loading" kind="cards" :count="3" />
      <EmptyState
        v-else-if="!notes.length && !subFolders.length"
        title="这里还没有内容"
        hint="点右上角按钮，在这个文件夹里新建笔记或子文件夹"
      >
        <template #icon>
          <UiIcon name="folder" :size="24" />
        </template>
      </EmptyState>

      <p v-if="!loading && (notes.length || subFolders.length)" class="section-title">{{ subtitle }}</p>

      <div v-if="!loading && subFolders.length" class="stack subfolders">
        <RouterLink
          v-for="folder in subFolders"
          :key="folder.id"
          class="folder-row subfolder-row"
          :to="`/folders/${folder.id}`"
        >
          <span class="subfolder-ico" aria-hidden="true">📁</span>
          <span class="subfolder-name">{{ folder.name }}</span>
          <span class="subfolder-count mono">{{ folder.note_count }}</span>
        </RouterLink>
      </div>

      <div v-if="!loading && notes.length" class="stack notes-stack">
        <NoteCard
          v-for="(note, index) in notes"
          :key="note.id"
          :note="note"
          :selectable="sel.selecting"
          :selected="sel.has(note.id)"
          :focused="index === kbIndex"
          :conflict="conflictNoteIds.has(note.id)"
          @menu="onMenuOpen"
          @enter="enterSelect"
          @toggle="(id) => sel.toggle(id)"
          @range="onRange"
          @longpress="enterSelect($event.id)"
        />
      </div>
    </div>

    <BatchToolbar
      v-if="sel.selecting && sel.source === 'list'"
      context="notes"
      :ids="selectedIds"
      :all-ids="allIds"
      :label-of="labelOf"
      :targets="batchTargets"
      @done="load"
    />

    <NoteActionMenu
      :note="menuNote"
      :intent="menuIntent"
      :intent-seq="menuSeq"
      @close="onMenuClose"
      @done="load"
      @select="selectFromMenu"
    />

    <AppDialog
      :open="folderOpen"
      title="新建子文件夹"
      confirm-label="创建"
      :busy="folderBusy"
      @close="folderOpen = false"
      @confirm="submitCreateFolder"
    >
      <input
        v-model="folderNameDraft"
        class="dialog-input"
        type="text"
        placeholder="文件夹名称"
        maxlength="60"
        @keyup.enter="submitCreateFolder"
      />
    </AppDialog>
  </div>
</template>

<style scoped>
.subfolders {
  margin-bottom: var(--sp-2);
}

.subfolder-row {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 12px var(--sp-2);
  border-radius: var(--r-lg);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  color: var(--text);
  text-decoration: none;
}

.subfolder-row:hover {
  transform: translateY(-1px);
}

.subfolder-ico {
  flex: none;
  font-size: 16px;
}

.subfolder-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-base);
  font-weight: 560;
}

.subfolder-count {
  flex: none;
  font-size: 12px;
  color: var(--text-2);
}

.dialog-input {
  width: 100%;
  height: 44px;
  padding: 0 var(--sp-2);
  border-radius: var(--r-md);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  font-size: 15px;
}

.page-entry {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-top: var(--sp-2);
  padding: var(--sp-2);
  border-radius: var(--r-lg);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  color: var(--text);
  text-decoration: none;
  transition:
    transform var(--dur) var(--ease-spring),
    background-color var(--dur-fast) var(--ease-smooth);
}

.page-entry:hover {
  transform: translateY(-1px);
  background: var(--accent-soft);
}

.page-entry-ico {
  font-size: 20px;
  line-height: 1;
}

.page-entry-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.page-entry-title {
  font-size: var(--fs-base);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.page-entry-sub {
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.page-entry-go {
  flex: none;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--accent);
}

.add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill);
  color: var(--accent);
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.add:hover {
  background: var(--accent-soft);
}
</style>
