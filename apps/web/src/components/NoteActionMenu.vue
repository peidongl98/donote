<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { NoteSummaryDTO } from '@donote/shared';
import { useRoute, useRouter } from 'vue-router';
import { DavError, decodeId, notesApi } from '@/storage/notes';
import { useEditingStore } from '@/stores/editing';
import { useUiStore } from '@/stores/ui';
import { runOptimistic } from '@/services/optimistic';
import { moveBack, moveNote, toastWithUndo, type MoveOrigin, type MoveTarget } from '@/services/note-move';
import { restoreDeletedPaths } from '@/services/trash-undo';
import AppDialog from '@/components/AppDialog.vue';
import MoveDialog from '@/components/MoveDialog.vue';

/**
 * 笔记动作菜单：右键卡片或点卡片右上角「更多」都会开它。
 * 回收站里那套（恢复 / 彻底删除）由 `TrashView` 自己出 —— 那边是树，节点层级不一样，
 * 共用一个组件反而要塞 mode 开关和两种目标。
 *
 * 菜单本身的 z-index 压得比 AppDialog 低，这样点开重命名 / 移动时，
 * 对话框盖在菜单上面，不需要先把菜单关掉。
 */
const props = defineProps<{
  note: NoteSummaryDTO | null;
  /** 键盘导航直接触发某个动作（F2=重命名 / Delete=删除确认），不显示动作菜单 */
  intent?: 'rename' | 'delete' | null;
  intentSeq?: number;
}>();

const emit = defineEmits<{ close: []; done: []; select: [note: NoteSummaryDTO] }>();

const ui = useUiStore();
const editing = useEditingStore();
const route = useRoute();
const router = useRouter();

const renameOpen = ref(false);
const renameName = ref('');
const moveOpen = ref(false);
const deleteOpen = ref(false);
const busy = ref(false);
/** 键盘直接唤起重命名/删除时，不显示底部动作菜单，只弹对应对话框 */
const sheetShown = ref(true);

/** 这篇正在编辑中（详情页开着它），重命名 / 移动 / 删除先禁掉 */
const locked = computed(() => Boolean(props.note) && editing.editingNoteId === props.note?.id);

/** 动作菜单开着时 Esc 关菜单（重命名 / 移动 / 删除对话框开着时交给它们自己处理） */
function onSheetKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  if (renameOpen.value || moveOpen.value || deleteOpen.value) return;
  e.preventDefault();
  emit('close');
}

function applyIntent(): void {
  const note = props.note;
  if (!note) {
    sheetShown.value = true;
    return;
  }
  if (props.intent === 'rename') {
    renameName.value = note.title;
    sheetShown.value = false;
    renameOpen.value = true;
  } else if (props.intent === 'delete') {
    sheetShown.value = false;
    deleteOpen.value = true;
  } else {
    sheetShown.value = true;
  }
}

watch(
  () => props.note,
  (next) => {
    if (next) {
      renameName.value = next.title;
      applyIntent();
      window.addEventListener('keydown', onSheetKey);
    } else {
      window.removeEventListener('keydown', onSheetKey);
      sheetShown.value = true;
    }
  },
);

watch(
  () => props.intentSeq,
  () => {
    if (props.note) applyIntent();
  },
);

watch([renameOpen, moveOpen, deleteOpen], ([r, m, d]) => {
  if (!r && !m && !d && !sheetShown.value) {
    sheetShown.value = true;
    emit('close');
  }
});

onBeforeUnmount(() => window.removeEventListener('keydown', onSheetKey));

/** 收尾：让父级刷新 + 关掉菜单（toast 由调用方决定是否带撤销） */
function closeMenu(): void {
  emit('done');
  emit('close');
}

async function submitRename(): Promise<void> {
  const note = props.note;
  const name = renameName.value.trim();
  if (!note) return;
  if (!name || name === note.title) {
    renameOpen.value = false;
    return;
  }
  busy.value = true;
  const oldTitle = note.title;
  try {
    const res = await notesApi.update(note.id, { title: name });
    renameOpen.value = false;
    emit('done');
    emit('close');
    toastWithUndo('已重命名', async () => {
      await notesApi.update(res.note.id, { title: oldTitle });
      emit('done');
    });
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '重命名失败');
  } finally {
    busy.value = false;
  }
}

function openMove(): void {
  moveOpen.value = true;
}

/** 新建子笔记：普通单文件笔记首次有子项时静默升级，id 变则同步当前路由 */
async function newChildNote(): Promise<void> {
  const note = props.note;
  if (!note || busy.value) return;
  busy.value = true;
  try {
    const res = await notesApi.createChild(note.id, {});
    const parentId = res.parent.id;
    if (
      res.parent.upgraded &&
      route.name === 'note' &&
      String(route.params.id ?? '') === note.id
    ) {
      await router.replace(`/notes/${parentId}`);
    }
    ui.toast('已创建子笔记');
    emit('done');
    emit('close');
    await router.push(`/notes/${res.note.id}?new=1`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建子笔记失败，请稍后重试');
  } finally {
    busy.value = false;
  }
}

/**
 * 「选择」：从这一条开始多选。
 *
 * 右键菜单是桌面端最顺手的入口 —— 想批量处理时，人在某一条上，右键就能进入选择，
 * 不用先去找顶栏那个按钮、再回头找这一条。
 */
function pick(): void {
  if (props.note) emit('select', props.note);
}

async function moveTo(target: MoveTarget): Promise<void> {
  const note = props.note;
  if (!note) return;
  busy.value = true;
  const origin: MoveOrigin = note.parent_note_id
    ? { kind: 'note', id: note.parent_note_id }
    : { kind: 'folder', id: note.folder_id ?? null };
  try {
    const res = await moveNote(note.id, target);
    moveOpen.value = false;
    closeMenu();
    const where =
      target.kind === 'note'
        ? `「${target.label ?? '笔记'}」`
        : target.kind === 'folder'
          ? `「${target.label ?? '文件夹'}」`
          : '未归类';
    toastWithUndo(`已移动到${where}`, async () => {
      await moveBack('note', res.id, origin);
      emit('done');
    });
  } catch (err) {
    ui.toast(err instanceof Error ? `移动失败：${err.message}` : '移动失败');
  } finally {
    busy.value = false;
  }
}

function softDelete(): void {
  const note = props.note;
  if (!note) return;
  deleteOpen.value = false;
  runOptimistic({
    paths: [decodeId(note.id)],
    run: () => notesApi.remove(note.id),
    done: '已移入回收站',
    fail: '删除失败，条目已恢复',
    undo: () => restoreDeletedPaths([decodeId(note.id)]),
  });
  emit('done');
  emit('close');
}
</script>

<template>
  <Teleport to="body">
    <Transition name="sheet">
      <div v-if="note && sheetShown" class="sheet-mask" @click.self="emit('close')">
        <div class="sheet glass">
          <p class="sheet-title">{{ note.title }}</p>

          <p v-if="locked" class="sheet-lock">这篇笔记正在编辑中，先离开编辑页再来操作</p>

          <button type="button" class="sheet-item" :disabled="busy" @click="pick">选择</button>
          <button
            type="button"
            class="sheet-item"
            :disabled="locked || busy"
            @click="newChildNote"
          >
            新建子笔记
          </button>
          <button
            type="button"
            class="sheet-item"
            :disabled="locked || busy"
            @click="renameOpen = true"
          >
            重命名
          </button>
          <button
            type="button"
            class="sheet-item"
            :disabled="locked || busy"
            @click="openMove"
          >
            移动到文件夹
          </button>
          <button
            type="button"
            class="sheet-item is-danger"
            :disabled="locked || busy"
            @click="deleteOpen = true"
          >
            删除
          </button>

          <button type="button" class="sheet-item is-cancel" @click="emit('close')">取消</button>
        </div>
      </div>
    </Transition>
  </Teleport>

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
      placeholder="笔记标题"
      maxlength="200"
      @keyup.enter="submitRename"
    />
    <p class="tip">标题就是文件名，改名会一并重命名网盘上的文件；同名附件目录也会跟着改。</p>
  </AppDialog>

  <MoveDialog
    :open="moveOpen"
    :exclude-ids="note ? [note.id] : []"
    :busy="busy"
    @close="moveOpen = false"
    @pick="moveTo"
  />

  <AppDialog
    :open="deleteOpen"
    title="删除这篇笔记？"
    confirm-label="移入回收站"
    danger
    :busy="busy"
    @close="deleteOpen = false"
    @confirm="softDelete"
  >
    <p class="tip">笔记将进入回收站，30 天内可恢复；附件会跟着一起走。</p>
  </AppDialog>
</template>

<style scoped>
/*
 * .sheet-mask / .sheet / .sheet-item 以及它们的入场动画都在 styles/app.css
 * （全局一份，四个底部弹层共用）—— 这里只留本组件独有的输入框与说明文字。
 * 层级：侧栏 20 < 本菜单 21 < AppDialog 22 < .toast 30，见 docs/ui-patterns.md。
 */
.dialog-input {
  width: 100%;
  height: 44px;
  padding: 0 var(--sp-2);
  border-radius: var(--r-md);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  font-size: 15px;
}

.tip {
  margin-top: var(--sp-1);
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-2);
}
</style>
