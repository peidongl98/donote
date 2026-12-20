<script setup lang="ts">
/**
 * 文件夹（移动端）—— 统一的「文件夹与笔记」逐层浏览。
 *
 * 手机上不做可展开的树：一层层点进去，顶栏给返回。根目录先列文件夹、再列笔记；
 * 进到文件夹看它的子文件夹与子笔记；进到某篇笔记看它的子笔记 / 子文件夹（下钻入口在
 * 有子项的笔记行右侧 chevron）。交互与笔记列表一致：点按进入/打开、长按弹操作菜单、
 * 左滑露出重命名/删除、顶栏「选择」进多选。
 *
 * 底部新建 FAB 永远只有两枚：新建笔记、新建文件夹（落在当前上下文：
 * 根目录 / 当前文件夹 / 当前笔记下）。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { DavError, decodeId, foldersApi, hydrateExcerpts, notesApi } from '@/storage/notes';
import { createLatest } from '@/utils/latest';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { exportNotesToZip, zipFileName, type BatchExportFormat } from '@/services/export-batch';
import { deliverZip } from '@/services/export-save';
import { importFiles } from '@/services/import-pick';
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
import { deleteWithUndo, messageOf, restoreOrigins } from './undo';
import {
  loadMoveTargets,
  moveErrorToast,
  moveItemOfFolder,
  moveItemOfNote,
  moveItemsWithUndo,
  type MoveItem,
} from './move';
import { listConflicts } from '@/services/conflicts';
import MEmptyArt from './MEmptyArt.vue';
import { scrollBodyToTop, useTabReselect } from './tab-reselect';
import { usePullRefresh } from './usePullRefresh';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();

type OpenedKind = 'folder' | 'note';
interface Opened {
  kind: OpenedKind;
  id: string;
}

const folders = ref<FolderDTO[]>([]);
const allNotes = ref<NoteSummaryDTO[]>([]);
const loaded = ref(false);
/** null = 根目录；folder = 某个文件夹；note = 某篇笔记的子项容器 */
const opened = ref<Opened | null>(null);
const openedName = ref('');
const bodyEl = ref<HTMLElement | null>(null);
const scrolled = ref(false);

/* ------------------------------ 数据选择 ------------------------------ */

const isFolderRow = (f: FolderDTO): boolean => !f.page_id;
const byFolderName = (a: FolderDTO, b: FolderDTO): number => a.name.localeCompare(b.name, 'zh');
const byNoteUpdated = (a: NoteSummaryDTO, b: NoteSummaryDTO): number =>
  b.updated_at - a.updated_at || a.title.localeCompare(b.title, 'zh');

const currentFolder = computed(() => {
  const cur = opened.value;
  if (!cur || cur.kind !== 'folder') return null;
  return folders.value.find((f) => f.id === cur.id && isFolderRow(f)) ?? null;
});
const currentNote = computed(() => {
  const cur = opened.value;
  if (!cur || cur.kind !== 'note') return null;
  return allNotes.value.find((n) => n.id === cur.id) ?? null;
});
const openedLabel = computed(() => {
  const cur = opened.value;
  if (!cur) return '';
  if (cur.kind === 'folder') return currentFolder.value?.name ?? openedName.value;
  return currentNote.value?.title ?? openedName.value;
});

const rootFolders = computed(() =>
  folders.value.filter((f) => isFolderRow(f) && !f.parent_note_id && !f.parent_id).sort(byFolderName),
);
const rootNotes = computed(() =>
  allNotes.value.filter((n) => !n.parent_note_id && !n.folder_id).sort(byNoteUpdated),
);

const childrenFolders = computed<FolderDTO[]>(() => {
  const cur = opened.value;
  if (!cur) return rootFolders.value;
  if (cur.kind === 'folder') {
    const id = cur.id;
    return folders.value
      .filter((f) => isFolderRow(f) && !f.parent_note_id && f.parent_id === id)
      .sort(byFolderName);
  }
  return folders.value
    .filter((f) => isFolderRow(f) && f.parent_note_id === cur.id)
    .sort(byFolderName);
});

const visibleNotes = computed<NoteSummaryDTO[]>(() => {
  const cur = opened.value;
  if (!cur) return rootNotes.value;
  if (cur.kind === 'folder') {
    const id = cur.id;
    return allNotes.value
      .filter((n) => !n.parent_note_id && n.folder_id === id)
      .sort(byNoteUpdated);
  }
  return allNotes.value.filter((n) => n.parent_note_id === cur.id).sort(byNoteUpdated);
});

const visibleCount = computed(() => childrenFolders.value.length + visibleNotes.value.length);

const noteHasChildren = (note: NoteSummaryDTO): boolean =>
  (note.child_note_count ?? 0) + (note.child_folder_count ?? 0) > 0;

/* ------------------------------ 文件夹副信息 ------------------------------ */

function pureSubfoldersOf(id: string): FolderDTO[] {
  return folders.value
    .filter((f) => isFolderRow(f) && !f.parent_note_id && f.parent_id === id)
    .sort(byFolderName);
}

function folderMeta(folder: FolderDTO): string {
  const sub = pureSubfoldersOf(folder.id).length;
  return `${folder.note_count} 篇${sub ? ` · ${sub} 个子文件夹` : ''}`;
}

/** 文件夹行下方的前三个子文件夹名预览（多了用 +N 收尾） */
function previewOf(folder: FolderDTO): string {
  const subs = pureSubfoldersOf(folder.id);
  if (!subs.length) return '';
  const names = subs.slice(0, 3).map((f) => f.name);
  const rest = subs.length - names.length;
  return rest > 0 ? `${names.join(' · ')} · +${rest}` : names.join(' · ');
}

/* ------------------------------ 加载 ------------------------------ */

const loadLatest = createLatest();
async function reload(): Promise<void> {
  const token = loadLatest.begin();
  try {
    const [folderRes, noteRes] = await Promise.all([
      foldersApi.list(),
      notesApi.list({ limit: 100_000 }),
    ]);
    if (!loadLatest.isLatest(token)) return;
    folders.value = folderRes.items;
    allNotes.value = noteRes.items;
    pruneOpened();
  } catch (err) {
    if (loadLatest.isLatest(token)) ui.toast(messageOf(err, '文件夹读取失败'));
  } finally {
    if (loadLatest.isLatest(token)) loaded.value = true;
  }
}

let hydratingNotes = false;

/** 外部新增（别的设备 / adb 推入）文件首次只有目录项没有摘要缓存：补一次摘要并重新对齐，避免摘要空白 */
async function hydrateNotes(): Promise<void> {
  if (hydratingNotes) return;
  hydratingNotes = true;
  try {
    if ((await hydrateExcerpts()) > 0) await reload();
  } catch {
    /* 摘要补不上不影响浏览 */
  } finally {
    hydratingNotes = false;
  }
}

const {
  phase: pullPhase,
  distance: pullDistance,
  text: pullText,
  visible: pullVisible,
} = usePullRefresh(bodyEl, async () => {
  await reload();
  await hydrateNotes();
});

const pullStyle = computed(() => {
  const offset = -28 + Math.min(28, pullDistance.value * 0.5);
  return {
    transform: `translate(-50%, ${offset}px)`,
    opacity: pullVisible.value ? Math.min(1, Math.max(0.2, pullDistance.value / 32)) : 0,
  };
});

function onBodyScroll(): void {
  scrolled.value = (bodyEl.value?.scrollTop ?? 0) > 24;
}

/** 记住当前容器：去阅读页看一眼再返回，不该被弹回根目录 */
const OPENED_KEY = 'donote.mobile.folder';

function remember(): void {
  const cur = opened.value;
  if (!cur) {
    forget();
    return;
  }
  try {
    sessionStorage.setItem(
      OPENED_KEY,
      JSON.stringify({ kind: cur.kind, id: cur.id, name: openedLabel.value || openedName.value }),
    );
  } catch {
    /* 无痕模式等写不进去，只影响返回后记不记得位置 */
  }
}

function readRemembered(): { kind: OpenedKind; id: string; name: string } | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(OPENED_KEY) || 'null') as {
      kind?: string;
      id?: string;
      name?: string;
    } | null;
    if (!raw?.id) return null;
    return { kind: raw.kind === 'note' ? 'note' : 'folder', id: raw.id, name: raw.name || '' };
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

/** 数据刷新后校正当前容器；旧版本存的目录 id 若已变成页面笔记，自动映射到那篇笔记 */
function pruneOpened(): void {
  const cur = opened.value;
  if (!cur) return;
  if (cur.kind === 'folder') {
    const pure = folders.value.find((f) => f.id === cur.id && isFolderRow(f));
    if (pure) {
      openedName.value = pure.name;
      return;
    }
    const legacy = folders.value.find((f) => f.id === cur.id);
    if (legacy?.page_id && allNotes.value.some((n) => n.id === legacy.page_id)) {
      opened.value = { kind: 'note', id: legacy.page_id };
      openedName.value = legacy.name;
      remember();
      return;
    }
    closeRoot();
    return;
  }
  const note = allNotes.value.find((n) => n.id === cur.id);
  if (note) {
    openedName.value = note.title;
    return;
  }
  closeRoot();
}

/* ------------------------------ 路径条 / 进出 ------------------------------ */

const crumbs = computed<Array<{ id: string; name: string }>>(() => {
  const out: Array<{ id: string; name: string }> = [{ id: '', name: '全部' }];
  const cur = opened.value;
  if (!cur) return out;

  const chain: Array<{ id: string; name: string }> = [];
  let kind: OpenedKind | null = cur.kind;
  let id = cur.id;
  let guard = 0;
  const seen = new Set<string>();
  while (kind && id && guard < 32) {
    const visitKey = `${kind}:${id}`;
    if (seen.has(visitKey)) break;
    seen.add(visitKey);
    if (kind === 'folder') {
      const folder = folders.value.find((f) => f.id === id && isFolderRow(f));
      if (!folder) break;
      chain.unshift({ id: `f:${folder.id}`, name: folder.name });
      if (folder.parent_note_id) {
        kind = 'note';
        id = folder.parent_note_id;
      } else if (folder.parent_id) {
        kind = 'folder';
        id = folder.parent_id;
      } else {
        break;
      }
    } else {
      const note = allNotes.value.find((n) => n.id === id);
      if (!note) break;
      chain.unshift({ id: `n:${note.id}`, name: note.title || '无标题笔记' });
      if (note.parent_note_id) {
        kind = 'note';
        id = note.parent_note_id;
      } else if (note.folder_id) {
        kind = 'folder';
        id = note.folder_id;
      } else {
        break;
      }
    }
    guard += 1;
  }
  if (!chain.length) {
    chain.push({
      id: cur.kind === 'folder' ? `f:${cur.id}` : `n:${cur.id}`,
      name: openedName.value || (cur.kind === 'folder' ? '文件夹' : '笔记'),
    });
  }
  out.push(...chain);
  return out;
});

function applyOpened(next: Opened | null, name = ''): void {
  exitSelect();
  opened.value = next;
  openedName.value = next ? name : '';
  remember();
}

function openFolder(folder: FolderDTO): void {
  applyOpened({ kind: 'folder', id: folder.id }, folder.name);
}

function openNoteContainer(note: NoteSummaryDTO): void {
  applyOpened({ kind: 'note', id: note.id }, note.title);
}

function closeRoot(): void {
  applyOpened(null);
}

function pickCrumb(key: string): void {
  if (!key) {
    closeRoot();
    return;
  }
  if (key.startsWith('f:')) {
    const folder = folders.value.find((f) => f.id === key.slice(2) && isFolderRow(f));
    if (folder) openFolder(folder);
    return;
  }
  if (key.startsWith('n:')) {
    const note = allNotes.value.find((n) => n.id === key.slice(2));
    if (note) openNoteContainer(note);
  }
}

/** 上一级容器：文件夹先看是否挂在某篇笔记下，再退回父文件夹；笔记看父笔记 / 所在文件夹 */
function parentOfOpened(): Opened | null {
  const cur = opened.value;
  if (!cur) return null;
  if (cur.kind === 'folder') {
    const folder = folders.value.find((f) => f.id === cur.id && isFolderRow(f));
    if (!folder) return null;
    if (folder.parent_note_id) return { kind: 'note', id: folder.parent_note_id };
    if (folder.parent_id) return { kind: 'folder', id: folder.parent_id };
    return null;
  }
  const note = allNotes.value.find((n) => n.id === cur.id);
  if (!note) return null;
  if (note.parent_note_id) return { kind: 'note', id: note.parent_note_id };
  if (note.folder_id) return { kind: 'folder', id: note.folder_id };
  return null;
}

/** 返回上一级容器；已在根目录则什么也不做 */
function back(): void {
  exitSelect();
  const parent = parentOfOpened();
  if (!parent) {
    closeRoot();
    return;
  }
  if (parent.kind === 'folder') {
    const folder = folders.value.find((f) => f.id === parent.id && isFolderRow(f));
    if (folder) openFolder(folder);
    else closeRoot();
    return;
  }
  const note = allNotes.value.find((n) => n.id === parent.id);
  if (note) openNoteContainer(note);
  else closeRoot();
}

function openNote(note: NoteSummaryDTO): void {
  if (selecting.value) {
    toggleNote(note);
    return;
  }
  void router.push(`/m/note/${note.id}`);
}

/** 笔记行右侧下钻：进入它的子笔记浏览 */
function drillNote(note: NoteSummaryDTO): void {
  if (selecting.value) return;
  openNoteContainer(note);
}

/* 冲突徽标：哪些笔记有另一端的快照（不弹窗；进阅读页才看提示条） */
const conflictIds = ref<Set<string>>(new Set());
const conflictLatest = createLatest();
async function refreshConflictFlags(): Promise<void> {
  const token = conflictLatest.begin();
  const list = await listConflicts();
  if (!conflictLatest.isLatest(token)) return;
  conflictIds.value = new Set(list.map((c) => c.note_id).filter((x): x is string => !!x));
}

// 再点当前「文件夹」Tab：回到顶部并刷新
useTabReselect(() => {
  scrollBodyToTop(bodyEl.value);
  haptic(4);
  void reload()
    .then(hydrateNotes)
    .then(() => ui.toast('已更新', 1600));
});

onMounted(() => {
  const saved = readRemembered();
  if (saved) {
    opened.value = { kind: saved.kind, id: saved.id };
    openedName.value = saved.name;
  }
  void reload().then(hydrateNotes);
  void refreshConflictFlags();
});

watch(
  () => sync.dataVersion,
  () => {
    void reload();
    void refreshConflictFlags();
  },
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
  haptic(6);
}

function enterSelectFolder(id: string): void {
  menuFolder.value = null;
  selecting.value = true;
  pickedFolders.value = new Set([...pickedFolders.value, id]);
  haptic(6);
}

function enterSelectNote(id: string): void {
  menuNote.value = null;
  selecting.value = true;
  pickedNotes.value = new Set([...pickedNotes.value, id]);
  haptic(6);
}

function toggleFolder(folder: FolderDTO): void {
  const next = new Set(pickedFolders.value);
  if (next.has(folder.id)) next.delete(folder.id);
  else next.add(folder.id);
  pickedFolders.value = next;
  if (!next.size && !pickedNotes.value.size) selecting.value = false;
  haptic(4);
}

function toggleNote(note: NoteSummaryDTO): void {
  const next = new Set(pickedNotes.value);
  if (next.has(note.id)) next.delete(note.id);
  else next.add(note.id);
  pickedNotes.value = next;
  if (!next.size && !pickedFolders.value.size) selecting.value = false;
  haptic(4);
}

function selectAll(): void {
  pickedFolders.value = new Set(childrenFolders.value.map((f) => f.id));
  pickedNotes.value = new Set(visibleNotes.value.map((n) => n.id));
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

/** 左滑到底直接删笔记：进回收站，可恢复；toast 带撤销 */
function quickDeleteNote(note: NoteSummaryDTO): void {
  const rel = decodeId(note.id);
  deleteWithUndo({
    paths: [rel],
    run: () => notesApi.remove(note.id),
    undo: () => restoreOrigins([rel]),
  });
}

async function importHere(): Promise<void> {
  try {
    const outcome = await importFiles(opened.value?.kind === 'folder' ? opened.value.id : null);
    if (outcome) await reload();
  } catch (err) {
    ui.toast(messageOf(err, '导入失败，稍后再试'));
  }
}

/* ------------------------------ 新建 / 批量操作 ------------------------------ */

type SheetMode = '' | 'actions' | 'export' | 'move' | 'remove';
const sheet = ref<SheetMode>('');
const prompt = ref<'' | 'newFolder'>('');
const moveItems = ref<SheetItem[]>([]);
const pendingMove = ref<MoveItem[]>([]);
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
  if (opened.value) back();
}

watch([sheet, prompt, selecting, opened, menuNote, menuFolder, shareNote], () => {
  const active = Boolean(
    sheet.value ||
      prompt.value ||
      selecting.value ||
      opened.value ||
      menuNote.value ||
      menuFolder.value ||
      shareNote.value,
  );
  setBackHandler(active ? onSystemBack : null);
});

onUnmounted(() => clearBackHandler(onSystemBack));

const fabOpen = ref(false);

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

/** 新建笔记：落在当前上下文（根目录 / 当前文件夹 / 当前笔记下） */
async function createNoteHere(): Promise<void> {
  fabOpen.value = false;
  const cur = opened.value;
  try {
    if (cur?.kind === 'note') {
      const res = await notesApi.createChild(cur.id);
      // 普通单文件笔记第一次挂子项会静默升级成页面形态：当前父笔记 id 跟着更新
      if (res.parent.upgraded && res.parent.id !== cur.id) {
        opened.value = { kind: 'note', id: res.parent.id };
        remember();
      }
      await router.push(`/m/edit/${res.note.id}?new=1`);
      return;
    }
    const res = await notesApi.create({ folder_id: cur?.kind === 'folder' ? cur.id : null });
    await router.push(`/m/edit/${res.note.id}?new=1`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建失败，稍后再试');
  }
}

async function submitNewFolder(name: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    const cur = opened.value;
    if (cur?.kind === 'note') {
      const res = await notesApi.createChildFolder(cur.id, { name });
      if (res.parent.upgraded && res.parent.id !== cur.id) {
        opened.value = { kind: 'note', id: res.parent.id };
        remember();
      }
    } else {
      await foldersApi.create({ name, parent_id: cur?.kind === 'folder' ? cur.id : null });
    }
    prompt.value = '';
    ui.toast('已新建文件夹', 2200);
    await reload();
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建失败，稍后再试');
  } finally {
    busy.value = false;
  }
}

async function openMove(): Promise<void> {
  const moving: MoveItem[] = [
    ...childrenFolders.value.filter((f) => pickedFolders.value.has(f.id)).map(moveItemOfFolder),
    ...visibleNotes.value.filter((n) => pickedNotes.value.has(n.id)).map(moveItemOfNote),
  ];
  if (!moving.length) return;
  try {
    pendingMove.value = moving;
    moveItems.value = await loadMoveTargets(moving);
    sheet.value = 'move';
  } catch (err) {
    ui.toast(messageOf(err, '目标读取失败'));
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

async function doMove(targetKey: string): Promise<void> {
  sheet.value = '';
  const moving = pendingMove.value;
  if (!moving.length) return;
  exitSelect();
  try {
    await moveItemsWithUndo(moving, targetKey, (oldId, newId) => {
      if (opened.value?.kind === 'note' && opened.value.id === oldId) {
        opened.value = { kind: 'note', id: newId };
        remember();
      }
    });
    await reload();
  } catch (err) {
    moveErrorToast(ui, err);
  }
}

function doRemove(): void {
  sheet.value = '';
  const folderIds = [...pickedFolders.value];
  const noteIds = [...pickedNotes.value];
  if (!folderIds.length && !noteIds.length) return;
  const rels = [...folderIds, ...noteIds].map(decodeId);
  exitSelect();
  deleteWithUndo({
    paths: rels,
    tree: true,
    run: async () => {
      for (const id of folderIds) await foldersApi.trash(id);
      for (const id of noteIds) await notesApi.remove(id);
    },
    done: `已移入回收站：${folderIds.length + noteIds.length} 项`,
    undo: () => restoreOrigins(rels),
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
    <header class="m-bar" :class="{ 'is-scrolled': scrolled }">
      <template v-if="selecting">
        <button type="button" class="m-action" @click="exitSelect">取消</button>
        <h1 class="m-title-center">已选 {{ pickedCount }} 项</h1>
        <span class="m-bar-gap" />
      </template>
      <template v-else>
        <button v-if="opened" type="button" class="m-back" aria-label="返回" @click="back">
          <MIcon name="chevron" :size="24" :stroke="1.9" class="back-ico" />
        </button>
        <h1 :class="{ 'is-sub': opened }">{{ opened ? openedLabel : '文件夹' }}</h1>
        <button v-if="loaded && visibleCount > 0" type="button" class="m-action" @click="startSelect">选择</button>
      </template>
    </header>

    <div
      ref="bodyEl"
      class="m-body"
      :class="{ 'is-batch': selecting }"
      @scroll.passive="onBodyScroll"
    >
      <div
        class="m-pull"
        :class="{ 'is-visible': pullVisible, 'is-spinning': pullPhase === 'refreshing' }"
        :style="pullStyle"
        aria-hidden="true"
      >
        <span class="m-pull-ico"><MIcon name="restore" :size="16" /></span>
        <span>{{ pullText }}</span>
      </div>

      <!-- 首屏骨架：与文件夹/笔记行同形，不闪空态 -->
      <div v-if="!loaded" class="m-skel" aria-label="正在读取">
        <div class="sk-block m-skel-count" />
        <div class="m-card">
          <div v-for="n in 2" :key="'f' + n" class="m-skel-row has-badge">
            <span class="sk-block m-skel-badge" />
            <div class="m-skel-lines">
              <span class="sk-block m-skel-title" :style="{ width: `${n % 2 ? 42 : 56}%` }" />
              <span class="sk-block m-skel-sub" :style="{ width: `${n % 2 ? 66 : 48}%` }" />
            </div>
          </div>
        </div>
        <div class="sk-block m-skel-count m-skel-gap" />
        <div class="m-card">
          <div v-for="n in 3" :key="'n' + n" class="m-skel-row">
            <div class="m-skel-lines">
              <span class="sk-block m-skel-title" :style="{ width: `${n % 2 ? 50 : 64}%` }" />
              <span class="sk-block m-skel-sub" />
              <span class="sk-block m-skel-meta" style="width: 26%" />
            </div>
          </div>
        </div>
      </div>

      <!-- 根目录：文件夹 + 笔记 -->
      <template v-else-if="!opened">
        <div v-if="!childrenFolders.length && !visibleNotes.length" class="m-empty m-guide">
          <MEmptyArt kind="folders" />
          <strong>从第一篇笔记开始</strong>
          <p class="m-guide-sub">三件事，让笔记落到你的网盘里</p>
          <div class="m-guide-steps">
            <button type="button" class="m-guide-step" @click="createNoteHere">
              <span class="m-guide-ico"><MIcon name="note" :size="18" /></span>
              <span class="m-guide-txt"><strong>新建第一篇笔记</strong><small>写下来，自动保存与同步</small></span>
              <MIcon name="chevron" :size="16" />
            </button>
            <button type="button" class="m-guide-step" @click="importHere">
              <span class="m-guide-ico"><MIcon name="download" :size="18" /></span>
              <span class="m-guide-txt"><strong>导入文件</strong><small>从本机选 .md 文件或文件夹</small></span>
              <MIcon name="chevron" :size="16" />
            </button>
            <button type="button" class="m-guide-step" @click="router.push('/m/me')">
              <span class="m-guide-ico"><MIcon name="cloud" :size="18" /></span>
              <span class="m-guide-txt"><strong>连接网盘</strong><small>查看账号、存储与同步状态</small></span>
              <MIcon name="chevron" :size="16" />
            </button>
          </div>
          <button type="button" class="m-empty-btn" @click="createNoteHere">新建笔记</button>
        </div>
        <template v-else>
          <template v-if="childrenFolders.length">
            <MSectionHeader label="文件夹" :count="childrenFolders.length" />
            <TransitionGroup name="m-row-t" tag="div" class="m-card">
              <MFolderRow
                v-for="folder in childrenFolders"
                :key="folder.id"
                :folder="folder"
                :meta="folderMeta(folder)"
                :preview="previewOf(folder)"
                :selecting="selecting"
                :picked="pickedFolders.has(folder.id)"
                @open="openFolder"
                @toggle="toggleFolder"
                @menu="openFolderMenu"
              />
            </TransitionGroup>
          </template>
          <template v-if="visibleNotes.length">
            <MSectionHeader label="笔记" :count="visibleNotes.length" />
            <TransitionGroup name="m-row-t" tag="div" class="m-card">
              <MNoteRow
                v-for="note in visibleNotes"
                :key="note.id"
                :note="note"
                :drillable="noteHasChildren(note)"
                :selecting="selecting"
                :picked="pickedNotes.has(note.id)"
                :conflict="conflictIds.has(note.id)"
                @open="openNote"
                @drill="drillNote"
                @toggle="toggleNote"
                @menu="menuNote = $event"
                @remove="quickDeleteNote"
              />
            </TransitionGroup>
          </template>
        </template>
      </template>

      <!-- 文件夹 / 笔记容器：路径条 + 子文件夹组 + 子笔记组 -->
      <div v-else :key="`${opened.kind}:${opened.id}`" class="folder-pane">
        <MPathBar :items="crumbs" @pick="pickCrumb" />

        <div v-if="!childrenFolders.length && !visibleNotes.length" class="m-empty">
          <template v-if="opened.kind === 'note'">
            <span class="m-empty-ico" aria-hidden="true"><MIcon name="note" :size="30" /></span>
            <strong>这篇笔记下还没有子笔记</strong>
            新建子笔记，它们会嵌套在这篇笔记下面。
            <button type="button" class="m-empty-btn" @click="createNoteHere">新建子笔记</button>
          </template>
          <template v-else>
            <span class="m-empty-ico" aria-hidden="true"><MIcon name="folder" :size="30" /></span>
            <strong>这里还没有内容</strong>
            在这个文件夹里新建第一篇笔记。
            <button type="button" class="m-empty-btn" @click="createNoteHere">新建笔记</button>
          </template>
        </div>

        <template v-else>
          <template v-if="childrenFolders.length">
            <MSectionHeader label="文件夹" :count="childrenFolders.length" />
            <TransitionGroup name="m-row-t" tag="div" class="m-card">
              <MFolderRow
                v-for="folder in childrenFolders"
                :key="folder.id"
                :folder="folder"
                :meta="folderMeta(folder)"
                :preview="previewOf(folder)"
                :selecting="selecting"
                :picked="pickedFolders.has(folder.id)"
                @open="openFolder"
                @toggle="toggleFolder"
                @menu="openFolderMenu"
              />
            </TransitionGroup>
          </template>

          <template v-if="visibleNotes.length">
            <MSectionHeader label="笔记" :count="visibleNotes.length" />
            <TransitionGroup name="m-row-t" tag="div" class="m-card">
              <MNoteRow
                v-for="note in visibleNotes"
                :key="note.id"
                :note="note"
                :drillable="noteHasChildren(note)"
                :selecting="selecting"
                :picked="pickedNotes.has(note.id)"
                :conflict="conflictIds.has(note.id)"
                @open="openNote"
                @drill="drillNote"
                @toggle="toggleNote"
                @menu="menuNote = $event"
                @remove="quickDeleteNote"
              />
            </TransitionGroup>
          </template>
        </template>
      </div>
    </div>

    <div v-if="!selecting" class="m-fab-wrap" :class="{ 'is-open': fabOpen }">
      <TransitionGroup name="m-pill">
        <button
          v-if="fabOpen"
          key="folder"
          type="button"
          class="m-fab-pill"
          :style="{ transitionDelay: '40ms' }"
          @click="newFolderHere"
        >
          <MIcon name="folderPlus" :size="18" />
          新建文件夹
        </button>
        <button
          v-if="fabOpen"
          key="note"
          type="button"
          class="m-fab-pill"
          @click="createNoteHere"
        >
          <MIcon name="note" :size="18" />
          新建笔记
        </button>
      </TransitionGroup>
      <button
        type="button"
        class="m-fab"
        aria-label="新建"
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
      :title="opened ? '新建子文件夹' : '新建文件夹'"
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
  border-radius: var(--r-sm, 12px);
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
