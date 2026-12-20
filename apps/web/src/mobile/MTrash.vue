<script setup lang="ts">
/**
 * 回收站（移动端）。
 *
 * 有删除就必须有回收站：手机上误删一次，桌面端不在手边就找不回来。
 * 笔记和整个文件夹都在这里列出（与桌面同一套 `listTrashEntries`）：
 * 点按或长按打开操作抽屉，左滑露出「恢复 / 删除」；顶栏「选择」或长按进多选，
 * 底部可批量恢复 / 彻底删除 / 清空（二次确认），以及全选当前可见顶层条目。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  listTrashEntries,
  purgeTrashEntry,
  restoreTrashEntry,
  type TrashEntry,
} from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { runOptimistic } from '@/services/optimistic';
import { readTrashAuto, runTrashAutoClean } from '@/services/trash-auto';
import { createLatest } from '@/utils/latest';
import MSwipeRow, { type SwipeAction } from './MSwipeRow.vue';
import MSheet, { type SheetItem } from './MSheet.vue';
import MIcon from './MIcon.vue';
import { haptic } from './haptic';
import { createLongPress } from './gestures';
import { messageOf } from './undo';
import { clearBackHandler, goBack, setBackHandler } from './back';
import { useRouter } from 'vue-router';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();
const rows = ref<TrashEntry[]>([]);
const loading = ref(true);
const loaded = ref(false);
const target = ref<TrashEntry | null>(null);
const confirmHard = ref(false);
const selecting = ref(false);
const picked = ref<Set<string>>(new Set());
const confirmAction = ref<'' | 'hard' | 'clear'>('');
const pressId = ref('');

const swipeActions: SwipeAction[] = [
  { key: 'restore', label: '恢复' },
  { key: 'delete', label: '删除', danger: true },
];

const items: SheetItem[] = [
  { key: 'restore', label: '恢复' },
  { key: 'hard', label: '彻底删除（不可恢复）', danger: true },
];

const hardItems: SheetItem[] = [{ key: 'hard', label: '确认彻底删除', danger: true }];

const loadLatest = createLatest();
async function load(quiet = false): Promise<void> {
  const token = loadLatest.begin();
  if (!quiet) loading.value = true;
  try {
    const list = await listTrashEntries();
    if (!loadLatest.isLatest(token)) return;
    rows.value = list;
  } catch (err) {
    if (loadLatest.isLatest(token)) ui.toast(messageOf(err, '回收站读取失败'));
  } finally {
    if (loadLatest.isLatest(token)) {
      loading.value = false;
      loaded.value = true;
    }
  }
}

/* ------------------------------ 多选 ------------------------------ */

const pickedEntries = computed(() => rows.value.filter((row) => picked.value.has(row.entry)));
const pickedCount = computed(() => pickedEntries.value.length);
const allPicked = computed(() => rows.value.length > 0 && pickedCount.value === rows.value.length);

const press = createLongPress(() => {
  const entry = rows.value.find((row) => row.entry === pressId.value);
  if (entry) enterSelect(entry);
});

function startPress(entry: TrashEntry, event: PointerEvent): void {
  pressId.value = entry.entry;
  press.down(event);
}

function enterSelect(entry: TrashEntry): void {
  target.value = null;
  confirmAction.value = '';
  selecting.value = true;
  picked.value = new Set([...picked.value, entry.entry]);
  haptic(6);
}

function startSelect(): void {
  target.value = null;
  confirmAction.value = '';
  selecting.value = true;
  picked.value = new Set();
  haptic(6);
}

function exitSelect(): void {
  selecting.value = false;
  picked.value = new Set();
  confirmAction.value = '';
}

function toggle(entry: TrashEntry): void {
  const next = new Set(picked.value);
  if (next.has(entry.entry)) next.delete(entry.entry);
  else next.add(entry.entry);
  picked.value = next;
  haptic(4);
  if (!next.size) selecting.value = false;
}

function toggleAll(): void {
  picked.value = allPicked.value ? new Set() : new Set(rows.value.map((row) => row.entry));
  haptic(4);
}

function onRowClick(entry: TrashEntry): void {
  if (press.swallow()) return;
  if (selecting.value) toggle(entry);
  else openSheet(entry, false);
}

/* ------------------------------ 单条操作 ------------------------------ */

function openSheet(entry: TrashEntry, confirm: boolean): void {
  confirmHard.value = confirm;
  target.value = entry;
}

function doRestore(entry: TrashEntry): void {
  runOptimistic({
    paths: [entry.path],
    tree: true,
    run: () => restoreTrashEntry(entry),
    done: '已恢复',
    fail: '恢复失败，条目已恢复',
  });
}

function pick(key: string): void {
  const entry = target.value;
  if (!entry) return;
  // 彻底删除要二次确认：第一次只是把抽屉换成确认项，第二次才真删
  if (key === 'hard' && !confirmHard.value) {
    confirmHard.value = true;
    return;
  }
  target.value = null;
  const restore = key === 'restore';
  if (!restore) haptic(10);
  runOptimistic({
    paths: [entry.path],
    tree: true,
    run: () => (restore ? restoreTrashEntry(entry) : purgeTrashEntry(entry)),
    done: restore ? '已恢复' : '已彻底删除',
    fail: restore ? '恢复失败，条目已恢复' : '删除失败，条目已恢复',
  });
}

function onSwipe(entry: TrashEntry, key: string): void {
  if (selecting.value) return;
  if (key === 'restore') doRestore(entry);
  else openSheet(entry, true);
}

/* ------------------------------ 批量操作 ------------------------------ */

function restorePicked(): void {
  const entries = pickedEntries.value;
  if (!entries.length) return;
  exitSelect();
  runOptimistic({
    paths: entries.map((entry) => entry.path),
    tree: true,
    run: async () => {
      for (const entry of entries) await restoreTrashEntry(entry);
    },
    done: `已恢复 ${entries.length} 项`,
    fail: '恢复失败，条目已恢复',
  });
}

function askHardPicked(): void {
  if (!pickedEntries.value.length) return;
  confirmAction.value = 'hard';
}

function askClear(): void {
  if (!rows.value.length) return;
  confirmAction.value = 'clear';
}

function confirmBatch(): void {
  const action = confirmAction.value;
  confirmAction.value = '';
  const entries = action === 'hard' ? [...pickedEntries.value] : [...rows.value];
  if (!entries.length) return;
  exitSelect();
  haptic(10);
  runOptimistic({
    paths: entries.map((entry) => entry.path),
    tree: true,
    run: async () => {
      for (const entry of entries) await purgeTrashEntry(entry);
    },
    done: action === 'hard' ? `已彻底删除 ${entries.length} 项` : `已清空回收站（${entries.length} 项）`,
    fail: action === 'hard' ? '删除失败，条目已恢复' : '清空失败，条目已恢复',
  });
}

const confirmTitle = computed(() => {
  if (confirmAction.value === 'clear') return `清空回收站（${rows.value.length} 项）？`;
  return `彻底删除所选 ${pickedCount.value} 项？`;
});
const confirmItems = computed<SheetItem[]>(() => [
  {
    key: 'confirm',
    label: confirmAction.value === 'clear' ? '确认清空（不可恢复）' : '确认彻底删除（不可恢复）',
    danger: true,
  },
]);

/* ------------------------------ 返回 / 生命周期 ------------------------------ */

function onSystemBack(): void {
  if (confirmAction.value) {
    confirmAction.value = '';
    return;
  }
  if (target.value) {
    target.value = null;
    return;
  }
  if (selecting.value) {
    exitSelect();
  }
}

const confirmingState = computed(() => confirmAction.value !== '');

watch([target, confirmingState, selecting], () => {
  setBackHandler(target.value || confirmingState.value || selecting.value ? onSystemBack : null);
});

/** 乐观占位变化 / 后台结果落地后重取一次（安静地取，不退回「正在读取」） */
watch(
  () => sync.dataVersion,
  () => void load(true),
);

/**
 * 自动清理（与桌面回收站页同一套设置）：
 * 列完回收站再按保留天数清过期条目；静默，只有真清掉了才提示一句。
 */
async function cleanExpired(): Promise<void> {
  const setting = readTrashAuto();
  if (!setting.enabled) return;
  const removed = await runTrashAutoClean(rows.value);
  if (!removed) return;
  ui.toast(`已按保留 ${setting.days} 天自动清理 ${removed} 条`, 3200);
  try {
    rows.value = await listTrashEntries();
  } catch {
    /* 清完重列失败不影响删除已经生效，下次对账会再取 */
  }
}

onMounted(() => {
  void load().then(() => {
    if (rows.value.length) void cleanExpired();
  });
});
onUnmounted(() => clearBackHandler(onSystemBack));

function metaOf(entry: TrashEntry): string {
  const when = entry.deletedAt ? new Date(entry.deletedAt).toLocaleString('zh-CN') : '';
  const kind =
    entry.kind === 'folder' ? `文件夹${entry.children.length ? ` · ${entry.children.length} 项` : ''}` : '笔记';
  return `${when} · ${kind}`;
}
</script>

<template>
  <div class="m-trash">
    <header class="m-bar">
      <template v-if="selecting">
        <button type="button" class="m-action" @click="exitSelect">取消</button>
        <h1 class="m-title-center">已选 {{ pickedCount }} 项</h1>
        <span class="m-bar-gap" />
      </template>
      <template v-else>
        <button type="button" class="m-back" aria-label="返回" @click="goBack(router)">
          <MIcon name="chevron" :size="24" :stroke="1.9" class="back-ico" />
        </button>
        <h1>回收站</h1>
        <span class="hint">{{ rows.length }} 项</span>
        <button v-if="loaded && rows.length" type="button" class="m-action" @click="startSelect">选择</button>
      </template>
    </header>

    <div class="m-body" :class="{ 'is-batch': selecting }">
      <div v-if="!loaded" class="m-skel" aria-label="正在读取">
        <div class="sk-block m-skel-count" />
        <div class="m-card">
          <div v-for="n in 4" :key="n" class="m-skel-row">
            <div class="m-skel-lines">
              <span class="sk-block m-skel-title" :style="{ width: `${n % 2 ? 46 : 60}%` }" />
              <span class="sk-block m-skel-meta" style="width: 40%" />
            </div>
          </div>
        </div>
      </div>
      <div v-else-if="!rows.length" class="m-empty">
        <span class="m-empty-ico" aria-hidden="true"><MIcon name="trash" :size="30" /></span>
        <strong>回收站是空的</strong>
        删掉的笔记和文件夹会先放到这里。
      </div>
      <TransitionGroup v-else name="m-row-t" tag="div" class="m-card m-trash-card">
        <MSwipeRow
          v-for="entry in rows"
          :key="entry.entry"
          :id="'trash:' + entry.entry"
          :actions="swipeActions"
          :disabled="selecting || !!target || !!confirmAction"
          :full-swipe="false"
          @action="(key) => onSwipe(entry, key)"
        >
          <button
            type="button"
            class="m-row m-trash-row"
            :class="{ 'is-select': selecting, 'is-picked': picked.has(entry.entry) }"
            @click="onRowClick(entry)"
            @pointerdown="startPress(entry, $event)"
          >
            <span v-if="selecting" class="m-check" :class="{ on: picked.has(entry.entry) }" aria-hidden="true" />
            <span class="m-row-main">
              <span class="m-row-title">{{ entry.title || '无标题' }}</span>
              <span class="m-row-meta">{{ metaOf(entry) }}</span>
            </span>
          </button>
        </MSwipeRow>
      </TransitionGroup>
    </div>

    <!-- 批量条：全选 / 恢复 / 彻底删除 / 清空 -->
    <div v-if="selecting" class="m-batch m-trash-batch">
      <button type="button" :disabled="!rows.length" @click="toggleAll">
        <MIcon name="selectAll" :size="20" />
        <span>{{ allPicked ? '取消全选' : '全选' }}</span>
      </button>
      <button type="button" :disabled="!pickedCount" @click="restorePicked">
        <MIcon name="restore" :size="20" />
        <span>恢复</span>
      </button>
      <button type="button" class="is-danger" :disabled="!pickedCount" @click="askHardPicked">
        <MIcon name="delete" :size="20" />
        <span>彻底删除</span>
      </button>
      <button type="button" class="is-danger" :disabled="!rows.length" @click="askClear">
        <MIcon name="trash" :size="20" />
        <span>清空</span>
      </button>
    </div>

    <MSheet
      :open="!!target"
      :title="confirmHard ? '彻底删除后不可恢复' : target?.title || '这一项'"
      :items="confirmHard ? hardItems : items"
      @pick="pick"
      @close="target = null"
    />

    <MSheet
      :open="confirmAction !== ''"
      :title="confirmTitle"
      :items="confirmItems"
      @pick="confirmBatch"
      @close="confirmAction = ''"
    />
  </div>
</template>

<style scoped>
.m-trash {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.hint {
  font-size: 13px;
  color: var(--text-2);
}
.m-trash-card {
  margin-top: 12px;
}
.m-trash-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
}
.m-row-main {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
}
.m-row-meta {
  display: block;
  margin-top: 2px;
}
.back-ico {
  transform: rotate(180deg);
}

.m-trash .m-body.is-batch {
  padding-bottom: calc(86px + var(--safe-bottom, 0px));
}
.m-trash-batch {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 8;
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 4px;
  padding: 6px 10px calc(6px + var(--safe-bottom, 0px));
  background: color-mix(in srgb, var(--bg, var(--surface)) 97%, transparent);
  border-top: 1px solid var(--m-card-line);
}
.m-trash-batch button {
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
.m-trash-batch button:active {
  transform: scale(0.94);
  background: var(--surface);
}
.m-trash-batch button:disabled {
  opacity: 0.4;
}
.m-trash-batch button.is-danger {
  color: var(--danger, #e5484d);
}
</style>
