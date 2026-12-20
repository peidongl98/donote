<script setup lang="ts">
/**
 * 回收站：按**顶层条目**组织（一次删除动作 = 一条），树形可展开。
 *
 *   删一篇笔记 → 一条（就是那一篇）
 *   删一个文件夹 → 一条（整棵子树：笔记、子文件夹、各自的 .assets 都在里面）
 *
 * 时间只有顶层条目有，30 天到期整条一起清（自动清理在设置页，见 `purgeExpiredTrash`）。
 * 允许整条恢复，也允许单独恢复 / 彻底删除某一子项 —— 摘出去的子项不再受原时间约束。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { createLatest } from '@/utils/latest';
import type { TrashChild, TrashEntry } from '@/storage/notes';
import {
  DavError,
  encodeId,
  listTrashEntries,
  purgeTrashChild,
  purgeTrashEntry,
  restoreTrashChild,
  restoreTrashEntry,
  trashNoteHasAssets,
} from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { readTrashAuto, runTrashAutoClean } from '@/services/trash-auto';
import { runOptimistic } from '@/services/optimistic';
import AppDialog from '@/components/AppDialog.vue';
import AppHeader from '@/components/AppHeader.vue';
import EmptyState from '@/components/EmptyState.vue';
import DeskSkeleton from '@/components/DeskSkeleton.vue';
import SelectToggle from '@/components/SelectToggle.vue';
import UiIcon from '@/components/UiIcon.vue';
import TrashNode from '@/components/TrashNode.vue';
import { navArea } from '@/utils/overlay-state';

const entries = ref<TrashEntry[]>([]);
const loading = ref(true);
const busy = ref(false);

const ui = useUiStore();
const sync = useSyncStore();
const router = useRouter();

/** 保留天数（设置项的现值），页面上说一句「到期自动清」时要显示 */
const keepDays = ref(readTrashAuto().days);

/** 右键 / 长按打开的顶层条目（贴内容列的底部弹层，与列表页一致） */
const menuEntry = ref<TrashEntry | null>(null);
/** 待确认的彻底删除 */
const purgeTarget = ref<{ node: TrashEntry | TrashChild; entry: TrashEntry; top: boolean } | null>(null);
/** 单独恢复带附件的笔记：先问一句 */
const assetsTarget = ref<{ node: TrashEntry | TrashChild; entry: TrashEntry } | null>(null);

/* ------------------------------ 顶层条目多选批量 ------------------------------ */
const selecting = ref(false);
const selectedIds = ref<Set<string>>(new Set());
const anchor = ref<string | null>(null);
const entryIds = computed(() => entries.value.map((entry) => entry.entry));
const selectedEntries = computed(() => entries.value.filter((entry) => selectedIds.value.has(entry.entry)));
const selectedCount = computed(() => selectedEntries.value.length);

function enterSelect(seed?: string): void {
  if (!selecting.value) {
    selecting.value = true;
    selectedIds.value = new Set();
    anchor.value = null;
  }
  if (seed) toggleEntry(seed);
}

function exitSelect(): void {
  selecting.value = false;
  selectedIds.value = new Set();
  anchor.value = null;
}

function toggleEntry(id: string): void {
  if (!selecting.value) enterSelect();
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
  anchor.value = id;
}

function rangeEntry(id: string): void {
  if (!selecting.value) enterSelect();
  const all = entryIds.value;
  const from = anchor.value ? all.indexOf(anchor.value) : -1;
  const to = all.indexOf(id);
  if (from < 0 || to < 0) {
    toggleEntry(id);
    return;
  }
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  selectedIds.value = new Set(all.slice(start, end + 1));
}

function selectAllEntries(): void {
  if (!entries.value.length) return;
  selecting.value = true;
  selectedIds.value = new Set(entryIds.value);
  anchor.value = entryIds.value[0] ?? null;
}

/** 批量确认：purge = 彻底删除选中；empty = 清空回收站 */
const bulkConfirm = ref<'' | 'purge' | 'empty'>('');

async function restoreSelected(): Promise<void> {
  if (busy.value || !selectedEntries.value.length) return;
  const items = [...selectedEntries.value];
  busy.value = true;
  let ok = 0;
  let failed = 0;
  try {
    for (const entry of items) {
      try {
        await restoreTrashEntry(entry);
        ok += 1;
      } catch {
        failed += 1;
      }
    }
    exitSelect();
    await load({ quiet: true });
    ui.toast(failed ? `已恢复 ${ok} 条，${failed} 条失败` : `已恢复 ${ok} 条`, 3600);
  } finally {
    busy.value = false;
  }
}

async function runBulkConfirm(): Promise<void> {
  const kind = bulkConfirm.value;
  bulkConfirm.value = '';
  if (busy.value) return;
  const items = kind === 'empty' ? [...entries.value] : [...selectedEntries.value];
  if (!items.length) return;
  busy.value = true;
  let ok = 0;
  let failed = 0;
  try {
    for (const entry of items) {
      try {
        await purgeTrashEntry(entry);
        ok += 1;
      } catch {
        failed += 1;
      }
    }
    exitSelect();
    await load({ quiet: true });
    const verb = kind === 'empty' ? '清空' : '彻底删除';
    ui.toast(failed ? `已${verb} ${ok} 条，${failed} 条失败` : `已${verb} ${ok} 条`, 3600);
  } finally {
    busy.value = false;
  }
}

/**
 * 列回收站。
 *
 * `quiet` = 列表已经在屏上了，这次只是重取（操作后 / 后台对账报差异）。
 * 那种情况**不能**再把 `loading` 打回 true —— 整页退回三条白杠，用户会以为点坏了；
 * 更糟的是后台对账会反复通知，白杠就一直不散。`loading` 只表示「首屏还没出来」。
 */
const loadLatest = createLatest();
async function load(options: { quiet?: boolean } = {}): Promise<void> {
  const token = loadLatest.begin();
  if (!options.quiet) loading.value = true;
  try {
    const list = await listTrashEntries();
    if (!loadLatest.isLatest(token)) return;
    entries.value = list;
    const alive = new Set(list.map((entry) => entry.entry));
    if (selectedIds.value.size) {
      selectedIds.value = new Set([...selectedIds.value].filter((id) => alive.has(id)));
    }
    if (selecting.value && !selectedIds.value.size) exitSelect();
  } catch (err) {
    // 同上：撞限流时得让用户知道是「服务器让等一会」，不是「回收站坏了」
    if (loadLatest.isLatest(token)) {
      ui.toast(err instanceof DavError ? err.message : '回收站加载失败', 3600);
    }
  } finally {
    if (loadLatest.isLatest(token)) loading.value = false;
  }
}

/**
 * 自动清理。
 *
 * **排在列表之后**（`void`，不 await）：这一页的骨架屏只该等列表。
 * 清理内部要逐条 DELETE，等它等于让用户对着白杠多站一倍时间；
 * 而且清理用的就是刚列好的那份 entries，不再自己多列一遍。
 * 静默：只有真的清掉了才提示一句（用户需要知道东西去哪了）；限流等失败不报错。
 */
async function cleanExpired(): Promise<void> {
  const setting = readTrashAuto();
  keepDays.value = setting.days;
  if (!setting.enabled) return;
  const removed = await runTrashAutoClean(entries.value);
  if (!removed) return;
  ui.toast(`已按保留 ${setting.days} 天自动清理 ${removed} 条`, 3200);
  await load({ quiet: true });
}

/**
 * 恢复。
 *
 * 整条恢复不问 —— 那是用户点「恢复」时本来就想干的事。
 * **子项**单独恢复才问：一篇被删的笔记带着附件一起回去，用户不一定知道，问一句更稳妥。
 */
async function askRestore(node: TrashEntry | TrashChild, entry: TrashEntry, top: boolean): Promise<void> {
  menuEntry.value = null;
  if (!top && node.kind === 'note' && (await trashNoteHasAssets(node.path))) {
    assetsTarget.value = { node, entry };
    return;
  }
  runRestore(node, entry, top);
}

/** 恢复：界面先把条目拿走，网盘的「读回 → 写原位置 → 搬附件 → 删回收站那份」放后台 */
function runRestore(node: TrashEntry | TrashChild, entry: TrashEntry, top: boolean): void {
  assetsTarget.value = null;
  runOptimistic({
    paths: [top ? entry.path : node.path],
    run: () => (top ? restoreTrashEntry(entry) : restoreTrashChild(entry, node as TrashChild)),
    done: '已恢复',
    fail: '恢复失败，条目已恢复',
  });
}

function askPurge(node: TrashEntry | TrashChild, entry: TrashEntry, top: boolean): void {
  menuEntry.value = null;
  purgeTarget.value = { node, entry, top };
}

function runPurge(): void {
  const target = purgeTarget.value;
  if (!target) return;
  purgeTarget.value = null;
  const child = target.node as TrashChild;
  runOptimistic({
    paths: [target.top ? target.entry.path : child.path],
    run: () => (target.top ? purgeTrashEntry(target.entry) : purgeTrashChild(child)),
    done: '已彻底删除',
    fail: '删除失败，条目已恢复',
  });
}

/** 顶层笔记：点标题进详情（已删的笔记也能看，正文还在 .trash 里） */
function openEntry(entry: TrashEntry): void {
  menuEntry.value = null;
  void router.push(`/notes/${encodeId(entry.path)}`);
}

/** 附件确认框点「同意」 */
function confirmAssets(): void {
  const target = assetsTarget.value;
  if (target) void runRestore(target.node, target.entry, false);
}

/* ------------------------------ 键盘导航（顶层条目） ------------------------------ */

const kbIndex = ref(-1);

function focusEntryAt(index: number): void {
  if (!entries.value.length) return;
  const next = Math.max(0, Math.min(entries.value.length - 1, index));
  kbIndex.value = next;
  void nextTick(() => {
    document.querySelector(`.trash-page [data-kb-row="${next}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

function onWindowKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return;
  if (event.key === 'Escape') {
    if (menuEntry.value) {
      event.preventDefault();
      menuEntry.value = null;
      return;
    }
    if (bulkConfirm.value || assetsTarget.value || purgeTarget.value) return;
    if (selecting.value) {
      event.preventDefault();
      exitSelect();
      return;
    }
    if (kbIndex.value >= 0) {
      event.preventDefault();
      kbIndex.value = -1;
    }
    return;
  }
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
  if (document.querySelector('.mask, .sheet-mask, [role="dialog"], [role="menu"]')) return;
  if (navArea.current === 'sidebar') return;
  const mod = event.ctrlKey || event.metaKey;
  if (mod && !event.altKey && event.key.toLowerCase() === 'a') {
    if (!entries.value.length) return;
    event.preventDefault();
    selectAllEntries();
    return;
  }
  if (mod || event.altKey) return;
  if (selecting.value) return;
  const list = entries.value;
  if (!list.length) return;
  const key = event.key;
  if (key === 'ArrowDown' || key === 'j') {
    event.preventDefault();
    focusEntryAt(kbIndex.value < 0 ? 0 : kbIndex.value + 1);
  } else if (key === 'ArrowUp' || key === 'k') {
    event.preventDefault();
    focusEntryAt(kbIndex.value < 0 ? 0 : kbIndex.value - 1);
  } else if (key === 'Home') {
    event.preventDefault();
    focusEntryAt(0);
  } else if (key === 'End') {
    event.preventDefault();
    focusEntryAt(list.length - 1);
  } else if (key === 'Enter' && kbIndex.value >= 0) {
    const entry = list[kbIndex.value];
    if (!entry) return;
    event.preventDefault();
    openEntry(entry);
  } else if ((key === 'Delete' || key === 'Backspace') && kbIndex.value >= 0) {
    const entry = list[kbIndex.value];
    if (!entry) return;
    event.preventDefault();
    askPurge(entry, entry, true);
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onWindowKey);
  // 先给列表：清理是后台动作，不该挡住第一屏
  await load();
  void cleanExpired();
});

onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKey));

/** 缓存层在后台校验出云端有更新，列表跟着刷一次（安静地刷，不退回骨架屏） */
watch(() => sync.dataVersion, () => void load({ quiet: true }));

watch(
  () => entries.value.length,
  () => {
    if (kbIndex.value >= entries.value.length) kbIndex.value = entries.value.length - 1;
  },
);

const purgeLabel = (): string => {
  const target = purgeTarget.value;
  if (!target) return '';
  if (!target.top) return `「${(target.node as TrashChild).title}」`;
  return target.entry.kind === 'folder'
    ? `「${target.entry.title}」整个文件夹及其中的全部内容`
    : `「${target.entry.title}」`;
};
</script>

<template>
  <div class="page page-full trash-page" @pointerenter="navArea.current = 'main'">
    <AppHeader :crumbs="[{ label: '回收站' }]" back back-to="/settings">
      <template #actions>
        <SelectToggle
          v-if="!loading && entries.length"
          :selecting="selecting"
          @start="selectAllEntries"
          @exit="exitSelect"
        />
      </template>
    </AppHeader>

    <div class="page-body">
      <template v-if="loading">
        <DeskSkeleton kind="rows" :count="4" />
        <p class="load-hint">正在读取删除记录 —— 网盘限速，每条约要排 3 秒，条数多时会慢</p>
      </template>

      <EmptyState v-else-if="!entries.length" title="回收站是空的" hint="删除笔记后会先进入这里，随时可以恢复">
        <template #icon><UiIcon name="trash" :size="24" /></template>
      </EmptyState>

      <p v-else class="lead">
        共 {{ entries.length }} 条删除记录，保留 {{ keepDays }} 天后自动清理。删掉的文件夹在这里是整条，
        展开后可以单独恢复里面的某一项。
      </p>

      <div v-if="!loading && entries.length" class="stack">
        <TrashNode
          v-for="(entry, index) in entries"
          :key="entry.entry"
          :node="entry"
          :entry="entry"
          top
          :depth="0"
          :busy="busy"
          :selectable="selecting"
          :selected="selectedIds.has(entry.entry)"
          :focused="index === kbIndex"
          :kb-row="index"
          @restore="askRestore"
          @purge="askPurge"
          @open="openEntry"
          @menu="menuEntry = $event"
          @toggle="toggleEntry($event.entry)"
          @range="rangeEntry($event.entry)"
        />
      </div>
    </div>

    <!-- 贴内容列的底部弹层（与列表页的笔记菜单同一形态） -->
    <Teleport to="body">
      <Transition name="sheet">
        <div v-if="menuEntry" class="sheet-mask" @click.self="menuEntry = null">
          <div class="sheet glass">
            <p class="sheet-title">
              {{ menuEntry.kind === 'folder' ? '📁 ' : '' }}{{ menuEntry.title }}
            </p>
            <button
              type="button"
              class="sheet-item"
              :disabled="busy"
              @click="askRestore(menuEntry, menuEntry, true)"
            >
              恢复
            </button>
            <button
              type="button"
              class="sheet-item is-danger"
              :disabled="busy"
              @click="askPurge(menuEntry, menuEntry, true)"
            >
              彻底删除
            </button>
            <button type="button" class="sheet-item is-cancel" @click="menuEntry = null">取消</button>
          </div>
        </div>
      </Transition>
    </Teleport>

    <AppDialog
      :open="Boolean(assetsTarget)"
      title="这篇笔记有附件"
      confirm-label="同意"
      :busy="busy"
      @close="assetsTarget = null"
      @confirm="confirmAssets"
    >
      <p class="tip">该笔记有关联附件，将一同被恢复，是否同意？</p>
    </AppDialog>

    <AppDialog
      :open="Boolean(purgeTarget)"
      title="彻底删除？"
      confirm-label="彻底删除"
      danger
      :busy="busy"
      @close="purgeTarget = null"
      @confirm="runPurge"
    >
      <p class="tip">{{ purgeLabel() }}将被从你的网盘里永久删除，无法恢复。</p>
    </AppDialog>

    <AppDialog
      :open="!!bulkConfirm"
      :title="bulkConfirm === 'empty' ? '清空回收站？' : '彻底删除选中的条目？'"
      :confirm-label="bulkConfirm === 'empty' ? '清空回收站' : '彻底删除'"
      danger
      :busy="busy"
      @close="bulkConfirm = ''"
      @confirm="runBulkConfirm"
    >
      <p v-if="bulkConfirm === 'empty'" class="tip">
        回收站里的 {{ entries.length }} 条记录将被永久删除，无法恢复。
      </p>
      <p v-else class="tip">
        选中的 {{ selectedCount }} 条记录将被从你的网盘里永久删除，无法恢复。
      </p>
    </AppDialog>

    <Transition name="trash-bar">
      <div v-if="selecting" class="trash-bar glass" role="toolbar" aria-label="回收站批量操作">
        <span class="count">已选 {{ selectedCount }} 项</span>
        <div class="ops">
          <button type="button" class="op" :disabled="busy || !selectedCount" @click="restoreSelected">
            <UiIcon name="restore" :size="16" />恢复选中
          </button>
          <button
            type="button"
            class="op is-danger"
            :disabled="busy || !selectedCount"
            @click="bulkConfirm = 'purge'"
          >
            <UiIcon name="delete" :size="16" />彻底删除
          </button>
          <button
            type="button"
            class="op is-danger"
            :disabled="busy || !entries.length"
            @click="bulkConfirm = 'empty'"
          >
            <UiIcon name="trash" :size="16" />清空回收站
          </button>
        </div>
        <button type="button" class="cancel" :disabled="busy" @click="exitSelect">取消</button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.lead {
  margin-bottom: var(--sp-1);
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.stack {
  padding-bottom: 96px;
}

.load-hint {
  margin-top: var(--sp-1);
  text-align: center;
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.trash-bar {
  position: fixed;
  left: calc(var(--content-offset) + (100% - var(--content-offset)) / 2);
  bottom: var(--sp-4);
  transform: translateX(-50%);
  z-index: 21;
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  width: min(calc(100% - var(--content-offset) - 2 * var(--sp-3)), 720px);
  padding: 10px var(--sp-2);
  border-radius: var(--r-pill);
  background: var(--glass-bg);
  box-shadow: var(--shadow-2);
}

.count {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ops {
  display: flex;
  gap: 4px;
}

.op,
.cancel {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 36px;
  padding: 0 12px;
  border-radius: var(--r-pill);
  font-size: 14px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.op {
  background: var(--surface);
  border: 1px solid var(--surface-border);
  color: var(--text);
}

.op.is-danger {
  color: var(--danger);
}

.op:hover:not(:disabled),
.cancel:hover:not(:disabled) {
  background: var(--accent-soft);
}

.cancel {
  color: var(--text-2);
}

.op:disabled,
.cancel:disabled {
  opacity: 0.45;
}

.trash-bar-enter-active,
.trash-bar-leave-active {
  transition:
    opacity var(--dur) var(--ease-smooth),
    transform var(--dur) var(--ease-spring);
}

.trash-bar-enter-from,
.trash-bar-leave-to {
  opacity: 0;
  transform: translate(-50%, 14px);
}

@media (prefers-reduced-motion: reduce) {
  .trash-bar-enter-active,
  .trash-bar-leave-active {
    transition: none;
  }
}
</style>
