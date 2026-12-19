<script setup lang="ts">
/**
 * 回收站（移动端）。
 *
 * 有删除就必须有回收站：手机上误删一次，桌面端不在手边就找不回来。
 * 笔记和整个文件夹都在这里列出（与桌面同一套 `listTrashEntries`）：
 * 点按或长按打开操作抽屉，左滑露出「恢复 / 删除」，划到底不直接执行 —— 彻底删除必须确认。
 */
import { onMounted, onUnmounted, ref, watch } from 'vue';
import {
  listTrashEntries,
  purgeTrashEntry,
  restoreTrashEntry,
  type TrashEntry,
} from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { runOptimistic } from '@/services/optimistic';
import MSwipeRow, { type SwipeAction } from './MSwipeRow.vue';
import MSheet, { type SheetItem } from './MSheet.vue';
import { clearBackHandler, goBack, setBackHandler } from './back';
import { useRouter } from 'vue-router';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();
const rows = ref<TrashEntry[]>([]);
const loading = ref(true);
const target = ref<TrashEntry | null>(null);
const confirmHard = ref(false);

const swipeActions: SwipeAction[] = [
  { key: 'restore', label: '恢复' },
  { key: 'delete', label: '删除', danger: true },
];

const items: SheetItem[] = [
  { key: 'restore', label: '恢复' },
  { key: 'hard', label: '彻底删除（不可恢复）', danger: true },
];

const hardItems: SheetItem[] = [{ key: 'hard', label: '确认彻底删除', danger: true }];

async function load(quiet = false): Promise<void> {
  if (!quiet) loading.value = true;
  try {
    rows.value = await listTrashEntries();
  } catch {
    ui.toast('回收站读取失败');
  } finally {
    loading.value = false;
  }
}

function openSheet(entry: TrashEntry, confirm: boolean): void {
  confirmHard.value = confirm;
  target.value = entry;
}

function doRestore(entry: TrashEntry): void {
  runOptimistic({
    paths: [entry.path],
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
  runOptimistic({
    paths: [entry.path],
    run: () => (restore ? restoreTrashEntry(entry) : purgeTrashEntry(entry)),
    done: restore ? '已恢复' : '已彻底删除',
    fail: restore ? '恢复失败，条目已恢复' : '删除失败，条目已恢复',
  });
}

function onSwipe(entry: TrashEntry, key: string): void {
  if (key === 'restore') doRestore(entry);
  else openSheet(entry, true);
}

function onSystemBack(): void {
  target.value = null;
}

watch(target, (entry) => {
  setBackHandler(entry ? onSystemBack : null);
});

/** 乐观占位变化 / 后台结果落地后重取一次（安静地取，不退回「正在读取」） */
watch(
  () => sync.dataVersion,
  () => void load(true),
);

onMounted(() => void load());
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
      <button type="button" class="m-back" aria-label="返回" @click="goBack(router)">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
          <path
            d="M14.5 5.5 8 12l6.5 6.5"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
      <h1>回收站</h1>
      <span class="hint">{{ rows.length }} 项</span>
    </header>

    <div class="m-body">
      <div v-if="loading" class="m-empty">正在读取…</div>
      <div v-else-if="!rows.length" class="m-empty">
        <strong>回收站是空的</strong>
        删掉的笔记和文件夹会先放到这里。
      </div>
      <MSwipeRow
        v-for="entry in rows"
        v-else
        :key="entry.entry"
        :id="'trash:' + entry.entry"
        :actions="swipeActions"
        :full-swipe="false"
        @action="(key) => onSwipe(entry, key)"
      >
        <button type="button" class="m-row" @click="openSheet(entry, false)">
          <span class="m-row-title">{{ entry.title || '无标题' }}</span>
          <span class="m-row-meta">{{ metaOf(entry) }}</span>
        </button>
      </MSwipeRow>
    </div>

    <MSheet
      :open="!!target"
      :title="confirmHard ? '彻底删除后不可恢复' : target?.title || '这一项'"
      :items="confirmHard ? hardItems : items"
      @pick="pick"
      @close="target = null"
    />
  </div>
</template>

<style scoped>
.m-trash {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.hint {
  font-size: 13px;
  color: var(--text-2);
}
</style>
