<script setup lang="ts">
/**
 * 单篇笔记的长按菜单（移动端）。
 *
 * 长按列表 / 搜索结果里的任意一条都会开这个底部抽屉：
 * 重命名、移动到文件夹、导出为文件、多选、删除。
 * 删除先进回收站（可恢复）；单篇导出走系统分享 / 保存，与批量导出是同一套服务。
 */
import { computed, ref, watch } from 'vue';
import type { NoteSummaryDTO } from '@donote/shared';
import { DavError, decodeId, foldersApi, notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import { runOptimistic } from '@/services/optimistic';
import MSheet, { type SheetItem } from './MSheet.vue';
import MInputSheet from './MInputSheet.vue';

const props = withDefaults(defineProps<{ note: NoteSummaryDTO | null; allowSelect?: boolean }>(), {
  allowSelect: true,
});

const emit = defineEmits<{ close: []; done: []; select: [id: string]; share: [note: NoteSummaryDTO] }>();

const ui = useUiStore();

type Mode = '' | 'menu' | 'rename' | 'move' | 'remove';
const mode = ref<Mode>('');
const busy = ref(false);
const moveItems = ref<SheetItem[]>([]);

watch(
  () => props.note,
  (note, old) => {
    if (!note) {
      mode.value = '';
      return;
    }
    if (note !== old) mode.value = 'menu';
  },
);

const menuItems = computed<SheetItem[]>(() => {
  const items: SheetItem[] = [
    { key: 'rename', label: '重命名' },
    { key: 'move', label: '移动到文件夹' },
    { key: 'share', label: '分享与导出' },
  ];
  if (props.allowSelect) items.push({ key: 'select', label: '多选' });
  items.push({ key: 'remove', label: '删除', danger: true });
  return items;
});

const removeItems: SheetItem[] = [{ key: 'confirm', label: '移入回收站', danger: true }];

const sheetOpen = computed(
  () => props.note !== null && ['menu', 'move', 'remove'].includes(mode.value),
);
const renameOpen = computed(() => props.note !== null && mode.value === 'rename');

const sheetTitle = computed(() => {
  if (mode.value === 'move') return '移动到';
  if (mode.value === 'remove') return '删除这篇笔记？';
  return props.note?.title || '这篇笔记';
});

const sheetItems = computed<SheetItem[]>(() => {
  if (mode.value === 'menu') return menuItems.value;
  if (mode.value === 'move') return moveItems.value;
  if (mode.value === 'remove') return removeItems;
  return [];
});

function onPick(key: string): void {
  if (mode.value === 'menu') {
    if (key === 'rename') {
      mode.value = 'rename';
    } else if (key === 'move') {
      void openMove();
    } else if (key === 'share') {
      // 分享面板由页面统一持有（返回键 / 侧滑要先关它），这里只把目标交出去
      const note = props.note;
      mode.value = '';
      emit('close');
      if (note) emit('share', note);
    } else if (key === 'select') {
      const id = props.note?.id;
      emit('close');
      if (id) emit('select', id);
    } else if (key === 'remove') {
      mode.value = 'remove';
    }
    return;
  }
  if (mode.value === 'move') {
    void doMove(key);
    return;
  }
  if (mode.value === 'remove') void doRemove();
}

function finish(message: string): void {
  ui.toast(message, 2400);
  emit('done');
  emit('close');
}

async function openMove(): Promise<void> {
  if (!props.note) return;
  try {
    const res = await foldersApi.list();
    const byId = new Map(res.items.map((f) => [f.id, f]));
    const rows: SheetItem[] = [{ key: '__root__', label: '根目录（未归类）' }];
    for (const f of res.items) {
      const parent = f.parent_id ? byId.get(f.parent_id) : undefined;
      rows.push({ key: f.id, label: parent ? `${parent.name} / ${f.name}` : f.name });
    }
    moveItems.value = rows;
    mode.value = 'move';
  } catch {
    ui.toast('文件夹读取失败');
  }
}

async function submitRename(name: string): Promise<void> {
  const note = props.note;
  if (!note || busy.value) return;
  busy.value = true;
  try {
    if (name !== note.title) await notesApi.update(note.id, { title: name });
    finish('已重命名');
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '重命名失败');
  } finally {
    busy.value = false;
  }
}

async function doMove(target: string): Promise<void> {
  const note = props.note;
  if (!note || busy.value) return;
  busy.value = true;
  try {
    await notesApi.update(note.id, { folder_id: target === '__root__' ? null : target });
    finish(target === '__root__' ? '已移到未归类' : '已移动');
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '移动失败');
  } finally {
    busy.value = false;
  }
}

function doRemove(): void {
  const note = props.note;
  if (!note) return;
  runOptimistic({
    paths: [decodeId(note.id)],
    run: () => notesApi.remove(note.id),
    fail: '删除失败，条目已恢复',
  });
  finish('已移入回收站');
}

</script>

<template>
  <MSheet
    :open="sheetOpen"
    :title="sheetTitle"
    :items="sheetItems"
    @pick="onPick"
    @close="emit('close')"
  />
  <MInputSheet
    :open="renameOpen"
    title="重命名"
    placeholder="笔记标题"
    :initial="note?.title || ''"
    confirm-label="保存"
    @submit="submitRename"
    @close="emit('close')"
  />
</template>
