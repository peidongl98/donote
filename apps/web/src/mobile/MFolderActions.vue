<script setup lang="ts">
/**
 * 文件夹的长按菜单（移动端）。
 *
 * 长按文件夹行、或左滑点「重命名 / 删除」都会开这里：
 * 在此新建笔记、新建子文件夹、重命名、移动到文件夹、多选、删除文件夹。
 * 删除文件夹是整棵子树进回收站，所以必须再确认一次。
 */
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { FolderDTO } from '@donote/shared';
import { DavError, decodeId, foldersApi, notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import { runOptimistic } from '@/services/optimistic';
import MSheet, { type SheetItem } from './MSheet.vue';
import MInputSheet from './MInputSheet.vue';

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

const isPage = computed(() => !!props.folder?.page_id);

const menuItems = computed<SheetItem[]>(() => [
  { key: 'newNote', label: '在此新建笔记' },
  { key: 'newPage', label: '新建子页面' },
  { key: 'newSub', label: '新建子文件夹' },
  { key: 'rename', label: '重命名' },
  { key: 'move', label: '移动到文件夹' },
  { key: 'select', label: '多选' },
  { key: 'remove', label: isPage.value ? '删除页面（含子项）' : '删除文件夹', danger: true },
]);

const removeItems: SheetItem[] = [{ key: 'confirm', label: '连同内容移入回收站', danger: true }];

const sheetOpen = computed(
  () => props.folder !== null && ['menu', 'move', 'remove'].includes(mode.value),
);
const inputOpen = computed(
  () => props.folder !== null && (mode.value === 'rename' || mode.value === 'newSub'),
);

const sheetTitle = computed(() => {
  if (mode.value === 'move') return isPage.value ? '移动页面到' : '移动文件夹到';
  if (mode.value === 'remove') return `删除「${props.folder?.name || ''}」？`;
  return props.folder?.name || '文件夹';
});

const sheetItems = computed<SheetItem[]>(() => {
  if (mode.value === 'menu') return menuItems.value;
  if (mode.value === 'move') return moveItems.value;
  if (mode.value === 'remove') return removeItems;
  return [];
});

const inputTitle = computed(() => {
  if (mode.value === 'newSub') return '新建子文件夹';
  return isPage.value ? '重命名页面' : '重命名文件夹';
});
const inputInitial = computed(() => (mode.value === 'rename' ? props.folder?.name || '' : ''));

function onPick(key: string): void {
  if (mode.value === 'menu') {
    if (key === 'newNote') void createNote();
    else if (key === 'newPage') void createPage();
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
    await router.push(`/m/edit/${res.note.id}`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建失败，稍后再试');
  } finally {
    busy.value = false;
  }
}

/** 新建子页面（目录 + index.md）：落在该目录下，与桌面侧栏一致 */
async function createPage(): Promise<void> {
  const folder = props.folder;
  if (!folder || busy.value) return;
  busy.value = true;
  try {
    const res = await notesApi.createPage({ parent_dir: decodeId(folder.id) });
    emit('close');
    await router.push(`/m/edit/${res.note.id}`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建子页面失败，稍后再试');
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
      if (name !== folder.name) await foldersApi.rename(folder.id, name);
      finish('已重命名');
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
    const res = await foldersApi.list();
    // 不能搬进自己或自己的子孙目录：整棵子树会被连根摘掉
    const banned = new Set<string>([folder.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of res.items) {
        if (f.parent_id && banned.has(f.parent_id) && !banned.has(f.id)) {
          banned.add(f.id);
          grew = true;
        }
      }
    }
    const byId = new Map(res.items.map((f) => [f.id, f]));
    const rows: SheetItem[] = [{ key: '__root__', label: '根目录' }];
    for (const f of res.items) {
      if (banned.has(f.id)) continue;
      const parent = f.parent_id ? byId.get(f.parent_id) : undefined;
      rows.push({ key: f.id, label: parent ? `${parent.name} / ${f.name}` : f.name });
    }
    moveItems.value = rows;
    mode.value = 'move';
  } catch {
    ui.toast('文件夹读取失败');
  }
}

async function doMove(target: string): Promise<void> {
  const folder = props.folder;
  if (!folder || busy.value) return;
  busy.value = true;
  try {
    await foldersApi.move(folder.id, target === '__root__' ? null : target);
    finish(target === '__root__' ? '已移到根目录' : '已移动');
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '移动失败');
  } finally {
    busy.value = false;
  }
}

function doRemove(): void {
  const folder = props.folder;
  if (!folder) return;
  runOptimistic({
    paths: [decodeId(folder.id)],
    tree: true,
    run: () => foldersApi.trash(folder.id),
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
    :open="inputOpen"
    :title="inputTitle"
    placeholder="文件夹名称"
    :initial="inputInitial"
    :confirm-label="mode === 'newSub' ? '新建' : '保存'"
    @submit="submitInput"
    @close="emit('close')"
  />
</template>
