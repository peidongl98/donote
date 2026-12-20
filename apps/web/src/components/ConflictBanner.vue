<script setup lang="ts">
/**
 * 内联冲突提示条（0.4.29）：发现另一端保存的版本时，在正文上方给一条不打断的提示。
 * 「查看」开对比弹窗；「忽略」直接 dismiss 快照。
 * 同时只取该笔记最新一条快照；加载时 + dataVersion 变化 + 轻度轮询。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import UiIcon from '@/components/UiIcon.vue';
import ConflictDialog from '@/components/ConflictDialog.vue';
import { listConflicts, resolveConflict, type ConflictResolveAction, type ConflictSnapshot } from '@/services/conflicts';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';

const props = defineProps<{
  noteId: string;
  currentTitle: string;
  currentContent: string;
}>();
const emit = defineEmits<{ resolved: [action: ConflictResolveAction, newId?: string] }>();

const sync = useSyncStore();
const ui = useUiStore();

const snapshot = ref<ConflictSnapshot | null>(null);
const dialogOpen = ref(false);
const busy = ref(false);
let timer: ReturnType<typeof setTimeout> | null = null;
let poll: ReturnType<typeof setInterval> | null = null;

async function refresh(): Promise<void> {
  if (!props.noteId) return;
  const list = await listConflicts(props.noteId);
  // 只展示与当前笔记匹配的快照（有的数据层实现可能忽略 noteId 参数返回全部）
  const mine = list.filter((item) => !item.note_id || item.note_id === props.noteId);
  const next = mine[0] ?? null;
  if (next?.id === snapshot.value?.id) return;
  snapshot.value = next;
}

function scheduleRefresh(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void refresh();
  }, 300);
}

async function dismiss(): Promise<void> {
  const snap = snapshot.value;
  if (!snap || busy.value) return;
  busy.value = true;
  try {
    const ok = await resolveConflict(snap.id, 'dismiss');
    if (!ok) {
      ui.toast('当前版本不支持处理冲突快照');
      return;
    }
    snapshot.value = null;
    sync.bumpData();
    ui.toast('已忽略这条提示', 2400);
    emit('resolved', 'dismiss');
  } catch (err) {
    ui.toast(err instanceof Error ? `操作失败：${err.message}` : '操作失败');
  } finally {
    busy.value = false;
  }
}

function onResolved(action: ConflictResolveAction, newId?: string): void {
  snapshot.value = null;
  emit('resolved', action, newId);
}

watch(() => props.noteId, () => void refresh());
watch(() => sync.dataVersion, scheduleRefresh);

onMounted(() => {
  void refresh();
  poll = setInterval(() => void refresh(), 15000);
});

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer);
  if (poll) clearInterval(poll);
});
</script>

<template>
  <div v-if="snapshot" class="conflict-bar" role="status" aria-live="polite">
    <span class="conflict-dot" aria-hidden="true" />
    <UiIcon name="info" :size="15" />
    <span class="conflict-msg">发现另一端的修改</span>
    <span class="conflict-sub">当前显示的是你的版本，另一版本已存为快照</span>
    <button type="button" class="conflict-act" :disabled="busy" @click="dialogOpen = true">查看</button>
    <button type="button" class="conflict-act is-quiet" :disabled="busy" @click="dismiss">忽略</button>

    <ConflictDialog
      :open="dialogOpen"
      :snapshot="snapshot"
      :current-title="currentTitle"
      :current-content="currentContent"
      @close="dialogOpen = false"
      @resolved="onResolved"
    />
  </div>
</template>

<style scoped>
.conflict-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--r-md);
  background: var(--status-warn-soft);
  border: 1px solid var(--surface-border);
  font-size: var(--fs-sm);
  color: var(--text);
}

.conflict-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--r-pill);
  background: var(--status-warn);
  flex: none;
}

.conflict-msg {
  font-weight: 600;
}

.conflict-sub {
  color: var(--text-2);
  font-size: var(--fs-xs);
  min-width: 0;
  flex: 1 1 auto;
}

.conflict-act {
  flex: none;
  height: 28px;
  padding: 0 12px;
  border-radius: var(--r-pill);
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--on-accent);
  background: var(--accent);
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.conflict-act:hover:not(:disabled) {
  background: var(--accent);
  filter: brightness(1.05);
}

.conflict-act.is-quiet {
  color: var(--text-2);
  background: var(--surface);
  border: 1px solid var(--surface-border);
}

.conflict-act.is-quiet:hover:not(:disabled) {
  color: var(--text);
  background: var(--surface);
  filter: none;
}

.conflict-act:disabled {
  opacity: 0.55;
}
</style>
