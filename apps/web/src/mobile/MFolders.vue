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
import { DavError, decodeId, foldersApi, notesApi } from '@/storage/notes';
import { createLatest } from '@/utils/latest';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { exportNotesToZip, zipFileName, type BatchExportFormat } from '@/services/export-batch';
import { deliverZip } from '@/services/export-save';
import { runOptimistic } from '@/services/optimistic';
import { clearBackHandler, setBackHandler } from './back';
import MSheet, { type SheetItem } from './MSheet.vue';
import MPathBar from './MPathBar.vue';
import MSectionHeader from './MSectionHeader.vue';
import MSharePanel from './MSharePanel.vue';
import MIcon from './MIcon.vue';
import MInputSheet from './MInputSheet.vue';
import { haptic } from './haptic';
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
/**
 * 所有页面（目录里有 index.md）的笔记 id。notesApi.list 会把页面也作为一条笔记返回，
 * 而页面在列表里由它的目录行代表 —— 这里必须把重复的笔记行剔掉（与桌面侧栏同一口径）。
 */
const allPageIds = computed(
  () => new Set(folders.value.map((f) => f.page_id).filter((id): id is string => !!id)),
);
/** 当前本层真正要列出的笔记：排除各页面自己的 index.md */
const visibleNotes = computed(() =>
  notes.value.filter((n) => !allPageIds.value.has(n.id) && n.id !== current.value?.page_id),
);
const currentIsPage = computed(() => !!current.value?.page_id);

const visibleCount = computed(() => children.value.length + (openedId.value ? visibleNotes.value.length : 0));

function countOf(id: string): number {
  return folders.value.filter((f) => (f.parent_id ?? '') === id).length;
}

function folderMeta(folder: FolderDTO): string {
  const sub = countOf(folder.id);
  return `${folder.note_count} 篇${sub ? ` · ${sub} 个子文件夹` : ''}`;
}

/** 页面行（目录里有 index.md）：元信息是「页面 · N 个子项」 */
function pageMeta(folder: FolderDTO): string {
  const total = folder.note_count + countOf(folder.id);
  return total ? `页面 · ${total} 个子项` : '页面';
}

function hasPageChild(list: FolderDTO[]): boolean {
  return list.some((f) => !!f.page_id);
}

/* ------------------------------ 数据 ------------------------------ */

const foldersLatest = createLatest();
async function loadFolders(): Promise<void> {
  const token = foldersLatest.begin();
  try {
    const res = await foldersApi.list();
    if (!foldersLatest.isLatest(token)) return;
    folders.value = res.items;
  } catch {
    if (foldersLatest.isLatest(token)) ui.toast('文件夹读取失败');
  } finally {
    if (foldersLatest.isLatest(token)) loading.value = false;
  }
}

const notesLatest = createLatest();
async function loadNotes(): Promise<void> {
  const token = notesLatest.begin();
  const folderId = openedId.value;
  if (!folderId) {
    notes.value = [];
    notesLoading.value = false;
    return;
  }
  notesLoading.value = true;
  try {
    const res = await notesApi.list({ folder_id: folderId });
    // 连续切换文件夹时，只认最后一次请求的结果（旧文件夹的慢响应不许落到新文件夹上）
    if (!notesLatest.isLatest(token)) return;
    notes.value = res.items;
  } catch {
    if (notesLatest.isLatest(token)) notes.value = [];
  } finally {
    if (notesLatest.isLatest(token)) notesLoading.value = false;
  }
}

async function reload(): Promise<void> {
  // 文件夹清单与本层笔记并行取：串行会让「进入文件夹」多等一整轮
  await Promise.all([loadFolders(), openedId.value ? loadNotes() : Promise.resolve()]);
  if (!openedId.value) return;
  const here = folders.value.find((f) => f.id === openedId.value);
  if (!here) {
    closeFolder();
    return;
  }
  openedName.value = here.name;
}

/** 路径条：全部 / 祖先层 / 当前层 */
const crumbs = computed<Array<{ id: string; name: string }>>(() => {
  const out: Array<{ id: string; name: string }> = [{ id: '', name: '全部' }];
  if (!openedId.value) return out;
  const chain: FolderDTO[] = [];
  let cur = folders.value.find((f) => f.id === openedId.value);
  let guard = 0;
  while (cur && guard < 20) {
    chain.unshift(cur);
    cur = cur.parent_id ? folders.value.find((f) => f.id === cur!.parent_id) : undefined;
    guard += 1;
  }
  for (const folder of chain) out.push({ id: folder.id, name: folder.name });
  if (chain.length === 0) out.push({ id: openedId.value, name: openedName.value });
  return out;
});

function pickCrumb(id: string): void {
  if (!id) {
    closeFolder();
    return;
  }
  const folder = folders.value.find((f) => f.id === id);
  if (folder) open(folder);
}

/** 文件夹行下方的前三个子文件夹名预览（多了用 +N 收尾） */
function previewOf(folder: FolderDTO): string {
  const subs = childrenOf(folder.id);
  if (!subs.length) return '';
  const names = subs.slice(0, 3).map((f) => f.name);
  const rest = subs.length - names.length;
  return rest > 0 ? `${names.join(' · ')} · +${rest}` : names.join(' · ');
}

function childrenOf(id: string): FolderDTO[] {
  return folders.value
    .filter((f) => (f.parent_id ?? '') === id)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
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

/** 目录行的主操作：有 index.md 的目录是一个页面 → 打开那篇笔记；纯文件夹 → 进去 */
function openRow(folder: FolderDTO): void {
  if (folder.page_id) {
    void router.push(`/m/note/${folder.page_id}`);
    return;
  }
  open(folder);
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
  haptic(8);
}

function enterSelectFolder(id: string): void {
  menuFolder.value = null;
  selecting.value = true;
  pickedFolders.value = new Set([...pickedFolders.value, id]);
  haptic(8);
}

function enterSelectNote(id: string): void {
  menuNote.value = null;
  selecting.value = true;
  pickedNotes.value = new Set([...pickedNotes.value, id]);
  haptic(8);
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
  if (openedId.value) pickedNotes.value = new Set(visibleNotes.value.map((n) => n.id));
}

function exitSelect(): void {
  selecting.value = false;
  pickedFolders.value = new Set();
  pickedNotes.value = new Set();
}

/* ------------------------------ 单条操作 ------------------------------ */

const menuNote = ref<NoteSummaryDTO | null>(null);
const menuFolder = ref<FolderDTO | null>(null);
const shareNote = ref<NoteSummaryDTO | null>(null);
const folderMode = ref<FolderMenuMode>('menu');

function openFolderMenu(folder: FolderDTO, mode: FolderMenuMode): void {
  menuFolder.value = null;
  folderMode.value = mode;
  menuFolder.value = folder;
}

/** 左滑到底直接删笔记：进回收站，可恢复。界面先移除，网盘的读改写放后台 */
function quickDeleteNote(note: NoteSummaryDTO): void {
  runOptimistic({
    paths: [decodeId(note.id)],
    run: () => notesApi.remove(note.id),
    done: '已移入回收站',
    fail: '删除失败，条目已恢复',
  });
}

/* ------------------------------ 新建 / 批量操作 ------------------------------ */

type SheetMode = '' | 'actions' | 'export' | 'move' | 'remove';
const sheet = ref<SheetMode>('');
const prompt = ref<'' | 'newFolder'>('');
const moveItems = ref<SheetItem[]>([]);
const busy = ref(false);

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
  items.push({ key: 'selectAll', label: '全选' });
  return items;
});

const sheetTitle = computed(() => {
  if (sheet.value === 'export') return '导出为';
  if (sheet.value === 'move') return '移动到';
  if (sheet.value === 'remove') return `删除所选 ${pickedCount.value} 项？`;
  if (sheet.value === 'actions') return `对所选 ${pickedCount.value} 项`;
  return '';
});

const sheetItems = computed<SheetItem[]>(() => {
  if (sheet.value === 'actions') return batchItems.value;
  if (sheet.value === 'export') return exportItems;
  if (sheet.value === 'move') return moveItems.value;
  if (sheet.value === 'remove') return removeItems;
  return [];
});

function onSystemBack(): void {
  if (shareNote.value) {
    shareNote.value = null;
    return;
  }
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

watch([sheet, prompt, selecting, openedId, menuNote, menuFolder, shareNote], () => {
  const active = Boolean(
    sheet.value ||
      prompt.value ||
      selecting.value ||
      openedId.value ||
      menuNote.value ||
      menuFolder.value ||
      shareNote.value,
  );
  setBackHandler(active ? onSystemBack : null);
});

onUnmounted(() => clearBackHandler(onSystemBack));

const fabOpen = ref(false);

function createNoteHere(): void {
  fabOpen.value = false;
  void createNoteInFolder();
}

function newFolderHere(): void {
  fabOpen.value = false;
  prompt.value = 'newFolder';
}

function openShare(note: NoteSummaryDTO | null): void {
  if (!note) return;
  shareNote.value = note;
}

/** 多选分享：单篇直接开分享面板，多篇走 ZIP */
function sharePicked(): void {
  const notesOnly = pickedNotes.value.size;
  if (pickedFolders.value.size) {
    ui.toast('文件夹不能分享，只选笔记试试', 2200);
    return;
  }
  if (!notesOnly) return;
  if (notesOnly === 1) {
    const id = [...pickedNotes.value][0];
    exitSelect();
    openShare(visibleNotes.value.find((n) => n.id === id) ?? null);
    return;
  }
  sheet.value = 'export';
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
  try {
    const res = await notesApi.create({ folder_id: openedId.value || null });
    await router.push(`/m/edit/${res.note.id}`);
  } catch {
    ui.toast('新建失败，稍后再试');
  }
}

/** 新建子页面（目录 + index.md）：与桌面侧栏同一模型，落在当前目录下 */
async function createPageHere(): Promise<void> {
  fabOpen.value = false;
  try {
    const res = await notesApi.createPage({ parent_dir: openedId.value ? decodeId(openedId.value) : '' });
    await router.push(`/m/edit/${res.note.id}`);
  } catch {
    ui.toast('新建页面失败，稍后再试');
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

const labelOf = (id: string): string => visibleNotes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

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

function doRemove(): void {
  sheet.value = '';
  const folderIds = [...pickedFolders.value];
  const noteIds = [...pickedNotes.value];
  exitSelect();
  runOptimistic({
    paths: [...folderIds, ...noteIds].map(decodeId),
    tree: true,
    run: async () => {
      for (const id of folderIds) await foldersApi.trash(id);
      for (const id of noteIds) await notesApi.remove(id);
    },
    done: `已移入回收站：${folderIds.length + noteIds.length} 项`,
    fail: '删除失败，条目已恢复',
  });
}

function onPick(key: string): void {
  if (sheet.value === 'actions') {
    if (key === 'export') sheet.value = 'export';
    else if (key === 'move') void openMove();
    else if (key === 'remove') sheet.value = 'remove';
    else if (key === 'selectAll') {
      selectAll();
      sheet.value = '';
    }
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
          <MIcon name="chevron" :size="24" :stroke="1.9" class="back-ico" />
        </button>
        <h1 :class="{ 'is-sub': openedId }">{{ openedId ? openedName : '文件夹' }}</h1>
        <button v-if="visibleCount > 0" type="button" class="m-action" @click="startSelect">选择</button>
      </template>
    </header>

    <div class="m-body" :class="{ 'is-batch': selecting }">
      <div v-if="loading" class="m-empty">正在读取…</div>

      <!-- 根目录：文件夹清单 -->
      <template v-else-if="!openedId">
        <div v-if="!children.length" class="m-empty">
          <span class="m-empty-ico" aria-hidden="true"><MIcon name="folder" :size="30" /></span>
          <strong>还没有文件夹</strong>
          点右下角新建；长按文件夹可以重命名、移动或删除。
          <button type="button" class="m-empty-btn" @click="newFolderHere">新建文件夹</button>
        </div>
        <template v-else>
          <MSectionHeader :label="hasPageChild(children) ? '页面与文件夹' : '文件夹'" :count="children.length" />
          <div class="m-card">
            <MFolderRow
              v-for="folder in children"
              :key="folder.id"
              :folder="folder"
              :meta="folder.page_id ? pageMeta(folder) : folderMeta(folder)"
              :preview="folder.page_id ? '' : previewOf(folder)"
              :selecting="selecting"
              :picked="pickedFolders.has(folder.id)"
              @open="openRow"
              @drill="open"
              @toggle="toggleFolder"
              @menu="openFolderMenu"
            />
          </div>
        </template>
      </template>

      <!-- 进到某个文件夹：路径条 + 子文件夹组 + 笔记组 -->
      <div v-else :key="openedId" class="folder-pane">
        <MPathBar :items="crumbs" @pick="pickCrumb" />

        <div v-if="notesLoading" class="m-empty">正在读取…</div>
        <template v-else>
          <template v-if="children.length">
            <MSectionHeader :label="hasPageChild(children) ? '页面与文件夹' : '子文件夹'" :count="children.length" />
            <div class="m-card">
              <MFolderRow
                v-for="sub in children"
                :key="sub.id"
                :folder="sub"
                :meta="sub.page_id ? pageMeta(sub) : folderMeta(sub)"
                :preview="sub.page_id ? '' : previewOf(sub)"
                :selecting="selecting"
                :picked="pickedFolders.has(sub.id)"
                @open="openRow"
                @drill="open"
                @toggle="toggleFolder"
                @menu="openFolderMenu"
              />
            </div>
          </template>

          <template v-if="visibleNotes.length">
            <MSectionHeader label="笔记" :count="visibleNotes.length" />
            <div class="m-card">
              <MNoteRow
                v-for="note in visibleNotes"
                :key="note.id"
                :note="note"
                :selecting="selecting"
                :picked="pickedNotes.has(note.id)"
                @open="openNote"
                @toggle="toggleNote"
                @menu="menuNote = $event"
                @remove="quickDeleteNote"
              />
            </div>
          </template>

          <div v-if="!visibleNotes.length && !children.length" class="m-empty">
            <template v-if="currentIsPage">
              <span class="m-empty-ico" aria-hidden="true"><MIcon name="note" :size="30" /></span>
              <strong>这个页面下还没有子项</strong>
              新建子页面或子笔记，它们会嵌套在这个页面下面。
              <button type="button" class="m-empty-btn" @click="createPageHere">新建子页面</button>
            </template>
            <template v-else>
              <span class="m-empty-ico" aria-hidden="true"><MIcon name="folder" :size="30" /></span>
              <strong>这里还没有内容</strong>
              在这个文件夹里新建第一篇笔记。
              <button type="button" class="m-empty-btn" @click="createNoteHere">新建笔记</button>
            </template>
          </div>
        </template>
      </div>
    </div>

    <div v-if="!selecting" class="m-fab-wrap" :class="{ 'is-open': fabOpen }">
      <button
        v-if="fabOpen"
        type="button"
        class="m-fab-pill"
        :style="{ animationDelay: '80ms' }"
        @click="createPageHere"
      >
        <MIcon name="pagePlus" :size="18" />
        {{ openedId ? '新建子页面' : '新建页面' }}
      </button>
      <button
        v-if="fabOpen"
        type="button"
        class="m-fab-pill"
        :style="{ animationDelay: '40ms' }"
        @click="newFolderHere"
      >
        <MIcon name="folderPlus" :size="18" />
        {{ openedId ? '新建子文件夹' : '新建文件夹' }}
      </button>
      <button
        type="button"
        v-if="fabOpen"
        class="m-fab-pill"
        :style="{ animationDelay: '0ms' }"
        @click="createNoteHere"
      >
        <MIcon name="note" :size="18" />
        {{ openedId ? '在此新建笔记' : '新建笔记' }}
      </button>
      <button
        type="button"
        class="m-fab"
        :aria-label="openedId ? '新建' : '新建文件夹'"
        :aria-expanded="fabOpen"
        @click="fabOpen = !fabOpen"
      >
        <MIcon name="plus" :size="26" :stroke="2" />
      </button>
    </div>

    <!-- 多选操作条：移动 / 分享 / 删除 / 更多 -->
    <div v-if="selecting" class="m-batch">
      <button type="button" :disabled="busy || !pickedCount" @click="openMove">
        <MIcon name="move" :size="20" />
        <span>移动</span>
      </button>
      <button type="button" :disabled="!pickedNotes.size" @click="sharePicked">
        <MIcon name="share" :size="20" />
        <span>分享</span>
      </button>
      <button type="button" class="is-danger" :disabled="!pickedCount" @click="sheet = 'remove'">
        <MIcon name="delete" :size="20" />
        <span>删除</span>
      </button>
      <button type="button" :disabled="busy || !pickedCount" @click="sheet = 'actions'">
        <MIcon name="more" :size="20" />
        <span>{{ busy ? '处理中' : '更多' }}</span>
      </button>
    </div>

    <MSheet
      :open="sheet !== ''"
      :title="sheetTitle"
      :items="sheetItems"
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

    <MSharePanel
      :open="shareNote !== null"
      :note-id="shareNote?.id ?? ''"
      :title="shareNote?.title"
      @close="shareNote = null"
    />

    <MNoteActions
      :note="menuNote"
      @close="menuNote = null"
      @done="reload"
      @select="enterSelectNote"
      @share="openShare"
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

.back-ico {
  transform: rotate(180deg);
}

.folder-pane {
  animation: m-pane-in var(--m-dur-2) var(--m-ease-out);
}
@keyframes m-pane-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
}

.m-batch {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(var(--m-tabbar) + var(--safe-bottom, 0px));
  z-index: 8;
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 4px;
  padding: 6px 10px;
  background: color-mix(in srgb, var(--bg, var(--surface)) 97%, transparent);
  border-top: 1px solid var(--m-card-line);
}
.m-batch button {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 52px;
  border-radius: 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
  transition:
    background-color var(--m-dur-1) var(--m-ease-out),
    transform var(--m-dur-1) var(--m-ease-spring);
}
.m-batch button:active {
  transform: scale(0.94);
  background: var(--surface);
}
.m-batch button:disabled {
  opacity: 0.4;
}
.m-batch button.is-danger {
  color: var(--danger, #e5484d);
}
@media (prefers-reduced-motion: reduce) {
  .folder-pane {
    animation: none;
  }
}
</style>
