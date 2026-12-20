<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { DavError, foldersApi, notesApi } from '@/storage/notes';
import { useSelectionStore } from '@/stores/selection';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { flattenMoveTargets, pickableFolders, type MoveTargetRow } from '@/utils/folder-tree';
import { moveBack, moveFolder, toastWithUndo, type MoveOrigin, type MoveTarget } from '@/services/note-move';
import UiIcon from '@/components/UiIcon.vue';
import { buildSidebarRows, sidebarNoteKey, type SidebarRow } from '@/utils/sidebar-tree';
import { createLatest } from '@/utils/latest';
import { useLongPress } from '@/utils/long-press';
import AppHeader from '@/components/AppHeader.vue';
import AppDialog from '@/components/AppDialog.vue';
import BatchToolbar from '@/components/BatchToolbar.vue';
import SelectToggle from '@/components/SelectToggle.vue';
import EmptyState from '@/components/EmptyState.vue';
import DeskSkeleton from '@/components/DeskSkeleton.vue';
import NoteActionMenu from '@/components/NoteActionMenu.vue';
import { navArea } from '@/utils/overlay-state';
import EmptyArt from '@/components/EmptyArt.vue';

const router = useRouter();
const folders = ref<FolderDTO[]>([]);
const notes = ref<NoteSummaryDTO[]>([]);
const loading = ref(true);
let loadedOnce = false;
const ui = useUiStore();
const sync = useSyncStore();
const sel = useSelectionStore();

const createOpen = ref(false);
const createParent = ref<string | null>(null);
const createName = ref('');

const renameOpen = ref(false);
const renameTarget = ref<FolderDTO | null>(null);
const renameName = ref('');

const deleteOpen = ref(false);
const deleteTarget = ref<FolderDTO | null>(null);
const sheetTarget = ref<FolderDTO | null>(null);
const busy = ref(false);

/* 移动到… */
const moveOpen = ref(false);
const moveTarget = ref<FolderDTO | null>(null);

/**
 * 展开着的文件夹。
 * 默认空集 = 一进来只看到最顶层，层级深的时候不会一屏全是子项；
 * 状态只属于本次进入本页 —— 不落盘，下次进来照旧从「只看到最顶层」开始。
 */
const expanded = ref<Set<string>>(new Set());

/** 统一树：纯文件夹 + 可嵌套笔记，按展开状态拉平（与侧栏同一套 buildSidebarRows） */
const rows = computed(() => buildSidebarRows(folders.value, notes.value, expanded.value));

/** 旧页面目录（page_id 非空）由对应笔记代表，不当作文件夹行/多选目标 */
const pureFolders = computed(() => folders.value.filter((folder) => folder.page_id == null));

function toggleKey(key: string): void {
  const next = new Set(expanded.value);
  if (!next.delete(key)) next.add(key);
  expanded.value = next;
}

function toggleRow(row: SidebarRow): void {
  if (row.kind === 'folder') toggleKey(row.folder.id);
  else toggleKey(sidebarNoteKey(row.note.id));
}

/** 兼容旧的 toggle(folderId) 调用（新建文件夹后展开） */
function toggle(id: string): void {
  toggleKey(id);
}

/** 刚把东西放进某个文件夹，就把那一层铺开 —— 否则用户建完/移完看不到自己刚做的事 */
function expand(id: string | null): void {
  if (!id || expanded.value.has(id)) return;
  expanded.value = new Set(expanded.value).add(id);
}

const totalNotes = computed(() => notes.value.length);

/** 「移动到…」统一目标树：根 / 纯文件夹 / 笔记，排除自己与整棵子树 */
const moveTargets = computed<MoveTargetRow[]>(() =>
  moveTarget.value ? flattenMoveTargets(folders.value, notes.value, [moveTarget.value.id]) : [],
);

/* ------------------------------ 多选 ------------------------------ */

/** 选中，但只认当前列表里还在的 */
const selectedIds = computed(() =>
  pureFolders.value.map((f) => f.id).filter((id) => sel.has(id)),
);
const allIds = computed(() => pureFolders.value.map((f) => f.id));
/** 批量移动的目标：同样要排掉**每一个**选中的文件夹及其子树（单条规则取并集） */
const batchTargets = computed(() => pickableFolders(folders.value, selectedIds.value));
const labelOf = (id: string): string =>
  pureFolders.value.find((f) => f.id === id)?.name ?? '这个文件夹';

/** 长按：一次只可能有一条被按住，所以复用同一个计时器 */
const pressId = ref('');
const press = useLongPress(() => enterSelect(pressId.value));

function startPress(id: string, event: PointerEvent): void {
  pressId.value = id;
  press.start(event);
}

function enterSelect(id: string): void {
  if (!sel.selecting) sel.enterSelecting('folders');
  if (id) sel.toggle(id);
}

/** 顶栏「选择」：进入多选并选中第一个（不选的话批量栏所有按钮都是灰的） */
function startSelect(): void {
  if (sel.selecting) return;
  sel.enterSelecting('folders');
  const first = rows.value.find((row) => row.kind === 'folder');
  if (first && first.kind === 'folder') sel.toggle(first.folder.id);
}

/** 行内菜单里的「选择」：关菜单 + 从这一条开始多选 */
function selectFromSheet(folder: FolderDTO): void {
  sheetTarget.value = null;
  enterSelect(folder.id);
}

function onPick(folder: FolderDTO): void {
  if (sel.selecting) sel.toggle(folder.id);
  else enterSelect(folder.id);
}

/** 页面目录也能查看它目录里的内容（子文件夹与子笔记） */
function openFolder(folder: FolderDTO): void {
  sheetTarget.value = null;
  void router.push(`/folders/${folder.id}`);
}

/**
 * 多选态和长按都要拦掉跳转。
 * 🔴 必须在**捕获阶段**：`RouterLink` 自己的 onClick 挂在 `<a>` 上、在目标阶段跑，
 * 比模板里的冒泡处理器更早，靠冒泡 `preventDefault` 拦不住（实测会照跳）。
 */
function onRowCapture(event: MouseEvent, folder: FolderDTO): void {
  if ((event.target as HTMLElement | null)?.closest('button')) return;
  const long = press.consume();
  const mod = event.ctrlKey || event.metaKey;
  const range = event.shiftKey;
  if (!sel.selecting && !long && !mod && !range) return;
  event.preventDefault();
  event.stopPropagation();
  // 长按回调自己已经 enterSelect / toggle 过；这里只负责拦下 RouterLink 跳转
  if (long) return;
  if (!sel.selecting) sel.enterSelecting('folders');
  if (range) sel.selectRange(allIds.value, folder.id);
  else sel.toggle(folder.id);
}

const loadLatest = createLatest();
async function load(): Promise<void> {
  const token = loadLatest.begin();
  if (!loadedOnce) loading.value = true;
  try {
    const [folderRes, noteRes] = await Promise.all([
      foldersApi.list(),
      notesApi.list({ limit: 100_000 }),
    ]);
    if (!loadLatest.isLatest(token)) return;
    folders.value = folderRes.items;
    notes.value = noteRes.items;
    loadedOnce = true;
  } catch {
    if (loadLatest.isLatest(token)) ui.toast('文件夹加载失败');
  } finally {
    if (loadLatest.isLatest(token)) loading.value = false;
  }
}

/** 根目录新建笔记 */
async function createNote(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/notes/${res.note.id}?new=1`);
  } catch {
    ui.toast('新建失败，请稍后重试');
  }
}

function openCreate(parentId: string | null): void {
  sheetTarget.value = null;
  createParent.value = parentId;
  createName.value = '';
  createOpen.value = true;
}

async function submitCreate(): Promise<void> {
  const name = createName.value.trim();
  if (!name) {
    ui.toast('请输入文件夹名称');
    return;
  }
  busy.value = true;
  try {
    await foldersApi.create({ name, parent_id: createParent.value });
    createOpen.value = false;
    expand(createParent.value);
    ui.toast('已创建');
    await load();
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '创建失败');
  } finally {
    busy.value = false;
  }
}

function openRename(folder: FolderDTO): void {
  sheetTarget.value = null;
  renameTarget.value = folder;
  renameName.value = folder.name;
  renameOpen.value = true;
}

async function submitRename(): Promise<void> {
  const target = renameTarget.value;
  const name = renameName.value.trim();
  if (!target || !name) return;
  if (name === target.name) {
    renameOpen.value = false;
    return;
  }
  busy.value = true;
  const oldName = target.name;
  try {
    const res = await foldersApi.rename(target.id, name);
    renameOpen.value = false;
    await load();
    toastWithUndo('已重命名', async () => {
      await foldersApi.rename(res.folder.id, oldName);
      await load();
    });
  } catch {
    ui.toast('重命名失败');
  } finally {
    busy.value = false;
  }
}

function openDelete(folder: FolderDTO): void {
  sheetTarget.value = null;
  deleteTarget.value = folder;
  deleteOpen.value = true;
}

function openMove(folder: FolderDTO): void {
  // 与其它 open* 一样顺手关掉列表弹层：弹层已归到 z-index 21（见 styles/app.css），
  // AppDialog(22) 本来就盖得住它，关掉只是为了让用户点完对话框回到干净的页面。
  sheetTarget.value = null;
  moveTarget.value = folder;
  moveOpen.value = true;
}

async function submitMove(target: MoveTarget): Promise<void> {
  const folder = moveTarget.value;
  if (!folder) return;
  busy.value = true;
  const origin: MoveOrigin = folder.parent_note_id
    ? { kind: 'note', id: folder.parent_note_id }
    : { kind: 'folder', id: folder.parent_id ?? null };
  try {
    const res = await moveFolder(folder.id, target);
    moveOpen.value = false;
    if (target.kind === 'folder' && target.id) toggleKey(target.id);
    const where =
      target.kind === 'note'
        ? `「${target.label ?? '笔记'}」`
        : target.kind === 'folder'
          ? `「${target.label ?? '文件夹'}」`
          : '根目录';
    await load();
    toastWithUndo(
      res.id !== folder.id || res.targetUpgraded ? `已移动到${where}` : `已移动到${where}`,
      async () => {
        await moveBack('folder', res.id, origin);
        await load();
      },
    );
  } catch (err) {
    // 防环等拒绝理由由数据层给出，直接透传
    ui.toast(err instanceof DavError ? err.message : err instanceof Error ? err.message : '移动失败');
  } finally {
    busy.value = false;
  }
}

async function submitDelete(): Promise<void> {
  const target = deleteTarget.value;
  if (!target) return;
  busy.value = true;
  try {
    await foldersApi.remove(target.id);
    deleteOpen.value = false;
    ui.toast('文件夹已删除，里面内容已上移到上一级');
    await load();
  } catch {
    ui.toast('删除失败');
  } finally {
    busy.value = false;
  }
}

/* ------------------------------ 键盘导航（↑/↓ 或 j/k） ------------------------------ */

const kbIndex = ref(-1);
/** 笔记行 F2 / Delete 复用 NoteActionMenu 对话框 */
const noteMenu = ref<NoteSummaryDTO | null>(null);
const noteIntent = ref<'rename' | 'delete' | null>(null);
const noteIntentSeq = ref(0);

function focusRowAt(index: number): void {
  if (!rows.value.length) return;
  const next = Math.max(0, Math.min(rows.value.length - 1, index));
  kbIndex.value = next;
  void nextTick(() => {
    document.querySelector(`[data-kb-row="${next}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

function openNoteIntent(note: NoteSummaryDTO, intent: 'rename' | 'delete'): void {
  noteIntent.value = null;
  noteMenu.value = note;
  noteIntent.value = intent;
  noteIntentSeq.value += 1;
}

function onNoteMenuOpen(note: NoteSummaryDTO): void {
  noteIntent.value = null;
  noteMenu.value = note;
}

function onNoteMenuClose(): void {
  noteMenu.value = null;
  noteIntent.value = null;
}

function onWindowKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && sheetTarget.value) {
    event.preventDefault();
    sheetTarget.value = null;
    return;
  }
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
    sel.enterSelecting('folders');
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
  const list = rows.value;
  if (!list.length) return;
  const key = event.key;
  if (key === 'ArrowDown' || key === 'j') {
    event.preventDefault();
    focusRowAt(kbIndex.value < 0 ? 0 : kbIndex.value + 1);
  } else if (key === 'ArrowUp' || key === 'k') {
    event.preventDefault();
    focusRowAt(kbIndex.value < 0 ? 0 : kbIndex.value - 1);
  } else if (key === 'Home') {
    event.preventDefault();
    focusRowAt(0);
  } else if (key === 'End') {
    event.preventDefault();
    focusRowAt(list.length - 1);
  } else if (key === 'Enter' && kbIndex.value >= 0) {
    const row = list[kbIndex.value];
    if (!row) return;
    event.preventDefault();
    if (row.kind === 'folder') openFolder(row.folder);
    else void router.push(`/notes/${row.note.id}`);
  } else if (key === 'F2' && kbIndex.value >= 0) {
    const row = list[kbIndex.value];
    if (!row) return;
    event.preventDefault();
    if (row.kind === 'folder') openRename(row.folder);
    else openNoteIntent(row.note, 'rename');
  } else if ((key === 'Delete' || key === 'Backspace') && kbIndex.value >= 0) {
    const row = list[kbIndex.value];
    if (!row) return;
    event.preventDefault();
    if (row.kind === 'folder') openDelete(row.folder);
    else openNoteIntent(row.note, 'delete');
  } else if (key === 'ArrowRight' && kbIndex.value >= 0 && list[kbIndex.value]?.hasChildren) {
    const row = list[kbIndex.value];
    if (!row?.expanded) {
      event.preventDefault();
      toggleRow(row);
    }
  } else if (key === 'ArrowLeft' && kbIndex.value >= 0 && list[kbIndex.value]?.hasChildren) {
    const row = list[kbIndex.value];
    if (row?.expanded) {
      event.preventDefault();
      toggleRow(row);
    }
  } else if (key === 'Escape' && kbIndex.value >= 0) {
    kbIndex.value = -1;
  }
}

onMounted(() => {
  void load();
  window.addEventListener('keydown', onWindowKey);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKey);
});

/** 缓存层在后台校验出云端有更新，列表跟着刷一次 */
watch(() => sync.dataVersion, () => {
  void load();
  kbIndex.value = -1;
});

watch(
  () => rows.value.length,
  () => {
    if (kbIndex.value >= rows.value.length) kbIndex.value = rows.value.length - 1;
  },
);
</script>

<template>
  <div class="page" @pointerenter="navArea.current = 'main'">
    <AppHeader :crumbs="[{ label: '文件夹' }]">
      <template #actions>
        <SelectToggle
          v-if="!loading && pureFolders.length"
          :selecting="sel.selecting"
          @start="startSelect"
          @exit="sel.exitSelecting()"
        />
      </template>
    </AppHeader>

    <div class="page-body">
      <div class="folder-actions">
        <button class="btn-major" type="button" @click="createNote">新建笔记</button>
        <button class="btn-major full" type="button" @click="openCreate(null)">新建文件夹</button>
      </div>

      <p class="section-title">
        {{
          rows.length
            ? `${pureFolders.length} 个文件夹 · ${totalNotes} 篇笔记`
            : '文件夹与笔记'
        }}
      </p>

      <DeskSkeleton v-if="loading" kind="rows" :count="4" />

      <EmptyState v-else-if="!rows.length" title="这里还没有内容" hint="点上面的按钮，新建一篇笔记或用文件夹归类">
        <template #art>
          <EmptyArt />
        </template>
      </EmptyState>

      <div v-else class="stack list">
        <template v-for="(row, index) in rows" :key="row.kind === 'folder' ? row.folder.id : `n:${row.note.id}`">
          <div
            v-if="row.kind === 'folder'"
            class="folder-row"
            :class="{
              'is-selectable': sel.selecting,
              'is-selected': sel.has(row.folder.id),
              'is-kb-focus': index === kbIndex,
            }"
            :data-kb-row="index"
            :style="{ paddingLeft: `calc(var(--sp-2) * 2 + ${row.depth * 18}px)` }"
            @click.capture="onRowCapture($event, row.folder)"
            @pointerdown="startPress(row.folder.id, $event)"
            @pointerup="press.cancel"
            @pointercancel="press.cancel"
            @pointerleave="press.cancel"
          >
            <button
              type="button"
              class="pick"
              :aria-pressed="sel.has(row.folder.id)"
              :aria-label="sel.has(row.folder.id) ? '取消选择' : '选择'"
              @click.stop="onPick(row.folder)"
            >
              <UiIcon name="check" :size="14" :stroke="2.4" />
            </button>

            <button
              v-if="row.hasChildren"
              class="twist"
              type="button"
              :aria-expanded="row.expanded"
              :aria-label="row.expanded ? '折叠' : '展开'"
              @pointerdown.stop
              @click.stop="toggleRow(row)"
            >
              <UiIcon name="chevron" :size="14" :stroke="2" />
            </button>
            <span v-else class="twist" aria-hidden="true" />

            <RouterLink class="folder-link" :to="`/folders/${row.folder.id}`">
              <span class="folder-name">📁 {{ row.folder.name }}</span>
              <span class="folder-count mono">{{ row.folder.note_count }}</span>
            </RouterLink>
            <button class="folder-more" type="button" aria-label="更多" @click="sheetTarget = row.folder">
              <UiIcon name="more" :size="18" />
            </button>
          </div>

          <div
            v-else
            class="folder-row note-row"
            :class="{ 'is-kb-focus': index === kbIndex }"
            :data-kb-row="index"
            :style="{ paddingLeft: `calc(var(--sp-2) * 2 + ${row.depth * 18}px)` }"
          >
            <button
              v-if="row.hasChildren"
              class="twist"
              type="button"
              :aria-expanded="row.expanded"
              :aria-label="row.expanded ? '折叠' : '展开'"
              @click.stop="toggleRow(row)"
            >
              <UiIcon name="chevron" :size="14" :stroke="2" />
            </button>
            <span v-else class="twist" aria-hidden="true" />
            <RouterLink class="folder-link note-link" :to="`/notes/${row.note.id}`">
              <span class="folder-name">{{ row.note.title }}</span>
              <span v-if="(row.note.child_note_count ?? 0) > 0" class="note-child">
                {{ row.note.child_note_count }} 篇子笔记
              </span>
            </RouterLink>
          </div>
        </template>
      </div>
    </div>

    <NoteActionMenu
      :note="noteMenu"
      :intent="noteIntent"
      :intent-seq="noteIntentSeq"
      @close="onNoteMenuClose"
      @done="load"
    />

    <BatchToolbar
      v-if="sel.selecting && sel.source === 'list'"
      context="folders"
      :ids="selectedIds"
      :all-ids="allIds"
      :label-of="labelOf"
      :targets="batchTargets"
      @done="load"
    />

    <!-- 行内操作 -->
    <Teleport to="body">
      <Transition name="sheet">
        <div v-if="sheetTarget" class="sheet-mask" @click.self="sheetTarget = null">
          <div class="sheet glass">
            <p class="sheet-title">{{ sheetTarget.name }}</p>
            <button type="button" class="sheet-item" @click="selectFromSheet(sheetTarget)">选择</button>
            <button type="button" class="sheet-item" @click="openCreate(sheetTarget.id)">新建子文件夹</button>
            <button type="button" class="sheet-item" @click="openRename(sheetTarget)">重命名</button>
            <button type="button" class="sheet-item" @click="openMove(sheetTarget)">移动到…</button>
            <button type="button" class="sheet-item is-danger" @click="openDelete(sheetTarget)">删除文件夹</button>
            <button type="button" class="sheet-item is-cancel" @click="sheetTarget = null">取消</button>
          </div>
        </div>
      </Transition>
    </Teleport>

    <AppDialog
      :open="createOpen"
      :title="createParent ? '新建子文件夹' : '新建文件夹'"
      confirm-label="创建"
      :busy="busy"
      @close="createOpen = false"
      @confirm="submitCreate"
    >
      <input
        v-model="createName"
        class="dialog-input"
        type="text"
        placeholder="文件夹名称"
        maxlength="60"
        @keyup.enter="submitCreate"
      />
    </AppDialog>

    <AppDialog
      :open="renameOpen"
      title="重命名"
      confirm-label="保存"
      :busy="busy"
      @close="renameOpen = false"
      @confirm="submitRename"
    >
      <input
        v-model="renameName"
        class="dialog-input"
        type="text"
        maxlength="60"
        @keyup.enter="submitRename"
      />
    </AppDialog>

    <AppDialog
      :open="deleteOpen"
      title="删除这个文件夹？"
      confirm-label="删除"
      danger
      :busy="busy"
      @close="deleteOpen = false"
      @confirm="submitDelete"
    >
      <p class="tip">
        「{{ deleteTarget?.name }}」里的 {{ deleteTarget?.note_count ?? 0 }} 篇笔记和子文件夹会移动到上一级，笔记不会被删除。
      </p>
    </AppDialog>

    <AppDialog
      :open="moveOpen"
      title="移动到"
      confirm-label="关闭"
      :busy="busy"
      @close="moveOpen = false"
      @confirm="moveOpen = false"
    >
      <div class="folder-list">
        <button
          type="button"
          class="folder-pick"
          data-kind="root"
          :disabled="busy"
          @click="submitMove({ kind: 'root', id: null, label: '根目录' })"
        >
          <span class="target-row"><UiIcon name="home" :size="16" /><span>根目录</span></span>
        </button>
        <button
          v-for="row in moveTargets"
          :key="`${row.kind}:${row.id}`"
          type="button"
          class="folder-pick"
          :data-kind="row.kind"
          :data-id="row.id"
          :disabled="busy"
          @click="submitMove({ kind: row.kind, id: row.id, label: row.label })"
        >
          <span class="target-row" :style="{ paddingLeft: `calc(${row.depth * 16}px)` }">
            <UiIcon :name="row.kind === 'folder' ? 'folder' : 'note'" :size="16" />
            <span class="target-label">{{ row.label }}</span>
            <span class="target-kind">{{ row.kind === 'folder' ? '文件夹' : '笔记' }}</span>
          </span>
        </button>
      </div>
    </AppDialog>
  </div>
</template>

<style scoped>
.folder-actions {
  display: flex;
  gap: var(--sp-1);
}

.btn-major.full {
  flex: 1 1 auto;
}

.target-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.target-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.target-kind {
  flex: none;
  font-size: 11px;
  color: var(--text-2);
  opacity: 0.75;
}

.note-row .note-link {
  gap: var(--sp-1);
}

.note-row .note-child {
  flex: none;
  font-size: 11px;
  color: var(--text-2);
  opacity: 0.85;
}

.list {
  margin-top: var(--sp-2);
}

.folder-row {
  position: relative;
  display: flex;
  align-items: center;
  /* 0.4.29 大库渲染优化：视口外行不参与布局/绘制（含子项缩进时用估算高度占位） */
  content-visibility: auto;
  contain-intrinsic-size: auto 46px;
  border-radius: var(--r-lg);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  transition:
    transform var(--dur) var(--ease-spring),
    background-color var(--dur-fast) var(--ease-smooth);
}

.folder-row:hover {
  transform: translateY(-1px);
}

.folder-row.is-selected {
  background: var(--accent-soft);
}

/* 悬停勾选框：桌面端进多选的入口；收起时不占点击，不挡名字上的跳转 */
.pick {
  position: absolute;
  top: 50%;
  left: 8px;
  transform: translateY(-50%);
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--r-xs);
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

.folder-row:hover .pick,
.folder-row.is-selectable .pick,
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

/* 「移动到…」的候选清单样式在 styles/app.css —— 批量移动复用同一套。
   勾选框固定在最左（8–28px），所以行的左内边距留到 2×sp-2，让折叠箭头从它右边起排；
   箭头不参与行内缩进，名字的起点 = 行 padding + 箭头宽 + 这一点间隙。 */
.folder-link {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: var(--sp-2);
  padding-left: 4px;
  color: inherit;
}

/* 折叠箭头：与侧边栏那棵树同一套（有子项的才画，叶子用空 span 占位） */
.twist {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 24px;
  flex: none;
  color: var(--text-2);
  border-radius: var(--r-xs);
}

button.twist svg {
  transition: transform var(--dur-fast) var(--ease-smooth);
}

button.twist[aria-expanded='true'] svg {
  transform: rotate(90deg);
}

button.twist:hover {
  color: var(--text);
}

.folder-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.folder-count {
  font-size: 12px;
  color: var(--text-2);
  flex: none;
}

.folder-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  margin-right: 4px;
  border-radius: var(--r-pill);
  color: var(--text-2);
}

.folder-more:hover {
  color: var(--text);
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
.dialog-input:focus {
  outline: none;
  border-color: var(--accent);
}

.tip {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-2);
}

/*
 * .sheet-mask / .sheet / .sheet-item 与入场动画都在 styles/app.css（全局一份，四个底部弹层共用）。
 * 层级：侧栏 20 < 弹层 21 < AppDialog 22 < .toast 30 —— 弹层从 25 降到 21 之后，
 * 「先关掉 sheet 再开对话框」就不再是必需的了（对话框本来就盖得住它）。
 */

</style>
