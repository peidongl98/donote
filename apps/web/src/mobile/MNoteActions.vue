<script setup lang="ts">
/**
 * 单篇笔记的长按菜单（移动端）。
 *
 * 长按列表 / 搜索结果里的任意一条都会开这个底部抽屉：
 * 新建子笔记、重命名、移动到文件夹、分享与导出、多选、删除。
 * 删除先进回收站（可恢复）；单篇导出走系统分享 / 保存，与批量导出是同一套服务。
 * 任意笔记（单文件或旧页面形态）都能新建子笔记，数据层会在首次挂子项时静默升级。
 */
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { DavError, decodeId, notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import MSheet, { type SheetItem } from './MSheet.vue';
import MInputSheet from './MInputSheet.vue';
import { deleteWithUndo, messageOf, restoreOrigins, toastUndo } from './undo';
import {
  loadMoveTargets,
  moveErrorToast,
  moveItemOfNote,
  moveItemsWithUndo,
  type MoveItem,
} from './move';

const props = withDefaults(defineProps<{ note: NoteSummaryDTO | null; allowSelect?: boolean }>(), {
  allowSelect: true,
});

const emit = defineEmits<{ close: []; done: []; select: [id: string]; share: [note: NoteSummaryDTO] }>();

const router = useRouter();
const ui = useUiStore();

type Mode = '' | 'menu' | 'rename' | 'move' | 'remove';
const mode = ref<Mode>('');
const busy = ref(false);
const moveItems = ref<SheetItem[]>([]);
const pendingMove = ref<MoveItem[]>([]);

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
    { key: 'newChild', label: '新建子笔记' },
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
    if (key === 'newChild') {
      void createChild();
    } else if (key === 'rename') {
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

/** 新建子笔记：数据层按需把普通单文件笔记静默升级成页面形态，然后进新子笔记编辑页 */
async function createChild(): Promise<void> {
  const note = props.note;
  if (!note || busy.value) return;
  busy.value = true;
  try {
    const res = await notesApi.createChild(note.id);
    emit('close');
    emit('done');
    await router.push(`/m/edit/${res.note.id}?new=1`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建子笔记失败，稍后再试');
  } finally {
    busy.value = false;
  }
}

function finish(message: string): void {
  ui.toast(message, 2400);
  emit('done');
  emit('close');
}

async function openMove(): Promise<void> {
  const note = props.note;
  if (!note) return;
  try {
    const moving = [moveItemOfNote(note)];
    pendingMove.value = moving;
    moveItems.value = await loadMoveTargets(moving);
    mode.value = 'move';
  } catch (err) {
    ui.toast(messageOf(err, '目标读取失败'));
  }
}

async function submitRename(name: string): Promise<void> {
  const note = props.note;
  if (!note || busy.value) return;
  busy.value = true;
  try {
    const oldTitle = note.title;
    let currentId = note.id;
    if (name !== note.title) {
      const res = await notesApi.update(note.id, { title: name });
      currentId = res.note.id;
    }
    emit('done');
    emit('close');
    if (name !== oldTitle) {
      toastUndo('已重命名', async () => {
        await notesApi.update(currentId, { title: oldTitle });
      });
    } else {
      ui.toast('已重命名', 1800);
    }
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '重命名失败');
  } finally {
    busy.value = false;
  }
}

async function doMove(targetKey: string): Promise<void> {
  const note = props.note;
  if (!note || busy.value) return;
  const moving = pendingMove.value.length ? pendingMove.value : [moveItemOfNote(note)];
  busy.value = true;
  try {
    const res = await moveItemsWithUndo(moving, targetKey);
    mode.value = '';
    emit('done');
    emit('close');
    if (!res.count) ui.toast('已在该位置', 1800);
  } catch (err) {
    moveErrorToast(ui, err);
  } finally {
    busy.value = false;
  }
}

function doRemove(): void {
  const note = props.note;
  if (!note) return;
  const rel = decodeId(note.id);
  emit('done');
  emit('close');
  deleteWithUndo({
    paths: [rel],
    run: () => notesApi.remove(note.id),
    undo: () => restoreOrigins([rel]),
  });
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
