<script setup lang="ts">
/**
 * 笔记列表（移动端）。
 *
 * 一屏一列、两行截断；点按打开、长按弹操作菜单、左滑露出删除、顶栏「选择」进多选。
 * 与桌面 HomeView 的区别：没有侧栏、没有右键菜单、没有搜索框 ——
 * 搜索就是底部的那个 Tab，这里不再摆第二个入口。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { clearBackHandler, setBackHandler } from './back';
import { DavError, foldersApi, hydrateExcerpts, notesApi } from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { exportNotesToZip, zipFileName, type BatchExportFormat } from '@/services/export-batch';
import { deliverZip } from '@/services/export-save';
import MSheet, { type SheetItem } from './MSheet.vue';
import MNoteRow from './MNoteRow.vue';
import MNoteActions from './MNoteActions.vue';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();

const notes = ref<NoteSummaryDTO[]>([]);
/** 总数（列表只取前 50 条，标题上的数字要用接口给的总数，不能用 items.length） */
const total = ref(0);
const loading = ref(true);
const folderNames = ref<Record<string, string>>({});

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
  if ('vibrate' in navigator) navigator.vibrate?.(8);
}

function enterSelect(id: string): void {
  menuNote.value = null;
  selecting.value = true;
  picked.value = new Set([...picked.value, id]);
  if ('vibrate' in navigator) navigator.vibrate?.(8);
}

function toggle(note: NoteSummaryDTO): void {
  const next = new Set(picked.value);
  if (next.has(note.id)) next.delete(note.id);
  else next.add(note.id);
  picked.value = next;
  if (!next.size) selecting.value = false;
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
  void router.push(`/m/note/${note.id}`);
}

/* ------------------------------ 数据 ------------------------------ */

async function load(): Promise<void> {
  try {
    const res = await notesApi.list();
    notes.value = res.items;
    total.value = res.total;
  } catch {
    ui.toast('加载失败，检查网络后重试');
  } finally {
    loading.value = false;
  }
}

async function loadFolders(): Promise<void> {
  try {
    const res = await foldersApi.list();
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

async function create(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/m/edit/${res.note.id}`);
  } catch {
    ui.toast('新建失败，稍后再试');
  }
}

/** 左滑到底直接删：进回收站，可恢复 */
async function quickDelete(note: NoteSummaryDTO): Promise<void> {
  try {
    await notesApi.remove(note.id);
    if (picked.value.has(note.id)) toggle(note);
    ui.toast('已移入回收站', 2400);
    await load();
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '删除失败');
  }
}

onMounted(() => {
  void loadFolders();
  void load().then(hydrate);
});

watch(
  () => sync.dataVersion,
  () => {
    void loadFolders();
    void load();
  },
);

/* ------------------------------ 批量操作 ------------------------------ */

const sheet = ref<'' | 'actions' | 'export' | 'move' | 'remove'>('');
const moveItems = ref<SheetItem[]>([]);
const busy = ref(false);

/**
 * 系统返回键先关弹层 / 操作菜单，再退多选，都没有才让壳去退页面。
 */
function onSystemBack(): void {
  if (menuNote.value) {
    menuNote.value = null;
    return;
  }
  if (sheet.value) {
    sheet.value = '';
    return;
  }
  exitSelect();
}

watch([sheet, selecting, menuNote], () => {
  setBackHandler(sheet.value || selecting.value || menuNote.value ? onSystemBack : null);
});

onUnmounted(() => clearBackHandler(onSystemBack));

const actionItems: SheetItem[] = [
  { key: 'export', label: '导出为文件' },
  { key: 'move', label: '移动到文件夹' },
  { key: 'remove', label: '删除', danger: true },
];

const exportItems: SheetItem[] = [
  { key: 'html', label: '网页（.html）' },
  { key: 'docx', label: 'Word（.docx）' },
];

const removeItems: SheetItem[] = [{ key: 'confirm', label: '移入回收站', danger: true }];

function onAction(key: string): void {
  if (key === 'export') {
    sheet.value = 'export';
    return;
  }
  if (key === 'move') {
    void openMove();
    return;
  }
  sheet.value = 'remove';
}

async function openMove(): Promise<void> {
  try {
    const res = await foldersApi.list();
    /*
     * 只给名字是不够的：四门课下面各有一个「作业」，抽屉里就是四个一样的字，
     * 点哪个全凭运气。带上父目录名（`CUI6102 / 作业`）就能分辨，也不至于长到折行。
     */
    const byId = new Map(res.items.map((f) => [f.id, f]));
    const rows: SheetItem[] = [{ key: '__root__', label: '根目录' }];
    for (const f of res.items) {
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

async function doMove(target: string): Promise<void> {
  sheet.value = '';
  const ids = pickedIds.value;
  const folder_id = target === '__root__' ? null : target;
  try {
    for (const id of ids) await notesApi.update(id, { folder_id });
    ui.toast(`已移动 ${ids.length} 篇`, 2400);
    exitSelect();
    await load();
  } catch {
    ui.toast('移动失败，稍后再试');
  }
}

async function doRemove(): Promise<void> {
  sheet.value = '';
  const ids = pickedIds.value;
  try {
    for (const id of ids) await notesApi.remove(id);
    ui.toast(`已移入回收站：${ids.length} 篇`, 2400);
    exitSelect();
    await load();
  } catch {
    ui.toast('删除失败，稍后再试');
  }
}

function onPick(key: string): void {
  if (sheet.value === 'actions') onAction(key);
  else if (sheet.value === 'export') void doExport(key as BatchExportFormat);
  else if (sheet.value === 'move') void doMove(key);
  else if (sheet.value === 'remove') void doRemove();
}
</script>

<template>
  <div class="m-list">
    <header class="m-bar">
      <template v-if="selecting">
        <button type="button" class="m-action" @click="exitSelect">取消</button>
        <h1 class="m-title-center">已选 {{ pickedCount }} 项</h1>
        <span class="m-bar-gap" />
      </template>
      <template v-else>
        <h1>笔记</h1>
        <button v-if="notes.length" type="button" class="m-action" @click="startSelect">选择</button>
      </template>
    </header>

    <div class="m-body" :class="{ 'is-batch': selecting }">
      <p class="count">{{ total ? `${total} 篇` : '还没有笔记' }}</p>

      <div v-if="loading" class="m-empty">正在加载…</div>

      <div v-else-if="!notes.length" class="m-empty">
        <strong>从第一条笔记开始</strong>
        长按任意一条可以打开菜单，左滑可直接删除。
      </div>

      <MNoteRow
        v-for="note in notes"
        v-else
        :key="note.id"
        :note="note"
        meta
        :folder-label="note.path_label || folderNames[note.folder_id ?? ''] || ''"
        :selecting="selecting"
        :picked="picked.has(note.id)"
        @open="openNote"
        @toggle="toggle"
        @menu="menuNote = $event"
        @remove="quickDelete"
      />
    </div>

    <button v-if="!selecting" type="button" class="m-fab" aria-label="新建笔记" @click="create">
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" aria-hidden="true">
        <path d="M12 5.5v13M5.5 12h13" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      </svg>
    </button>

    <!-- 多选操作条：选着东西时 Tab 栏藏起来，避免误触换页 -->
    <div v-if="selecting" class="m-batch">
      <button type="button" :disabled="busy || !pickedCount" @click="sheet = 'actions'">
        {{ busy ? '处理中…' : '操作' }} · {{ pickedCount }}
      </button>
      <button type="button" @click="picked = new Set(notes.map((n) => n.id))">全选</button>
    </div>

    <MSheet
      :open="sheet !== ''"
      :title="
        sheet === 'export'
          ? '导出为'
          : sheet === 'move'
            ? '移动到'
            : sheet === 'remove'
              ? `删除所选 ${pickedCount} 篇？`
              : '对这些笔记'
      "
      :items="
        sheet === 'export' ? exportItems : sheet === 'move' ? moveItems : sheet === 'remove' ? removeItems : actionItems
      "
      @pick="onPick"
      @close="sheet = ''"
    />

    <MNoteActions
      :note="menuNote"
      @close="menuNote = null"
      @done="load"
      @select="enterSelect"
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
  padding: 12px var(--m-pad) 8px;
  font-size: var(--m-fs-meta);
  color: var(--text-2);
}

.m-batch {
  position: absolute;
  left: 0;
  right: 0;
  /* 贴在 Tab 栏上沿：Tab 栏保留，用户随时能换页，操作条不吞掉导航 */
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
