<script setup lang="ts">
/**
 * 笔记列表（移动端）。
 *
 * 一屏一列、两行截断、行高 72px 左右；长按进多选，选中后底部的 Tab 栏让位给操作条。
 * 与桌面 HomeView 的区别：没有侧栏、没有右键菜单、没有占满宽度的搜索框 ——
 * 搜索是独立一个 Tab，列表页只留一条可点的入口。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { foldersApi, hydrateExcerpts, notesApi } from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { exportNotesToZip, zipFileName, type BatchExportFormat } from '@/services/export-batch';
import { deliverZip } from '@/services/export-save';
import MSheet, { type SheetItem } from './MSheet.vue';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();

const notes = ref<NoteSummaryDTO[]>([]);
/** 总数（列表只取前 50 条，标题上的数字要用接口给的总数，不能用 items.length） */
const total = ref(0);
const loading = ref(true);
const folderNames = ref<Record<string, string>>({});

/* ------------------------------ 多选 ------------------------------ */

const selecting = ref(false);
const picked = ref<Set<string>>(new Set());

const pickedIds = computed(() => notes.value.map((n) => n.id).filter((id) => picked.value.has(id)));
const pickedCount = computed(() => pickedIds.value.length);

/**
 * 摘要里带着正文开头的 Markdown 记号（# 标题、> 引用、- 列表），
 * 直接显示会变成「# SU-OLEP 维护说明 > 本文件是台账」，手机上像乱码。
 * 这里只做展示层清理，不动数据。
 */
function clean(text: string): string {
  return text
    .replace(/^[\s>#*\-+`]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/*
 * 长按自己实现，不用 utils/long-press：
 * 那个工具会把「指针落在 <button> 里」的按下直接忽略（桌面端卡片内有勾选框，
 * 要防误触），而移动端整行就是一个 button，套上去永远进不了多选。
 */
let pressTimer: ReturnType<typeof setTimeout> | null = null;
let suppressClick = false;

function startPress(id: string): void {
  if (selecting.value) return;
  if (pressTimer) clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    pressTimer = null;
    suppressClick = true;
    enterSelect(id);
  }, 480);
}

function stopPress(): void {
  if (pressTimer) {
    clearTimeout(pressTimer);
    pressTimer = null;
  }
}

function enterSelect(id: string): void {
  selecting.value = true;
  if (id) picked.value = new Set([...picked.value, id]);
  if ('vibrate' in navigator) navigator.vibrate?.(8);
}

function toggle(id: string): void {
  const next = new Set(picked.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  picked.value = next;
  if (!next.size) selecting.value = false;
}

function exitSelect(): void {
  selecting.value = false;
  picked.value = new Set();
}

function onRow(id: string): void {
  // 长按刚触发过：这次 click 是系统补发的，吞掉，否则会立刻又取消选中
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (selecting.value) toggle(id);
  else void router.push(`/m/note/${id}`);
}

/* ------------------------------ 数据 ------------------------------ */

async function load(): Promise<void> {
  try {
    const res = await notesApi.list();
    notes.value = res.items;
    total.value = res.total;
  } catch {
    ui.toast('加载失败，检查网络后重试');
  } finally {
    loading.value = false;
  }
}

async function loadFolders(): Promise<void> {
  try {
    const res = await foldersApi.list();
    folderNames.value = Object.fromEntries(res.items.map((f) => [f.id, f.name]));
  } catch {
    /* 文件夹名只是辅助信息，拿不到就不显示 */
  }
}

let hydrating = false;
async function hydrate(): Promise<void> {
  if (hydrating) return;
  hydrating = true;
  try {
    if ((await hydrateExcerpts()) > 0) await load();
  } catch {
    /* 摘要补不上不影响列表 */
  } finally {
    hydrating = false;
  }
}

async function create(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/m/edit/${res.note.id}`);
  } catch {
    ui.toast('新建失败，稍后再试');
  }
}

onMounted(() => {
  void loadFolders();
  void load().then(hydrate);
});

watch(() => sync.dataVersion, () => void load());

/* ------------------------------ 批量操作 ------------------------------ */

const sheet = ref<'' | 'actions' | 'export' | 'move' | 'remove'>('');
const moveItems = ref<SheetItem[]>([]);
const busy = ref(false);

const actionItems: SheetItem[] = [
  { key: 'export', label: '导出为文件' },
  { key: 'move', label: '移动到文件夹' },
  { key: 'remove', label: '删除', danger: true },
];

const exportItems: SheetItem[] = [
  { key: 'html', label: '网页（.html）' },
  { key: 'docx', label: 'Word（.docx）' },
];

function onAction(key: string): void {
  if (key === 'export') {
    sheet.value = 'export';
    return;
  }
  if (key === 'move') {
    void openMove();
    return;
  }
  sheet.value = 'remove';
}

async function openMove(): Promise<void> {
  try {
    const res = await foldersApi.list();
    /*
     * 只给名字是不够的：四门课下面各有一个「作业」，抽屉里就是四个一样的字，
     * 点哪个全凭运气。带上父目录名（`CUI6102 / 作业`）就能分辨，也不至于长到折行。
     */
    const byId = new Map(res.items.map((f) => [f.id, f]));
    const rows: SheetItem[] = [{ key: '__root__', label: '根目录' }];
    for (const f of res.items) {
      const parent = f.parent_id ? byId.get(f.parent_id) : undefined;
      rows.push({ key: f.id, label: parent ? `${parent.name} / ${f.name}` : f.name });
    }
    moveItems.value = rows;
    sheet.value = 'move';
  } catch {
    ui.toast('文件夹读取失败');
  }
}

const labelOf = (id: string): string => notes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

async function doExport(format: BatchExportFormat): Promise<void> {
  sheet.value = '';
  if (busy.value) return;
  busy.value = true;
  try {
    const ids = pickedIds.value;
    const result = await exportNotesToZip(ids, format, labelOf);
    const where = await deliverZip(zipFileName(), result.blob);
    const text =
      where === 'shared'
        ? `已交给系统分享：${result.count} 篇`
        : where === 'canceled'
          ? '已取消'
          : `已保存：${result.count} 篇`;
    ui.toast(text, 3000);
    exitSelect();
  } catch (err) {
    ui.toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败，稍后再试', 3600);
  } finally {
    busy.value = false;
  }
}

async function doMove(target: string): Promise<void> {
  sheet.value = '';
  const ids = pickedIds.value;
  const folder_id = target === '__root__' ? null : target;
  try {
    for (const id of ids) await notesApi.update(id, { folder_id });
    ui.toast(`已移动 ${ids.length} 篇`, 2400);
    exitSelect();
    await load();
  } catch {
    ui.toast('移动失败，稍后再试');
  }
}

async function doRemove(): Promise<void> {
  sheet.value = '';
  const ids = pickedIds.value;
  try {
    for (const id of ids) await notesApi.remove(id);
    ui.toast(`已移入回收站：${ids.length} 篇`, 2400);
    exitSelect();
    await load();
  } catch {
    ui.toast('删除失败，稍后再试');
  }
}

function onPick(key: string): void {
  if (sheet.value === 'actions') onAction(key);
  else if (sheet.value === 'export') void doExport(key as BatchExportFormat);
  else if (sheet.value === 'move') void doMove(key);
  else if (sheet.value === 'remove') void doRemove();
}
</script>

<template>
  <div class="m-list">
    <header class="m-bar">
      <template v-if="selecting">
        <button type="button" class="m-action" @click="exitSelect">取消</button>
        <h1 style="text-align: center; font-size: 17px">已选 {{ pickedCount }} 项</h1>
        <span style="width: 44px" />
      </template>
      <template v-else>
        <h1>笔记</h1>
        <button type="button" class="m-action" @click="create">新建</button>
      </template>
    </header>

    <div class="m-body" :class="{ 'is-flush': selecting }">
      <button type="button" class="m-search" @click="router.push('/m/search')">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true">
          <circle cx="11" cy="11" r="6.5" stroke="currentColor" stroke-width="1.7" />
          <path d="m16 16 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
        <span>搜索标题或正文</span>
      </button>

      <p class="count">{{ total ? `${total} 篇` : '还没有笔记' }}</p>

      <div v-if="loading" class="m-empty">正在加载…</div>

      <div v-else-if="!notes.length" class="m-empty">
        <strong>从第一条笔记开始</strong>
        长按可以多选，右下角随时新建。
      </div>

      <button
        v-for="note in notes"
        v-else
        :key="note.id"
        type="button"
        class="m-row"
        :class="{ 'is-select': selecting }"
        @click="onRow(note.id)"
        @pointerdown="startPress(note.id)"
        @pointerup="stopPress"
        @pointercancel="stopPress"
        @pointerleave="stopPress"
      >
        <span v-if="selecting" class="m-check" :class="{ on: picked.has(note.id) }" />
        <span class="m-row-main">
          <span class="m-row-title">{{ note.title || '无标题笔记' }}</span>
          <span v-if="note.excerpt" class="m-row-sub">{{ clean(note.excerpt) }}</span>
          <span class="m-row-meta">
            {{ note.updated_at ? new Date(note.updated_at).toLocaleDateString('zh-CN') : '' }}
            <template v-if="note.path_label || folderNames[note.folder_id ?? '']">
              · {{ note.path_label || folderNames[note.folder_id ?? ''] }}
            </template>
          </span>
        </span>
      </button>
    </div>

    <button v-if="!selecting" type="button" class="m-fab" aria-label="新建笔记" @click="create">
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" aria-hidden="true">
        <path d="M12 5.5v13M5.5 12h13" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      </svg>
    </button>

    <!-- 多选操作条：选着东西时 Tab 栏藏起来，避免误触换页 -->
    <div v-if="selecting" class="m-batch">
      <button type="button" :disabled="busy" @click="sheet = 'actions'">
        {{ busy ? '处理中…' : '操作' }} · {{ pickedCount }}
      </button>
      <button type="button" @click="picked = new Set(notes.map((n) => n.id))">全选</button>
    </div>

    <MSheet
      :open="sheet !== ''"
      :title="
        sheet === 'export' ? '导出为' : sheet === 'move' ? '移动到' : sheet === 'remove' ? '删除这些笔记？' : '对这些笔记'
      "
      :items="sheet === 'export' ? exportItems : sheet === 'move' ? moveItems : actionItems"
      @pick="onPick"
      @close="sheet = ''"
    />
  </div>
</template>

<style scoped>
.m-list {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.count {
  padding: 2px var(--m-pad) 8px;
  font-size: var(--m-fs-meta);
  color: var(--text-2);
}

.m-row-main {
  min-width: 0;
  flex: 1 1 auto;
}

.m-batch {
  position: absolute;
  left: 0;
  right: 0;
  /* 贴在 Tab 栏上沿：Tab 栏保留，用户随时能换页，操作条不吞掉导航 */
  bottom: calc(var(--m-tabbar) + var(--safe-bottom, 0px));
  z-index: 8;
  display: flex;
  gap: 10px;
  padding: 10px var(--m-pad);
  background: color-mix(in srgb, var(--bg, var(--surface)) 94%, transparent);
  border-top: 1px solid color-mix(in srgb, var(--surface-border) 55%, transparent);
}

.m-batch button {
  flex: 1 1 0;
  height: 46px;
  border-radius: 14px;
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
  background: var(--surface);
  border: 1px solid color-mix(in srgb, var(--surface-border) 70%, transparent);
}

.m-batch button:first-child {
  color: var(--on-accent, #fff);
  background: var(--accent);
  border-color: transparent;
}
</style>
