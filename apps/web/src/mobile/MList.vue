<script setup lang="ts">
/**
 * 笔记列表（移动端）。
 *
 * 一屏一列、两行截断；点按打开、长按弹操作菜单、左滑露出删除、顶栏「选择」进多选。
 * 首屏/加载用骨架屏，空库给三步引导；下拉刷新、顶栏随滚动缩小；支持移入文件夹 / 笔记与撤销。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { clearBackHandler, setBackHandler } from './back';
import { decodeId, foldersApi, hydrateExcerpts, notesApi } from '@/storage/notes';
import { createLatest } from '@/utils/latest';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { exportNotesToZip, zipFileName, type BatchExportFormat } from '@/services/export-batch';
import { deliverZip } from '@/services/export-save';
import { importFiles } from '@/services/import-pick';
import MSheet, { type SheetItem } from './MSheet.vue';
import MInputSheet from './MInputSheet.vue';
import MSharePanel from './MSharePanel.vue';
import MIcon from './MIcon.vue';
import { haptic } from './haptic';
import MNoteRow from './MNoteRow.vue';
import MNoteActions from './MNoteActions.vue';
import { listConflicts } from '@/services/conflicts';
import MEmptyArt from './MEmptyArt.vue';
import { scrollBodyToTop, useTabReselect } from './tab-reselect';
import { deleteWithUndo, restoreOrigins, messageOf } from './undo';
import {
  loadMoveTargets,
  moveErrorToast,
  moveItemOfNote,
  moveItemsWithUndo,
  type MoveItem,
} from './move';
import { usePullRefresh } from './usePullRefresh';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();

const notes = ref<NoteSummaryDTO[]>([]);
/** 总数（列表只取前 50 条，标题上的数字要用接口给的总数，不能用 items.length） */
const total = ref(0);
const loading = ref(true);
const loaded = ref(false);
const folderNames = ref<Record<string, string>>({});
const bodyEl = ref<HTMLElement | null>(null);
const scrolled = ref(false);

/* ------------------------------ 多选 ------------------------------ */

const selecting = ref(false);
const picked = ref<Set<string>>(new Set());
/** 长按某一条开出来的操作菜单 */
const menuNote = ref<NoteSummaryDTO | null>(null);

const pickedIds = computed(() => notes.value.map((n) => n.id).filter((id) => picked.value.has(id)));
const pickedCount = computed(() => pickedIds.value.length);

function startSelect(): void {
  menuNote.value = null;
  selecting.value = true;
  picked.value = new Set();
  haptic(6);
}

function enterSelect(id: string): void {
  menuNote.value = null;
  selecting.value = true;
  picked.value = new Set([...picked.value, id]);
  haptic(6);
}

function toggle(note: NoteSummaryDTO): void {
  const next = new Set(picked.value);
  if (next.has(note.id)) next.delete(note.id);
  else next.add(note.id);
  picked.value = next;
  if (!next.size) selecting.value = false;
  haptic(4);
}

function exitSelect(): void {
  selecting.value = false;
  picked.value = new Set();
}

function openNote(note: NoteSummaryDTO): void {
  if (selecting.value) {
    toggle(note);
    return;
  }
  fabOpen.value = false;
  void router.push(`/m/note/${note.id}`);
}

/* ------------------------------ 数据 ------------------------------ */

const listLatest = createLatest();
async function load(): Promise<void> {
  const token = listLatest.begin();
  try {
    const res = await notesApi.list();
    // 并发重取时只认最后一次：早发起、晚返回的那份旧快照不许盖回新列表
    if (!listLatest.isLatest(token)) return;
    notes.value = res.items;
    total.value = res.total;
    loaded.value = true;
  } catch (err) {
    if (listLatest.isLatest(token)) {
      if (!loaded.value) ui.toast('加载失败，检查网络后重试');
      else ui.toast(messageOf(err, '刷新失败，稍后再试'));
    }
  } finally {
    if (listLatest.isLatest(token)) {
      loading.value = false;
      if (!loaded.value) loaded.value = true;
    }
  }
}

const foldersLatest = createLatest();
async function loadFolders(): Promise<void> {
  const token = foldersLatest.begin();
  try {
    const res = await foldersApi.list();
    if (!foldersLatest.isLatest(token)) return;
    folderNames.value = Object.fromEntries(res.items.map((f) => [f.id, f.name]));
  } catch {
    /* 文件夹名只是辅助信息，拿不到就不显示 */
  }
}

let hydrating = false;
async function hydrate(): Promise<void> {
  if (hydrating) return;
  hydrating = true;
  try {
    if ((await hydrateExcerpts()) > 0) await load();
  } catch {
    /* 摘要补不上不影响列表 */
  } finally {
    hydrating = false;
  }
}

const refreshAll = async (): Promise<void> => {
  await Promise.all([load(), loadFolders(), refreshConflictFlags()]);
  // 外部新增（别的设备 / adb 推入）的文件刚进目录时本机还没有摘要缓存：
  // 下拉刷新 / 再点 Tab 刷新后补一次摘要并重新对齐列表，避免只显示标题没有摘要
  await hydrate();
};

/* 冲突徽标：哪些笔记有另一端的快照（不弹窗；进阅读页才看提示条） */
const conflictIds = ref<Set<string>>(new Set());
const conflictLatest = createLatest();
async function refreshConflictFlags(): Promise<void> {
  const token = conflictLatest.begin();
  const list = await listConflicts();
  if (!conflictLatest.isLatest(token)) return;
  conflictIds.value = new Set(list.map((c) => c.note_id).filter((x): x is string => !!x));
}

// 再点当前「笔记」Tab：回到顶部并刷新
useTabReselect(() => {
  scrollBodyToTop(bodyEl.value);
  haptic(4);
  void refreshAll().then(() => ui.toast('已更新', 1600));
});

const {
  phase: pullPhase,
  distance: pullDistance,
  text: pullText,
  visible: pullVisible,
} = usePullRefresh(bodyEl, refreshAll);

const pullStyle = computed(() => {
  const offset = -28 + Math.min(28, pullDistance.value * 0.5);
  return {
    transform: `translate(-50%, ${offset}px)`,
    opacity: pullVisible.value ? Math.min(1, Math.max(0.2, pullDistance.value / 32)) : 0,
  };
});

function onBodyScroll(): void {
  const y = bodyEl.value?.scrollTop ?? 0;
  scrolled.value = y > 24;
}

async function create(): Promise<void> {
  fabOpen.value = false;
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/m/edit/${res.note.id}?new=1`);
  } catch (err) {
    ui.toast(messageOf(err, '新建失败，稍后再试'));
  }
}

async function importHere(): Promise<void> {
  try {
    const outcome = await importFiles(null);
    if (outcome) await refreshAll();
  } catch (err) {
    ui.toast(messageOf(err, '导入失败，稍后再试'));
  }
}

/* ------------------------------ 悬浮新建 / 分享 ------------------------------ */

const fabOpen = ref(false);
const folderOpen = ref(false);
const shareNote = ref<NoteSummaryDTO | null>(null);

function askFolder(): void {
  fabOpen.value = false;
  folderOpen.value = true;
}

async function submitFolder(name: string): Promise<void> {
  folderOpen.value = false;
  const clean = name.trim();
  if (!clean) return;
  try {
    await foldersApi.create({ name: clean });
    await loadFolders();
    ui.toast('已新建文件夹', 1800);
  } catch (err) {
    ui.toast(messageOf(err, '新建文件夹失败'));
  }
}

function openShare(note: NoteSummaryDTO | null): void {
  if (!note) return;
  shareNote.value = note;
}

/** 多选「分享」：只选了一篇直接开分享面板；多篇走 ZIP（HTML / Word 二选一） */
function sharePicked(): void {
  if (!pickedCount.value) return;
  if (pickedCount.value === 1) {
    const id = pickedIds.value[0];
    exitSelect();
    openShare(notes.value.find((n) => n.id === id) ?? null);
    return;
  }
  sheet.value = 'export';
}

/** 左滑到底直接删：进回收站，可恢复；toast 带撤销 */
function quickDelete(note: NoteSummaryDTO): void {
  const rel = decodeId(note.id);
  deleteWithUndo({
    paths: [rel],
    run: () => notesApi.remove(note.id),
    undo: () => restoreOrigins([rel]),
  });
}

onMounted(() => {
  void loadFolders();
  void refreshConflictFlags();
  void load().then(hydrate);
});

watch(
  () => sync.dataVersion,
  () => {
    void loadFolders();
    void load();
    void refreshConflictFlags();
  },
);

/* ------------------------------ 批量操作 ------------------------------ */

const sheet = ref<'' | 'actions' | 'export' | 'move' | 'remove'>('');
const moveTargets = ref<SheetItem[]>([]);
const pendingMove = ref<MoveItem[]>([]);
const busy = ref(false);

/**
 * 系统返回键先关弹层 / 操作菜单，再退多选，都没有才让壳去退页面。
 */
function onSystemBack(): void {
  if (shareNote.value) {
    shareNote.value = null;
    return;
  }
  if (menuNote.value) {
    menuNote.value = null;
    return;
  }
  if (sheet.value) {
    sheet.value = '';
    return;
  }
  if (folderOpen.value) {
    folderOpen.value = false;
    return;
  }
  exitSelect();
}

watch([sheet, folderOpen, selecting, menuNote, shareNote], () => {
  const active = Boolean(
    sheet.value || folderOpen.value || selecting.value || menuNote.value || shareNote.value,
  );
  setBackHandler(active ? onSystemBack : null);
});

onUnmounted(() => clearBackHandler(onSystemBack));

const actionItems: SheetItem[] = [
  { key: 'export', label: '导出为文件（ZIP）' },
  { key: 'selectAll', label: '全选' },
];

const exportItems: SheetItem[] = [
  { key: 'html', label: '网页（.html）压缩包' },
  { key: 'docx', label: 'Word（.docx）压缩包' },
];

const removeItems: SheetItem[] = [{ key: 'confirm', label: '移入回收站', danger: true }];

function onAction(key: string): void {
  if (key === 'export') {
    sheet.value = 'export';
    return;
  }
  if (key === 'selectAll') {
    picked.value = new Set(notes.value.map((n) => n.id));
    sheet.value = '';
    return;
  }
  if (key === 'move') {
    void openMove();
    return;
  }
  sheet.value = 'remove';
}

async function openMove(): Promise<void> {
  const selected = pickedIds.value;
  const moving = notes.value.filter((n) => selected.includes(n.id)).map(moveItemOfNote);
  if (!moving.length) return;
  try {
    pendingMove.value = moving;
    moveTargets.value = await loadMoveTargets(moving);
    sheet.value = 'move';
  } catch (err) {
    ui.toast(messageOf(err, '目标读取失败'));
  }
}

const labelOf = (id: string): string => notes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

async function doExport(format: BatchExportFormat): Promise<void> {
  sheet.value = '';
  if (busy.value) return;
  busy.value = true;
  try {
    const ids = pickedIds.value;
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
  try {
    await moveItemsWithUndo(moving, targetKey);
    exitSelect();
    await Promise.all([load(), loadFolders()]);
    if (!pickedCount.value && selecting.value) exitSelect();
  } catch (err) {
    moveErrorToast(ui, err);
  }
}

function doRemove(): void {
  sheet.value = '';
  const ids = pickedIds.value;
  if (!ids.length) return;
  const rels = ids.map(decodeId);
  exitSelect();
  deleteWithUndo({
    paths: rels,
    run: async () => {
      for (const id of ids) await notesApi.remove(id);
    },
    done: `已移入回收站：${ids.length} 篇`,
    undo: () => restoreOrigins(rels),
  });
}

function onPick(key: string): void {
  if (sheet.value === 'actions') onAction(key);
  else if (sheet.value === 'export') void doExport(key as BatchExportFormat);
  else if (sheet.value === 'move') void doMove(key);
  else if (sheet.value === 'remove') doRemove();
}
</script>

<template>
  <div class="m-list">
    <header class="m-bar" :class="{ 'is-scrolled': scrolled }">
      <template v-if="selecting">
        <button type="button" class="m-action" @click="exitSelect">取消</button>
        <h1 class="m-title-center">已选 {{ pickedCount }} 项</h1>
        <span class="m-bar-gap" />
      </template>
      <template v-else>
        <h1>笔记</h1>
        <button v-if="loaded && notes.length" type="button" class="m-action" @click="startSelect">选择</button>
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

      <!-- 首屏骨架：形状与最终列表一致，不闪空态 -->
      <div v-if="!loaded" class="m-skel" aria-label="正在加载">
        <div class="sk-block m-skel-count" />
        <div class="m-card">
          <div v-for="n in 5" :key="n" class="m-skel-row">
            <div class="m-skel-lines">
              <span class="sk-block m-skel-title" :style="{ width: `${n % 2 ? 48 : 62}%` }" />
              <span class="sk-block m-skel-sub" />
              <span class="sk-block m-skel-meta" :style="{ width: `${n % 3 ? 24 : 32}%` }" />
            </div>
          </div>
        </div>
      </div>

      <p v-else class="count">{{ total ? `${total} 篇` : '还没有笔记' }}</p>

      <!-- 空库：三步首次引导 -->
      <div v-if="loaded && !notes.length" class="m-empty m-guide">
        <MEmptyArt kind="notes" />
        <strong>从第一篇笔记开始</strong>
        <p class="m-guide-sub">三件事，让笔记落到你的网盘里</p>
        <div class="m-guide-steps">
          <button type="button" class="m-guide-step" @click="create">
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
        <button type="button" class="m-empty-btn" @click="create">新建笔记</button>
      </div>

      <TransitionGroup v-else-if="loaded && notes.length" name="m-row-t" tag="div" class="m-card m-list-card">
        <MNoteRow
          v-for="note in notes"
          :key="note.id"
          :note="note"
          meta
          :folder-label="note.path_label || folderNames[note.folder_id ?? ''] || ''"
          :selecting="selecting"
          :picked="picked.has(note.id)"
          :conflict="conflictIds.has(note.id)"
          @open="openNote"
          @toggle="toggle"
          @menu="menuNote = $event"
          @remove="quickDelete"
        />
      </TransitionGroup>
    </div>

    <div v-if="!selecting" class="m-fab-wrap" :class="{ 'is-open': fabOpen }">
      <TransitionGroup name="m-pill">
        <button
          v-if="fabOpen"
          key="folder"
          type="button"
          class="m-fab-pill"
          :style="{ transitionDelay: '40ms' }"
          @click="askFolder"
        >
          <MIcon name="folderPlus" :size="18" />
          新建文件夹
        </button>
        <button
          v-if="fabOpen"
          key="note"
          type="button"
          class="m-fab-pill"
          @click="create"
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

    <!-- 多选操作条：图标 + 文字四等分（移动 / 分享 / 删除 / 更多） -->
    <div v-if="selecting" class="m-batch">
      <button type="button" :disabled="!pickedCount" @click="openMove">
        <MIcon name="move" :size="20" />
        <span>移动</span>
      </button>
      <button type="button" :disabled="!pickedCount" @click="sharePicked">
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
      :title="
        sheet === 'export'
          ? '分享为压缩包'
          : sheet === 'move'
            ? '移动到'
            : sheet === 'remove'
              ? `删除所选 ${pickedCount} 篇？`
              : '更多操作'
      "
      :items="
        sheet === 'export' ? exportItems : sheet === 'move' ? moveTargets : sheet === 'remove' ? removeItems : actionItems
      "
      @pick="onPick"
      @close="sheet = ''"
    />

    <MInputSheet
      :open="folderOpen"
      title="新建文件夹"
      placeholder="文件夹名称"
      confirm-label="创建"
      @submit="submitFolder"
      @close="folderOpen = false"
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
      @done="load"
      @select="enterSelect"
      @share="openShare"
    />
  </div>
</template>

<style scoped>
.m-list {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.count {
  padding: 10px calc(var(--m-pad) + 4px) 8px;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}

.m-batch {
  position: absolute;
  left: 0;
  right: 0;
  /* 贴在 Tab 栏上沿：Tab 栏保留，用户随时能换页，操作条不吞掉导航 */
  bottom: calc(var(--m-tabbar) + var(--safe-bottom, 0px));
  z-index: 8;
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 4px;
  padding: 6px 10px calc(6px + var(--safe-bottom, 0px) * 0);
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
</style>
