<script setup lang="ts">
/**
 * 「移到…」目标选择框（0.4.28）：根 / 纯文件夹 / 笔记 统一树。
 * 只负责列目标 + 报出选择；具体移动与撤销由调用方按 `MoveTarget` 执行。
 * 排除被移动项自己与整棵子树（flattenMoveTargets 计算）。
 */
import { computed, ref, watch } from 'vue';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { foldersApi, notesApi } from '@/storage/notes';
import { flattenMoveTargets, type MoveTargetRow } from '@/utils/folder-tree';
import type { MoveTarget } from '@/services/note-move';
import UiIcon from '@/components/UiIcon.vue';
import AppDialog from '@/components/AppDialog.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title?: string;
    /** 不能作为目标的条目（被移动的文件夹/笔记 id，会连同子树一起排除） */
    excludeIds?: string[];
    busy?: boolean;
  }>(),
  { title: '移动到', excludeIds: () => [], busy: false },
);

const emit = defineEmits<{ close: []; pick: [target: MoveTarget] }>();

const folders = ref<FolderDTO[]>([]);
const notes = ref<NoteSummaryDTO[]>([]);
const loading = ref(false);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [folderRes, noteRes] = await Promise.all([
      foldersApi.list(),
      notesApi.list({ limit: 100_000 }),
    ]);
    folders.value = folderRes.items;
    notes.value = noteRes.items;
  } catch {
    // 拉不到就只留根/未归类，不阻塞移动
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) void load();
  },
);

const rows = computed<MoveTargetRow[]>(() =>
  flattenMoveTargets(folders.value, notes.value, props.excludeIds),
);

function pick(row: MoveTargetRow): void {
  emit('pick', { kind: row.kind, id: row.id, label: row.label });
}

function pickRoot(): void {
  emit('pick', { kind: 'root', id: null, label: '根目录' });
}
</script>

<template>
  <AppDialog
    :open="open"
    :title="title"
    confirm-label="关闭"
    :busy="busy"
    @close="emit('close')"
    @confirm="emit('close')"
  >
    <div class="folder-list">
      <button type="button" class="folder-pick" data-kind="root" @click="pickRoot">
        <span class="target-row"><UiIcon name="home" :size="16" /><span>根目录 / 未归类</span></span>
      </button>
      <button
        v-for="row in rows"
        :key="`${row.kind}:${row.id}`"
        type="button"
        class="folder-pick"
        :data-kind="row.kind"
        :data-id="row.id"
        @click="pick(row)"
      >
        <span class="target-row" :style="{ paddingLeft: `${row.depth * 16}px` }">
          <UiIcon :name="row.kind === 'folder' ? 'folder' : 'note'" :size="16" />
          <span class="target-label">{{ row.label }}</span>
          <span class="target-kind">{{ row.kind === 'folder' ? '文件夹' : '笔记' }}</span>
        </span>
      </button>
      <p v-if="loading" class="hint">加载中…</p>
      <p v-else-if="!rows.length" class="hint">没有其它可移入的位置</p>
    </div>
  </AppDialog>
</template>

<style scoped>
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

.hint {
  margin: 4px 0;
  font-size: 12px;
  color: var(--text-2);
}
</style>
