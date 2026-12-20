<script setup lang="ts">
/**
 * 文件夹的长按菜单（移动端）。
 *
 * 长按文件夹行、或左滑点「重命名 / 删除」都会开这里：
 * 在此新建笔记、新建子文件夹、重命名、移动到文件夹、多选、删除文件夹。
 * 删除文件夹是整棵子树进回收站，所以必须再确认一次。
 * （笔记的「新建子笔记」在 MNoteActions 里；文件夹行不再分「页面 / 普通」。）
 */
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { FolderDTO } from '@donote/shared';
import { DavError, decodeId, foldersApi, notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import MSheet, { type SheetItem } from './MSheet.vue';
import MInputSheet from './MInputSheet.vue';
import { deleteWithUndo, messageOf, restoreOrigins, toastUndo } from './undo';
import {
  loadMoveTargets,
  moveErrorToast,
  moveItemOfFolder,
  moveItemsWithUndo,
  type MoveItem,
} from './move';

type Mode = '' | 'menu' | 'rename' | 'newSub' | 'move' | 'remove';

const props = withDefaults(
  defineProps<{
    folder: FolderDTO | null;
    initialMode?: Exclude<Mode, ''>;
  }>(),
  { initialMode: 'menu' },
);

const emit = defineEmits<{ close: []; done: []; select: [id: string] }>();

const router = useRouter();
const ui = useUiStore();

const mode = ref<Mode>('');
const busy = ref(false);
const moveItems = ref<SheetItem[]>([]);
const pendingMove = ref<MoveItem[]>([]);

watch(
  [() => props.folder, () => props.initialMode],
  ([folder]) => {
    if (!folder) {
      mode.value = '';
      return;
    }
    mode.value = props.initialMode || 'menu';
  },
);

const menuItems: SheetItem[] = [
  { key: 'newNote', label: '在此新建笔记' },
  { key: 'newSub', label: '新建子文件夹' },
  { key: 'rename', label: '重命名' },
  { key: 'move', label: '移动到文件夹' },
  { key: 'select', label: '多选' },
  { key: 'remove', label: '删除文件夹', danger: true },
];

const removeItems: SheetItem[] = [{ key: 'confirm', label: '连同内容移入回收站', danger: true }];

const sheetOpen = computed(
  () => props.folder !== null && ['menu', 'move', 'remove'].includes(mode.value),
);
const inputOpen = computed(
  () => props.folder !== null && (mode.value === 'rename' || mode.value === 'newSub'),
);

const sheetTitle = computed(() => {
  if (mode.value === 'move') return '移动文件夹到';
  if (mode.value === 'remove') return `删除「${props.folder?.name || ''}」？`;
  return props.folder?.name || '文件夹';
});

const sheetItems = computed<SheetItem[]>(() => {
  if (mode.value === 'menu') return menuItems;
  if (mode.value === 'move') return moveItems.value;
  if (mode.value === 'remove') return removeItems;
  return [];
});

const inputTitle = computed(() =>
  mode.value === 'newSub' ? '新建子文件夹' : '重命名文件夹',
);
const inputInitial = computed(() => (mode.value === 'rename' ? props.folder?.name || '' : ''));

function onPick(key: string): void {
  if (mode.value === 'menu') {
    if (key === 'newNote') void createNote();
    else if (key === 'newSub') mode.value = 'newSub';
    else if (key === 'rename') mode.value = 'rename';
    else if (key === 'move') void openMove();
    else if (key === 'select') {
      const id = props.folder?.id;
      emit('close');
      if (id) emit('select', id);
    } else if (key === 'remove') mode.value = 'remove';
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

async function createNote(): Promise<void> {
  const folder = props.folder;
  if (!folder || busy.value) return;
  busy.value = true;
  try {
    const res = await notesApi.create({ folder_id: folder.id });
    emit('close');
    await router.push(`/m/edit/${res.note.id}?new=1`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建失败，稍后再试');
  } finally {
    busy.value = false;
  }
}

async function submitInput(name: string): Promise<void> {
  const folder = props.folder;
  if (!folder || busy.value) return;
  busy.value = true;
  try {
    if (mode.value === 'rename') {
      const oldName = folder.name;
      let newId = folder.id;
      if (name !== oldName) {
        const res = await foldersApi.rename(folder.id, name);
        newId = res.folder.id;
      }
      emit('done');
      emit('close');
      if (name !== oldName) {
        toastUndo('已重命名', async () => {
          await foldersApi.rename(newId, oldName);
        });
      } else {
        ui.toast('已重命名', 1800);
      }
    } else {
      await foldersApi.create({ name, parent_id: folder.id });
      finish('已新建子文件夹');
    }
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '操作失败');
  } finally {
    busy.value = false;
  }
}

async function openMove(): Promise<void> {
  const folder = props.folder;
  if (!folder) return;
  try {
    const moving = [moveItemOfFolder(folder)];
    pendingMove.value = moving;
    moveItems.value = await loadMoveTargets(moving);
    mode.value = 'move';
  } catch (err) {
    ui.toast(messageOf(err, '目标读取失败'));
  }
}

async function doMove(targetKey: string): Promise<void> {
  const folder = props.folder;
  if (!folder || busy.value) return;
  const moving = pendingMove.value.length ? pendingMove.value : [moveItemOfFolder(folder)];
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
  const folder = props.folder;
  if (!folder) return;
  const rel = decodeId(folder.id);
  emit('done');
  emit('close');
  deleteWithUndo({
    paths: [rel],
    tree: true,
    run: () => foldersApi.trash(folder.id),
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
    :open="inputOpen"
    :title="inputTitle"
    placeholder="文件夹名称"
    :initial="inputInitial"
    :confirm-label="mode === 'newSub' ? '新建' : '保存'"
    @submit="submitInput"
    @close="emit('close')"
  />
</template>
