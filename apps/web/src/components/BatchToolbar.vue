<script setup lang="ts">
/**
 * 批量操作工具栏。底部悬浮毛玻璃，只在多选态出现。
 *
 * 一个组件管完「选完之后的全部事」：确认框、进度、汇总、重试。
 * 各视图只负责把「选中的 id / 全集 / 标签 / 可移动到的位置」传进来，
 * 以及被通知 `done` 时重新拉一次列表。
 *
 * 层级：`.rail` 20 < 本工具栏 21 < AppDialog 22 < `.toast` 30。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { FolderDTO } from '@donote/shared';
import { decodeId, foldersApi, notesApi } from '@/storage/notes';
import { clearRemoval, markRemoval } from '@/storage/pending-removal';
import { batchExecute, summarize } from '@/services/batch';
import { writeNotesClipboard } from '@/services/note-clipboard';
import { exportNotesToZip, zipFileName, type BatchExportFormat } from '@/services/export-batch';
import { deliverZip } from '@/services/export-save';
import { useSelectionStore, type SelectionContext, type SelectionSource } from '@/stores/selection';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { flattenMoveTargets, type MoveTargetRow } from '@/utils/folder-tree';
import { moveBack, moveFolder, moveNote, toastWithUndo, type MoveOrigin, type MoveTarget } from '@/services/note-move';
import { restoreDeletedPaths } from '@/services/trash-undo';
import AppDialog from '@/components/AppDialog.vue';
import UiIcon from '@/components/UiIcon.vue';

const props = withDefaults(defineProps<{
  context: SelectionContext;
  /** 发起来源。切页时只有同源的批量栏才许清空选中态，避免侧栏/列表互相踩 */
  source?: SelectionSource;
  /** 当前选中的、且仍然存在于本列表的 id */
  ids: string[];
  /** 用来「全选」的全集 */
  allIds: string[];
  /** 把 id 变成人看得懂的名字，用在汇总里 */
  labelOf: (id: string) => string;
  /** 可移动到的位置（兼容旧传参；实际目标由组件按统一树自行加载并排除选中项） */
  targets?: unknown[];
}>(), {
  source: 'list',
});

const emit = defineEmits<{ done: [] }>();

const sel = useSelectionStore();
const ui = useUiStore();

const busy = ref(false);
const progress = ref<{ done: number; total: number; verb: string } | null>(null);
/** 上一次跑完还留着没做成的项 —— 它们仍在选中态里，可以直接再点一次 */
const retryable = ref(false);
/** 第一条失败的原因 + 是谁，写在工具栏上方那条提示里（toast 一行放不下） */
const hintReason = ref('');
const confirm = ref<'' | 'remove' | 'purge'>('');
const moveOpen = ref(false);
const exportOpen = ref(false);

const moveTargets = ref<MoveTargetRow[]>([]);
const allFolders = ref<FolderDTO[]>([]);
const allNotes = ref<import('@donote/shared').NoteSummaryDTO[]>([]);
const moveLoading = ref(false);

watch(moveOpen, async (open) => {
  if (!open) return;
  moveLoading.value = true;
  try {
    const [folderRes, noteRes] = await Promise.all([
      foldersApi.list(),
      notesApi.list({ limit: 100_000 }),
    ]);
    allFolders.value = folderRes.items;
    allNotes.value = noteRes.items;
    moveTargets.value = flattenMoveTargets(folderRes.items, noteRes.items, [...props.ids]);
  } catch {
    moveTargets.value = [];
  } finally {
    moveLoading.value = false;
  }
});

const deleteLabel = computed(() =>
  props.context === 'trash' ? '彻底删除' : props.context === 'folders' ? '解散' : '删除',
);

const confirmTitle = computed(() => {
  if (confirm.value === 'purge') return '彻底删除？';
  return props.context === 'folders' ? '解散这些文件夹？' : '删除这些笔记？';
});

const confirmText = computed(() => {
  const n = props.ids.length;
  if (confirm.value === 'purge') return `将从你的网盘里永久删除 ${n} 项，无法恢复。`;
  if (props.context === 'folders') {
    // 文件夹的「删除」其实是「解散」，不写清楚会被理解成连带删除
    return `将解散 ${n} 个文件夹：里面的笔记与子文件夹会移动到上一级，笔记不会被删除。`;
  }
  return `将把 ${n} 篇笔记移入回收站，之后可以恢复。`;
});

/* ------------------------------ 操作本体 ------------------------------ */

function removeOne(id: string): Promise<unknown> {
  return props.context === 'folders' ? foldersApi.remove(id) : notesApi.remove(id);
}

function moveOne(id: string, parentId: string | null): Promise<unknown> {
  return props.context === 'folders'
    ? foldersApi.move(id, parentId)
    : notesApi.update(id, { folder_id: parentId });
}

async function run(
  verb: string,
  operation: (id: string) => Promise<unknown>,
  optimistic = false,
): Promise<void> {
  if (busy.value || !props.ids.length) return;
  const items = [...props.ids];
  const sync = useSyncStore();
  // 乐观：先在界面上把要删 / 要恢复的条目拿掉，逐条请求在后台照旧排队
  if (optimistic) {
    for (const id of items) markRemoval(decodeId(id));
    sync.bumpData();
  }
  busy.value = true;
  retryable.value = false;
  hintReason.value = '';
  progress.value = { done: 0, total: items.length, verb };
  try {
    const result = await batchExecute(items, operation, {
      onProgress: (done, total) => {
        progress.value = { done, total, verb };
      },
    });
    const failedIds = new Set(result.failed.map((item) => item.id));
    const okIds = items.filter((id) => !failedIds.has(id) && !result.aborted.includes(id));
    if (props.context === 'notes' && verb === '删除' && okIds.length) {
      const paths = okIds.map(decodeId);
      toastWithUndo(summarize(result, verb), () => restoreDeletedPaths(paths), () => emit('done'));
    } else {
      ui.toast(summarize(result, verb), 4200);
    }
    const first = result.failed[0];
    if (first) hintReason.value = `${props.labelOf(first.id)}：${first.message}`;
    else if (result.aborted.length) hintReason.value = '网盘暂时不接受请求，过一会儿再试';
    // 做成的从选中里摘掉；失败的和没轮到的留着，用户能一眼看见还剩哪些，再点一次就是重试
    sel.selectAll([...result.failed.map((item) => item.id), ...result.aborted]);
    retryable.value = sel.count > 0;
    if (!sel.count) sel.exitSelecting();
    emit('done');
  } finally {
    busy.value = false;
    progress.value = null;
    if (optimistic) {
      for (const id of items) clearRemoval(decodeId(id));
      sync.bumpData();
    }
  }
}

function askRemove(): void {
  confirm.value = props.context === 'trash' ? 'purge' : 'remove';
}

function restoreAll(): void {
  void run('恢复', (id) => notesApi.restore(id), props.context === 'trash');
}

function submitConfirm(): void {
  const kind = confirm.value;
  confirm.value = '';
  if (kind === 'purge') void run('彻底删除', (id) => notesApi.remove(id, true), props.context === 'trash');
  else
    void run(
      props.context === 'folders' ? '解散' : '删除',
      removeOne,
      // 删除笔记是移进回收站，可以乐观；「解散文件夹」的内容要上移，不拿占位挡
      props.context === 'notes',
    );
}

/** 批量移动：支持文件夹与笔记目标；成功后 5s toast 可撤销回原位 */
async function submitMove(target: MoveTarget): Promise<void> {
  moveOpen.value = false;
  if (busy.value || !props.ids.length) return;
  busy.value = true;
  progress.value = { done: 0, total: props.ids.length, verb: '移动' };
  let ok = 0;
  let failed = 0;
  const moved: Array<{ kind: 'note' | 'folder'; id: string; origin: MoveOrigin }> = [];
  // 移入普通笔记时第一篇会让目标静默升级（id 变），后续条目要跟着新目标 id 走
  let currentTarget: MoveTarget = { ...target };
  try {
    for (const id of [...props.ids]) {
      try {
        if (props.context === 'folders') {
          const folder = allFolders.value.find((f) => f.id === id);
          const origin: MoveOrigin = folder?.parent_note_id
            ? { kind: 'note', id: folder.parent_note_id }
            : { kind: 'folder', id: folder?.parent_id ?? null };
          const res = await moveFolder(id, currentTarget);
          if (res.targetUpgraded && currentTarget.kind === 'note' && res.targetId) {
            currentTarget = { ...currentTarget, id: res.targetId };
          }
          moved.push({ kind: 'folder', id: res.id, origin });
        } else {
          const note = allNotes.value.find((n) => n.id === id);
          const origin: MoveOrigin = note?.parent_note_id
            ? { kind: 'note', id: note.parent_note_id }
            : { kind: 'folder', id: note?.folder_id ?? null };
          const res = await moveNote(id, currentTarget);
          if (res.targetUpgraded && currentTarget.kind === 'note' && res.targetId) {
            currentTarget = { ...currentTarget, id: res.targetId };
          }
          moved.push({ kind: 'note', id: res.id, origin });
        }
        ok += 1;
      } catch {
        failed += 1;
      }
      progress.value = { done: ok + failed, total: props.ids.length, verb: '移动' };
    }
    if (ok) {
      const failTail = failed ? `，${failed} 项失败` : '';
      toastWithUndo(
        `已移动 ${ok} 项${failTail}`,
        async () => {
          for (const record of moved) {
            const back = await moveBack(record.kind, record.id, record.origin);
            record.id = back.id;
          }
        },
        () => emit('done'),
      );
    } else {
      ui.toast('移动失败', 3600);
    }
    sel.exitSelecting();
    emit('done');
  } finally {
    busy.value = false;
    progress.value = null;
  }
}

/**
 * 批量导出：把选中的笔记按格式逐篇生成、打成一个 ZIP，再交给系统。
 * 只在笔记类列表出现（文件夹 / 回收站传的是目录 id，导出会读不到正文）。
 */
async function submitExport(format: BatchExportFormat): Promise<void> {
  exportOpen.value = false;
  if (busy.value || !props.ids.length) return;
  busy.value = true;
  progress.value = { done: 0, total: props.ids.length, verb: '导出' };
  try {
    const result = await exportNotesToZip(props.ids, format, props.labelOf, (done, total) => {
      progress.value = { done, total, verb: '导出' };
    });
    const name = zipFileName();
    const delivered = await deliverZip(name, result.blob);
    const where = delivered === 'shared' ? '已交给系统分享' : delivered === 'canceled' ? '已取消' : '已保存到本地';
    const tail = result.missed ? `，${result.missed} 张图片没读出来` : '';
    const fail = result.failed.length ? `，${result.failed.length} 篇失败（${result.failed.slice(0, 2).join('、')}）` : '';
    ui.toast(`${where}：${result.count} 篇${tail}${fail}`, 4200);
  } catch (err) {
    ui.toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败', 3600);
  } finally {
    busy.value = false;
    progress.value = null;
  }
}

/* ------------------------------ 键盘 ------------------------------ */

/** Shift+↑/↓ 连续扩选时的移动端（选区锚点仍是 sel.anchor） */
let rangeCursor: string | null = null;

/** 有没有比批量栏更高一层的弹层 / 菜单开着（它们的 Esc 由自己处理） */
function overlayOpen(): boolean {
  return Boolean(document.querySelector('.mask, .sheet-mask, [role="menu"], .dialog-mask'));
}

function onKey(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  if (event.key === 'Escape') {
    // 对话框 / 动作菜单自己处理 Esc，别把它和「退出多选」叠在一起
    if (overlayOpen()) return;
    sel.exitSelecting();
    return;
  }
  const el = document.activeElement as HTMLElement | null;
  const typing =
    !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  if (typing || busy.value) return;

  const mod = event.ctrlKey || event.metaKey;
  if (mod && !event.altKey && event.key.toLowerCase() === 'a') {
    event.preventDefault();
    sel.selectAll(props.allIds);
    rangeCursor = null;
    return;
  }
  if (mod && !event.altKey && (event.key.toLowerCase() === 'c' || event.key.toLowerCase() === 'x')) {
    if (props.context !== 'notes' || !props.ids.length) return;
    event.preventDefault();
    const cut = event.key.toLowerCase() === 'x';
    void writeNotesClipboard(cut ? 'cut' : 'copy', [...props.ids])
      .then((payload) => ui.toast(cut ? `已剪切 ${payload.items.length} 篇笔记` : `已复制 ${payload.items.length} 篇笔记`))
      .catch(() => ui.toast(cut ? '剪切失败' : '复制失败'));
    return;
  }
  if (event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    // 多选态 Shift+↑/↓：以原来的锚点为起点逐条扩选 / 收选
    const all = props.allIds;
    if (!all.length) return;
    event.preventDefault();
    let anchorId = sel.anchor && all.includes(sel.anchor) ? sel.anchor : null;
    if (!anchorId) anchorId = all.find((id) => sel.has(id)) ?? null;
    if (!anchorId) {
      anchorId = event.key === 'ArrowDown' ? all[0] : all[all.length - 1];
      sel.anchor = anchorId;
    }
    if (sel.anchor !== anchorId) sel.anchor = anchorId;
    let cursor = rangeCursor && all.includes(rangeCursor) && sel.has(rangeCursor) ? rangeCursor : null;
    if (!cursor) {
      const picked = all.map((id, index) => (sel.has(id) ? index : -1)).filter((index) => index >= 0);
      const anchorIndex = all.indexOf(anchorId);
      if (event.key === 'ArrowDown') {
        cursor = all[picked.length ? Math.max(...picked, anchorIndex) : anchorIndex];
      } else {
        cursor = all[picked.length ? Math.min(...picked, anchorIndex) : anchorIndex];
      }
    }
    const at = all.indexOf(cursor);
    const next = Math.max(0, Math.min(all.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)));
    rangeCursor = all[next];
    sel.selectRange(all, rangeCursor);
    return;
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    askRemove();
  }
}

onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  // 只有同源的批量栏消失才收回多选态；另一个源接管时别把它的选中清掉
  if (sel.source === props.source) sel.exitSelecting();
});
</script>

<template>
  <Teleport to="body">
    <div class="bar glass" role="toolbar" aria-label="批量操作">
      <span class="count">
        {{ progress ? `正在${progress.verb} ${progress.done}/${progress.total}` : `已选 ${sel.count} 项` }}
      </span>

      <div class="ops">
        <button
          v-if="context === 'notes'"
          type="button"
          class="op"
          :disabled="busy"
          @click="exportOpen = true"
        >
          导出
        </button>
        <button v-if="context !== 'trash'" type="button" class="op" :disabled="busy" @click="moveOpen = true">
          移动到…
        </button>
        <button v-else type="button" class="op" :disabled="busy" @click="restoreAll">
          恢复
        </button>
        <button
          type="button"
          class="op"
          :class="{ 'is-danger': context === 'trash' }"
          :disabled="busy"
          @click="askRemove"
        >
          {{ deleteLabel }}
        </button>
      </div>

      <button type="button" class="ghost" :disabled="busy" @click="sel.selectAll(allIds)">全选</button>
      <button type="button" class="ghost" :disabled="busy" @click="sel.exitSelecting()">取消</button>
    </div>

    <p v-if="retryable && !progress" class="retry-hint glass">
      未完成的 {{ sel.count }} 项仍在选中，可直接再点一次重试{{ hintReason ? `（${hintReason}）` : '' }}
    </p>

    <AppDialog
      :open="!!confirm"
      :title="confirmTitle"
      :confirm-label="deleteLabel"
      danger
      :busy="busy"
      @close="confirm = ''"
      @confirm="submitConfirm"
    >
      <p class="tip">{{ confirmText }}</p>
    </AppDialog>

    <AppDialog
      :open="exportOpen"
      title="导出为"
      confirm-label="关闭"
      :busy="busy"
      @close="exportOpen = false"
      @confirm="exportOpen = false"
    >
      <p class="tip">把选中的 {{ ids.length }} 篇笔记打成 ZIP，每篇一个文件。</p>
      <div class="export-grid">
        <button type="button" class="export-opt" :disabled="busy" @click="submitExport('html')">
          网页（.html）
        </button>
        <button type="button" class="export-opt" :disabled="busy" @click="submitExport('docx')">
          Word（.docx）
        </button>
      </div>
      <p class="tip">手机上会拉起系统分享面板，可选微信 / QQ / 钉钉；分享后临时文件自动删除。</p>
    </AppDialog>

    <AppDialog
      :open="moveOpen"
      title="移动到"
      confirm-label="关闭"
      :busy="busy"
      @close="moveOpen = false"
      @confirm="moveOpen = false"
    >
      <p class="tip">把选中的 {{ ids.length }} 项放到：</p>
      <div class="folder-list pick-gap">
        <button type="button" class="folder-pick" data-kind="root" :disabled="busy" @click="submitMove({ kind: 'root', id: null, label: '根目录' })">
          <span class="target-row"><UiIcon name="home" :size="16" /><span>根目录 / 未归类</span></span>
        </button>
        <button
          v-for="row in moveTargets"
          :key="`${row.kind}:${row.id}`"
          type="button"
          class="folder-pick"
          :data-kind="row.kind"
          :data-id="row.id"
          :disabled="busy"
          @click="submitMove({ kind: row.kind, id: row.id, label: row.label })"
        >
          <span class="target-row" :style="{ paddingLeft: `${row.depth * 16}px` }">
            <UiIcon :name="row.kind === 'folder' ? 'folder' : 'note'" :size="16" />
            <span class="target-label">{{ row.label }}</span>
            <span class="target-kind">{{ row.kind === 'folder' ? '文件夹' : '笔记' }}</span>
          </span>
        </button>
        <p v-if="moveLoading" class="move-hint">加载中…</p>
      </div>
    </AppDialog>
  </Teleport>
</template>

<style scoped>
.bar {
  position: fixed;
  animation: batch-bar-in var(--dur) var(--ease-spring) both;
  /* 与 FAB 同一档：底部留白按内容节奏走，不再给底部导航栏让位 */
  --bar-bottom: var(--sp-4);
  bottom: var(--bar-bottom);
  /* 21 = 在侧栏（.rail 20）之上、AppDialog（22）之下 */
  z-index: 21;
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 10px var(--sp-2);
  border-radius: var(--r-pill);
  background: var(--glass-bg);
  box-shadow: var(--shadow-2);
}

/*
 * 两个 fixed 浮条都居中于**内容区**，不是视口。
 *
 * --content-offset 就是桌面端侧栏让出的宽度（收起 / 移动端为 0）。
 * 按视口居中的话，窄桌面窗口（< ~1180px）浮条会左移到侧栏上；
 * 而它们的 z-index 是 21、比侧栏的 20 高 —— 会直接把侧栏盖住。
 */
.bar,
.retry-hint {
  left: calc(var(--content-offset) + (100% - var(--content-offset)) / 2);
  transform: translateX(-50%);
  width: min(calc(100% - var(--content-offset) - 2 * var(--sp-3)), 660px);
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
.ghost {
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
.ghost:hover:not(:disabled) {
  background: var(--accent-soft);
}

.ghost {
  color: var(--text-2);
}

.op:disabled,
.ghost:disabled {
  opacity: 0.5;
}

.retry-hint {
  position: fixed;
  /* 压在工具栏上方，别互相盖住。偏移量从 .bar 继承，两个一起动 */
  bottom: calc(var(--bar-bottom) + 56px);
  z-index: 21;
  padding: 8px var(--sp-2);
  border-radius: var(--r-md);
  background: var(--glass-bg);
  font-size: 12px;
  color: var(--text-2);
  text-align: center;
}

.tip {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-2);
}

.pick-gap {
  margin-top: var(--sp-1);
}

.export-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-1);
  margin-top: var(--sp-2);
}

.export-opt {
  height: 44px;
  border-radius: var(--r-md);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  font-size: 14px;
  font-weight: 500;
}

.export-opt:hover:not(:disabled) {
  background: var(--accent-soft);
}

.export-opt:disabled {
  opacity: 0.5;
}
</style>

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
.move-hint {
  margin: 4px 0;
  font-size: 12px;
  color: var(--text-2);
}
</style>

<style scoped>
@keyframes batch-bar-in {
  from {
    opacity: 0;
    transform: translate(-50%, 14px);
  }
  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}
</style>
