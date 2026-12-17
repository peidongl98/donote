<script setup lang="ts">
/**
 * 文件夹（移动端）。
 *
 * 手机上不做可展开的树：一层层点进去，顶栏给返回。树在窄屏里展开会横着溢出，
 * 而「进去 / 退回」本来就是手机最熟的两个手势。
 *
 * 交互与笔记列表一致：点按进入、长按弹操作菜单、左滑露出重命名/删除、
 * 顶栏「选择」进多选；右下角可以新建文件夹，进了某个文件夹后还能新建笔记 / 子文件夹。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { DavError, foldersApi, notesApi } from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { exportNotesToZip, zipFileName, type BatchExportFormat } from '@/services/export-batch';
import { deliverZip } from '@/services/export-save';
import { clearBackHandler, setBackHandler } from './back';
import MSheet, { type SheetItem } from './MSheet.vue';
import MInputSheet from './MInputSheet.vue';
import MNoteRow from './MNoteRow.vue';
import MFolderRow, { type FolderMenuMode } from './MFolderRow.vue';
import MNoteActions from './MNoteActions.vue';
import MFolderActions from './MFolderActions.vue';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();

const folders = ref<FolderDTO[]>([]);
const loading = ref(true);
/** 空串 = 根目录（显示文件夹清单）；否则显示这个文件夹里的子文件夹与笔记 */
const openedId = ref('');
const openedName = ref('');
const notes = ref<NoteSummaryDTO[]>([]);
const notesLoading = ref(false);

const current = computed(() => folders.value.find((f) => f.id === openedId.value) ?? null);
const children = computed(() =>
  folders.value
    .filter((f) => (f.parent_id ?? '') === openedId.value)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh')),
);
const visibleCount = computed(() => children.value.length + (openedId.value ? notes.value.length : 0));

function countOf(id: string): number {
  return folders.value.filter((f) => (f.parent_id ?? '') === id).length;
}

function folderMeta(folder: FolderDTO): string {
  const sub = countOf(folder.id);
  return `${folder.note_count} 篇${sub ? ` · ${sub} 个子文件夹` : ''}`;
}

/* ------------------------------ 数据 ------------------------------ */

async function loadFolders(): Promise<void> {
  try {
    folders.value = (await foldersApi.list()).items;
  } catch {
    ui.toast('文件夹读取失败');
  } finally {
    loading.value = false;
  }
}

async function loadNotes(): Promise<void> {
  if (!openedId.value) {
    notes.value = [];
    return;
  }
  notesLoading.value = true;
  try {
    notes.value = (await notesApi.list({ folder_id: openedId.value })).items;
  } catch {
    notes.value = [];
  } finally {
    notesLoading.value = false;
  }
}

async function reload(): Promise<void> {
  await loadFolders();
  if (!openedId.value) return;
  const here = folders.value.find((f) => f.id === openedId.value);
  if (!here) {
    closeFolder();
    return;
  }
  openedName.value = here.name;
  await loadNotes();
}

const OPENED_KEY = 'donote.mobile.folder';

/** 记住当前进到了哪个文件夹：去阅读页看一眼再返回，不该被弹回根目录 */
function remember(): void {
  try {
    sessionStorage.setItem(OPENED_KEY, JSON.stringify({ id: openedId.value, name: openedName.value }));
  } catch {
    /* 无痕模式等写不进去，只影响返回后记不记得位置 */
  }
}

function readRemembered(): { id: string; name: string } | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(OPENED_KEY) || 'null') as { id?: string; name?: string } | null;
    return raw?.id ? { id: raw.id, name: raw.name || '' } : null;
  } catch {
    return null;
  }
}

function forget(): void {
  try {
    sessionStorage.removeItem(OPENED_KEY);
  } catch {
    /* 同上 */
  }
}

function open(folder: FolderDTO): void {
  exitSelect();
  openedId.value = folder.id;
  openedName.value = folder.name;
  remember();
  void loadNotes();
}

function closeFolder(): void {
  exitSelect();
  openedId.value = '';
  openedName.value = '';
  notes.value = [];
  forget();
}

/** 返回上一级文件夹；已经在根目录就回列表 */
function back(): void {
  exitSelect();
  const parentId = current.value?.parent_id ?? '';
  if (!parentId) {
    closeFolder();
    return;
  }
  const parent = folders.value.find((f) => f.id === parentId);
  if (parent) open(parent);
  else closeFolder();
}

function openNote(note: NoteSummaryDTO): void {
  if (selecting.value) {
    toggleNote(note);
    return;
  }
  void router.push(`/m/note/${note.id}`);
}

onMounted(() => {
  const saved = readRemembered();
  if (saved) {
    openedId.value = saved.id;
    openedName.value = saved.name;
  }
  void reload();
});

watch(
  () => sync.dataVersion,
  () => void reload(),
);

/* ------------------------------ 多选 ------------------------------ */

const selecting = ref(false);
const pickedFolders = ref<Set<string>>(new Set());
const pickedNotes = ref<Set<string>>(new Set());
const pickedCount = computed(() => pickedFolders.value.size + pickedNotes.value.size);

function startSelect(): void {
  menuNote.value = null;
  menuFolder.value = null;
  selecting.value = true;
  pickedFolders.value = new Set();
  pickedNotes.value = new Set();
  if ('vibrate' in navigator) navigator.vibrate?.(8);
}

function enterSelectFolder(id: string): void {
  menuFolder.value = null;
  selecting.value = true;
  pickedFolders.value = new Set([...pickedFolders.value, id]);
  if ('vibrate' in navigator) navigator.vibrate?.(8);
}

function enterSelectNote(id: string): void {
  menuNote.value = null;
  selecting.value = true;
  pickedNotes.value = new Set([...pickedNotes.value, id]);
  if ('vibrate' in navigator) navigator.vibrate?.(8);
}

function toggleFolder(folder: FolderDTO): void {
  const next = new Set(pickedFolders.value);
  if (next.has(folder.id)) next.delete(folder.id);
  else next.add(folder.id);
  pickedFolders.value = next;
  if (!next.size && !pickedNotes.value.size) selecting.value = false;
}

function toggleNote(note: NoteSummaryDTO): void {
  const next = new Set(pickedNotes.value);
  if (next.has(note.id)) next.delete(note.id);
  else next.add(note.id);
  pickedNotes.value = next;
  if (!next.size && !pickedFolders.value.size) selecting.value = false;
}

function selectAll(): void {
  pickedFolders.value = new Set(children.value.map((f) => f.id));
  if (openedId.value) pickedNotes.value = new Set(notes.value.map((n) => n.id));
}

function exitSelect(): void {
  selecting.value = false;
  pickedFolders.value = new Set();
  pickedNotes.value = new Set();
}

/* ------------------------------ 单条操作 ------------------------------ */

const menuNote = ref<NoteSummaryDTO | null>(null);
const menuFolder = ref<FolderDTO | null>(null);
const folderMode = ref<FolderMenuMode>('menu');

function openFolderMenu(folder: FolderDTO, mode: FolderMenuMode): void {
  menuFolder.value = null;
  folderMode.value = mode;
  menuFolder.value = folder;
}

/** 左滑到底直接删笔记：进回收站，可恢复 */
async function quickDeleteNote(note: NoteSummaryDTO): Promise<void> {
  try {
    await notesApi.remove(note.id);
    if (pickedNotes.value.has(note.id)) toggleNote(note);
    ui.toast('已移入回收站', 2400);
    await reload();
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '删除失败');
  }
}

/* ------------------------------ 新建 / 批量操作 ------------------------------ */

type SheetMode = '' | 'fab' | 'actions' | 'export' | 'move' | 'remove';
const sheet = ref<SheetMode>('');
const prompt = ref<'' | 'newFolder'>('');
const moveItems = ref<SheetItem[]>([]);
const busy = ref(false);

const fabItems: SheetItem[] = [
  { key: 'newNote', label: '新建笔记' },
  { key: 'newFolder', label: '新建子文件夹' },
];

const exportItems: SheetItem[] = [
  { key: 'html', label: '网页（.html）' },
  { key: 'docx', label: 'Word（.docx）' },
];

const removeItems: SheetItem[] = [{ key: 'confirm', label: '移入回收站', danger: true }];

const batchItems = computed<SheetItem[]>(() => {
  const items: SheetItem[] = [];
  if (!pickedFolders.value.size && pickedNotes.value.size) {
    items.push({ key: 'export', label: '导出所选笔记' });
  }
  items.push({ key: 'move', label: '移动到文件夹' });
  items.push({ key: 'remove', label: '删除', danger: true });
  return items;
});

const sheetTitle = computed(() => {
  if (sheet.value === 'fab') return '新建';
  if (sheet.value === 'export') return '导出为';
  if (sheet.value === 'move') return '移动到';
  if (sheet.value === 'remove') return `删除所选 ${pickedCount.value} 项？`;
  if (sheet.value === 'actions') return `对所选 ${pickedCount.value} 项`;
  return '';
});

const sheetItems = computed<SheetItem[]>(() => {
  if (sheet.value === 'fab') return fabItems;
  if (sheet.value === 'actions') return batchItems.value;
  if (sheet.value === 'export') return exportItems;
  if (sheet.value === 'move') return moveItems.value;
  if (sheet.value === 'remove') return removeItems;
  return [];
});

function onSystemBack(): void {
  if (menuNote.value || menuFolder.value) {
    menuNote.value = null;
    menuFolder.value = null;
    return;
  }
  if (sheet.value) {
    sheet.value = '';
    return;
  }
  if (prompt.value) {
    prompt.value = '';
    return;
  }
  if (selecting.value) {
    exitSelect();
    return;
  }
  if (openedId.value) back();
}

watch([sheet, prompt, selecting, openedId, menuNote, menuFolder], () => {
  const active = Boolean(
    sheet.value || prompt.value || selecting.value || openedId.value || menuNote.value || menuFolder.value,
  );
  setBackHandler(active ? onSystemBack : null);
});

onUnmounted(() => clearBackHandler(onSystemBack));

function onFab(): void {
  if (openedId.value) sheet.value = 'fab';
  else prompt.value = 'newFolder';
}

async function submitNewFolder(name: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await foldersApi.create({ name, parent_id: openedId.value || null });
    prompt.value = '';
    ui.toast('已新建文件夹', 2200);
    await reload();
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建失败，稍后再试');
  } finally {
    busy.value = false;
  }
}

async function createNoteInFolder(): Promise<void> {
  sheet.value = '';
  try {
    const res = await notesApi.create({ folder_id: openedId.value || null });
    await router.push(`/m/edit/${res.note.id}`);
  } catch {
    ui.toast('新建失败，稍后再试');
  }
}

async function openMove(): Promise<void> {
  try {
    const res = await foldersApi.list();
    // 不能搬进选中的文件夹自己或它的子孙目录
    const banned = new Set<string>(pickedFolders.value);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of res.items) {
        if (f.parent_id && banned.has(f.parent_id) && !banned.has(f.id)) {
          banned.add(f.id);
          grew = true;
        }
      }
    }
    const byId = new Map(res.items.map((f) => [f.id, f]));
    const rows: SheetItem[] = [{ key: '__root__', label: '根目录' }];
    for (const f of res.items) {
      if (banned.has(f.id)) continue;
      const parent = f.parent_id ? byId.get(f.parent_id) : undefined;
      rows.push({ key: f.id, label: parent ? `${parent.name} / ${f.name}` : f.name });
    }
    moveItems.value = rows;
    sheet.value = 'move';
  } catch {
    ui.toast('文件夹读取失败');
  }
}

const labelOf = (id: string): string => notes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

async function doExport(format: BatchExportFormat): Promise<void> {
  sheet.value = '';
  if (busy.value) return;
  busy.value = true;
  try {
    const ids = [...pickedNotes.value];
    const result = await exportNotesToZip(ids, format, labelOf);
    const where = await deliverZip(zipFileName(), result.blob);
    const text =
      where === 'shared'
        ? `已交给系统分享：${result.count} 篇`
        : where === 'canceled'
          ? '已取消'
          : `已保存：${result.count} 篇`;
    ui.toast(text, 3000);
    exitSelect();
  } catch (err) {
    ui.toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败，稍后再试', 3600);
  } finally {
    busy.value = false;
  }
}

async function doMove(target: string): Promise<void> {
  sheet.value = '';
  const folderIds = [...pickedFolders.value];
  const noteIds = [...pickedNotes.value];
  const folder_id = target === '__root__' ? null : target;
  try {
    for (const id of folderIds) await foldersApi.move(id, folder_id);
    for (const id of noteIds) await notesApi.update(id, { folder_id });
    ui.toast(`已移动 ${folderIds.length + noteIds.length} 项`, 2400);
    exitSelect();
    await reload();
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '移动失败，稍后再试');
  }
}

async function doRemove(): Promise<void> {
  sheet.value = '';
  const folderIds = [...pickedFolders.value];
  const noteIds = [...pickedNotes.value];
  try {
    for (const id of folderIds) await foldersApi.trash(id);
    for (const id of noteIds) await notesApi.remove(id);
    ui.toast(`已移入回收站：${folderIds.length + noteIds.length} 项`, 2400);
    exitSelect();
    await reload();
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '删除失败，稍后再试');
  }
}

function onPick(key: string): void {
  if (sheet.value === 'fab') {
    if (key === 'newNote') void createNoteInFolder();
    else if (key === 'newFolder') {
      sheet.value = '';
      prompt.value = 'newFolder';
    }
    return;
  }
  if (sheet.value === 'actions') {
    if (key === 'export') sheet.value = 'export';
    else if (key === 'move') void openMove();
    else if (key === 'remove') sheet.value = 'remove';
    return;
  }
  if (sheet.value === 'export') void doExport(key as BatchExportFormat);
  else if (sheet.value === 'move') void doMove(key);
  else if (sheet.value === 'remove') void doRemove();
}
</script>

<template>
  <div class="m-folders">
    <header class="m-bar">
      <template v-if="selecting">
        <button type="button" class="m-action" @click="exitSelect">取消</button>
        <h1 class="m-title-center">已选 {{ pickedCount }} 项</h1>
        <span class="m-bar-gap" />
      </template>
      <template v-else>
        <button v-if="openedId" type="button" class="m-back" aria-label="返回" @click="back">
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
            <path d="M14.5 5.5 8 12l6.5 6.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <h1>{{ openedId ? openedName : '文件夹' }}</h1>
        <button v-if="visibleCount > 0" type="button" class="m-action" @click="startSelect">选择</button>
      </template>
    </header>

    <div class="m-body" :class="{ 'is-batch': selecting }">
      <div v-if="loading" class="m-empty">正在读取…</div>

      <!-- 根目录：文件夹清单 -->
      <template v-else-if="!openedId">
        <div v-if="!children.length" class="m-empty">
          <strong>还没有文件夹</strong>
          点右下角新建；长按文件夹可以重命名、移动或删除。
        </div>
        <MFolderRow
          v-for="folder in children"
          :key="folder.id"
          :folder="folder"
          :meta="folderMeta(folder)"
          :selecting="selecting"
          :picked="pickedFolders.has(folder.id)"
          @open="open"
          @toggle="toggleFolder"
          @menu="openFolderMenu"
        />
      </template>

      <!-- 进到某个文件夹：子文件夹 + 笔记 -->
      <template v-else>
        <div v-if="notesLoading" class="m-empty">正在读取…</div>
        <template v-else>
          <MFolderRow
            v-for="sub in children"
            :key="sub.id"
            :folder="sub"
            :meta="folderMeta(sub)"
            :selecting="selecting"
            :picked="pickedFolders.has(sub.id)"
            @open="open"
            @toggle="toggleFolder"
            @menu="openFolderMenu"
          />

          <div v-if="!notes.length && !children.length" class="m-empty">
            <strong>这里是空的</strong>
            点右下角可以在这里新建笔记。
          </div>

          <MNoteRow
            v-for="note in notes"
            :key="note.id"
            :note="note"
            :selecting="selecting"
            :picked="pickedNotes.has(note.id)"
            @open="openNote"
            @toggle="toggleNote"
            @menu="menuNote = $event"
            @remove="quickDeleteNote"
          />
        </template>
      </template>
    </div>

    <button
      v-if="!selecting"
      type="button"
      class="m-fab"
      :aria-label="openedId ? '新建' : '新建文件夹'"
      @click="onFab"
    >
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" aria-hidden="true">
        <path d="M12 5.5v13M5.5 12h13" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      </svg>
    </button>

    <div v-if="selecting" class="m-batch">
      <button type="button" :disabled="busy || !pickedCount" @click="sheet = 'actions'">
        {{ busy ? '处理中…' : '操作' }} · {{ pickedCount }}
      </button>
      <button type="button" @click="selectAll">全选</button>
    </div>

    <MSheet
      :open="sheet !== '' && sheet !== 'fab'"
      :title="sheetTitle"
      :items="sheetItems"
      @pick="onPick"
      @close="sheet = ''"
    />
    <MSheet
      :open="sheet === 'fab'"
      :title="sheetTitle"
      :items="fabItems"
      @pick="onPick"
      @close="sheet = ''"
    />

    <MInputSheet
      :open="prompt === 'newFolder'"
      :title="openedId ? '新建子文件夹' : '新建文件夹'"
      placeholder="文件夹名称"
      initial=""
      confirm-label="新建"
      @submit="submitNewFolder"
      @close="prompt = ''"
    />

    <MNoteActions
      :note="menuNote"
      @close="menuNote = null"
      @done="reload"
      @select="enterSelectNote"
    />
    <MFolderActions
      :folder="menuFolder"
      :initial-mode="folderMode"
      @close="menuFolder = null"
      @done="reload"
      @select="enterSelectFolder"
    />
  </div>
</template>

<style scoped>
.m-folders {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.m-batch {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(var(--m-tabbar) + var(--safe-bottom, 0px));
  z-index: 8;
  display: flex;
  gap: 10px;
  padding: 10px var(--m-pad);
  background: color-mix(in srgb, var(--bg, var(--surface)) 94%, transparent);
  border-top: 1px solid color-mix(in srgb, var(--surface-border) 55%, transparent);
}

.m-batch button {
  flex: 1 1 0;
  height: 46px;
  border-radius: 14px;
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
  background: var(--surface);
  border: 1px solid color-mix(in srgb, var(--surface-border) 70%, transparent);
}

.m-batch button:disabled {
  opacity: 0.45;
}

.m-batch button:first-child {
  color: var(--on-accent, #fff);
  background: var(--accent);
  border-color: transparent;
}
</style>
