<script setup lang="ts">
/**
 * 命令面板（0.4.29）：Ctrl+K / Ctrl+P 打开；输入即搜，↑/↓ 选择，Enter 执行，Esc 关闭。
 * 分组：笔记 / 文件夹 / 命令（模糊匹配标题与关键词）。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { foldersApi, notesApi } from '@/storage/notes';
import { useThemeStore } from '@/stores/theme';
import { useUiStore } from '@/stores/ui';
import { useSyncStore } from '@/stores/sync';
import { retrySyncNow } from '@/services/sync-status';
import { exportVaultBackup, hasBackupApi, restoreVaultBackup, type RestoreMode } from '@/services/vault-backup';
import { deliverFile } from '@/services/export-save';
import { helpState } from '@/utils/overlay-state';
import UiIcon from '@/components/UiIcon.vue';
import AppDialog from '@/components/AppDialog.vue';
import ImportDialog from '@/components/ImportDialog.vue';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const router = useRouter();
const route = useRoute();
const ui = useUiStore();
const theme = useThemeStore();
const sync = useSyncStore();

type Group = '笔记' | '文件夹' | '命令';
interface PaletteItem {
  key: string;
  group: Group;
  label: string;
  sub?: string;
  icon: string;
  keywords?: string;
  run: () => void | Promise<void>;
}

const query = ref('');
const active = ref(0);
const loading = ref(false);
const notes = ref<NoteSummaryDTO[]>([]);
const folders = ref<FolderDTO[]>([]);
const inputRef = ref<HTMLInputElement | null>(null);
const panelRef = ref<HTMLElement | null>(null);
const fileRef = ref<HTMLInputElement | null>(null);
const importOpen = ref(false);
const restoreOpen = ref(false);
const restoreMode = ref<RestoreMode>('merge');
const pendingFile = ref<File | null>(null);
const busy = ref(false);

/** 模糊匹配打分：连续子串 > 子序列；不匹配返回 -1 */
function fuzzyScore(text: string, raw: string): number {
  const q = raw.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t === q) return 1000;
  const direct = t.indexOf(q);
  if (direct >= 0) return 500 - direct + (direct === 0 ? 80 : 0);
  let ti = 0;
  let score = 0;
  let streak = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    streak = found === ti ? streak + 1 : 0;
    score += streak * 2 + (found === 0 ? 3 : 0);
    ti = found + 1;
  }
  return 80 + score - t.length * 0.05;
}

async function loadData(): Promise<void> {
  loading.value = true;
  try {
    const [noteRes, folderRes] = await Promise.all([
      notesApi.list({ limit: 100_000 }),
      foldersApi.list(),
    ]);
    notes.value = noteRes.items ?? [];
    folders.value = folderRes.items ?? [];
  } catch {
    notes.value = [];
    folders.value = [];
  } finally {
    loading.value = false;
  }
}

async function createNote(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '' });
    await router.push(`/notes/${res.note.id}?new=1`);
  } catch {
    ui.toast('新建失败，请稍后重试');
  }
}

async function createFolder(): Promise<void> {
  try {
    const res = await foldersApi.create({ name: '新建文件夹' });
    ui.toast(`已创建文件夹「${res.folder.name}」`, 2400);
    await router.push(`/folders/${res.folder.id}`);
  } catch (err) {
    ui.toast(err instanceof Error ? `新建文件夹失败：${err.message}` : '新建文件夹失败');
  }
}

function openImport(): void {
  importOpen.value = true;
}

async function runExportBackup(): Promise<void> {
  if (!hasBackupApi()) {
    ui.toast('当前版本还没有提供备份能力', 3200);
    return;
  }
  if (busy.value) return;
  busy.value = true;
  ui.toast('正在打包整库备份…', 8000);
  try {
    const res = await exportVaultBackup();
    const saved = await deliverFile(res.filename, res.blob, 'application/zip');
    if (saved === 'canceled') {
      ui.toast('已取消导出', 2400);
      return;
    }
    ui.toast(`备份已导出：${res.notes} 篇笔记 · ${res.folders} 个文件夹 · ${res.assets} 个附件`, 4200);
  } catch (err) {
    ui.toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败', 3600);
  } finally {
    busy.value = false;
  }
}

function pickBackupFile(): void {
  fileRef.value?.click();
}

function onFilePicked(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  input.value = '';
  if (!file) return;
  if (!hasBackupApi()) {
    ui.toast('当前版本还没有提供备份能力', 3200);
    return;
  }
  pendingFile.value = file;
  restoreMode.value = 'merge';
  restoreOpen.value = true;
}

async function confirmRestore(): Promise<void> {
  const file = pendingFile.value;
  if (!file || busy.value) return;
  busy.value = true;
  try {
    const res = await restoreVaultBackup(file, restoreMode.value);
    restoreOpen.value = false;
    pendingFile.value = null;
    sync.bumpData();
    ui.toast(`恢复完成：新增 ${res.created} · 更新 ${res.updated} · 跳过 ${res.skipped}`, 4400);
  } catch (err) {
    ui.toast(err instanceof Error ? `恢复失败：${err.message}` : '恢复失败', 4000);
  } finally {
    busy.value = false;
  }
}

async function runRetrySync(): Promise<void> {
  const ok = await retrySyncNow();
  if (ok) {
    ui.toast('已触发同步重试', 2400);
    return;
  }
  try {
    await sync.syncNow();
    ui.toast('已触发同步', 2400);
  } catch {
    ui.toast('当前无法触发同步', 2800);
  }
}

async function focusSearch(): Promise<void> {
  if (route.name !== 'home') await router.push('/');
  await nextTick();
  window.setTimeout(() => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索笔记"]');
    input?.focus();
    input?.select();
  }, 60);
}

function scrollTop(): void {
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const areas = document.querySelectorAll<HTMLElement>('.page-body, .editor .body, .editor, .stack');
  areas.forEach((el) => el.scrollTo?.({ top: 0, behavior: 'smooth' }));
}

const COMMANDS: PaletteItem[] = [
  { key: 'cmd-new-note', group: '命令', label: '新建笔记', sub: 'Ctrl+N', icon: 'note', keywords: 'new note create xinjian biji', run: createNote },
  { key: 'cmd-new-folder', group: '命令', label: '新建文件夹', icon: 'folderPlus', keywords: 'new folder create wenjianjia', run: createFolder },
  { key: 'cmd-import', group: '命令', label: '导入笔记 / 文件夹…', icon: 'upload', keywords: 'import md daoru', run: openImport },
  { key: 'cmd-export-backup', group: '命令', label: '导出整库备份（ZIP）', icon: 'download', keywords: 'backup export zip beifen daochu', run: runExportBackup },
  { key: 'cmd-restore-backup', group: '命令', label: '恢复整库备份…', icon: 'restore', keywords: 'backup restore zip beifen huifu', run: pickBackupFile },
  { key: 'cmd-settings', group: '命令', label: '打开设置', icon: 'settings', keywords: 'settings preferences shezhi', run: () => void router.push('/settings') },
  { key: 'cmd-shortcuts', group: '命令', label: '打开快捷键总览', icon: 'keyboard', keywords: 'keyboard shortcuts kuaijie', run: () => { helpState.open = true; } },
  { key: 'cmd-trash', group: '命令', label: '打开回收站', icon: 'trash', keywords: 'trash recycle huishouzhan', run: () => void router.push('/trash') },
  { key: 'cmd-theme', group: '命令', label: '切换主题（亮 / 暗）', icon: 'sun', keywords: 'theme dark light zhuti', run: () => theme.toggle() },
  { key: 'cmd-retry-sync', group: '命令', label: '刷新同步（立即重试）', icon: 'refresh', keywords: 'sync retry refresh tongbu', run: runRetrySync },
  { key: 'cmd-search', group: '命令', label: '搜索笔记', icon: 'search', keywords: 'search find sousuo', run: focusSearch },
  { key: 'cmd-scroll-top', group: '命令', label: '滚动到顶部', icon: 'arrowUp', keywords: 'scroll top dingbu', run: scrollTop },
];

const noteItems = computed<PaletteItem[]>(() => {
  const q = query.value.trim();
  const scored = notes.value
    .map((note) => ({ note, score: fuzzyScore(note.title || '无标题笔记', q) }))
    .filter((row) => row.score >= 0)
    .sort((a, b) => (q ? b.score - a.score : (b.note.updated_at ?? 0) - (a.note.updated_at ?? 0)))
    .slice(0, q ? 8 : 6);
  return scored.map(({ note }) => ({
    key: `note:${note.id}`,
    group: '笔记' as const,
    label: note.title || '无标题笔记',
    sub: note.path_label || undefined,
    icon: 'note',
    run: () => {
      void router.push(`/notes/${note.id}`);
    },
  }));
});

const folderItems = computed<PaletteItem[]>(() => {
  const q = query.value.trim();
  const scored = folders.value
    .map((folder) => ({ folder, score: fuzzyScore(folder.name, q) }))
    .filter((row) => row.score >= 0)
    .sort((a, b) => (q ? b.score - a.score : a.folder.name.localeCompare(b.folder.name, 'zh')))
    .slice(0, q ? 5 : 4);
  return scored.map(({ folder }) => ({
    key: `folder:${folder.id}`,
    group: '文件夹' as const,
    label: folder.name,
    sub: `${folder.note_count ?? 0} 篇笔记`,
    icon: 'folder',
    run: () => {
      void router.push(`/folders/${folder.id}`);
    },
  }));
});

const commandItems = computed<PaletteItem[]>(() => {
  const q = query.value.trim();
  if (!q) return COMMANDS;
  return COMMANDS.map((cmd) => ({
    cmd,
    score: Math.max(fuzzyScore(cmd.label, q), fuzzyScore(cmd.keywords ?? '', q) - 120),
  }))
    .filter((row) => row.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map((row) => row.cmd);
});

const flat = computed<PaletteItem[]>(() => [
  ...noteItems.value,
  ...folderItems.value,
  ...commandItems.value,
]);

const sections = computed(() => {
  const all = flat.value.map((item, index) => ({ item, index }));
  return (['笔记', '文件夹', '命令'] as Group[]).map((title) => ({
    title,
    items: all.filter((row) => row.item.group === title),
  }));
});

watch(
  () => [query.value, flat.value.length] as const,
  () => {
    active.value = 0;
  },
);

watch(active, async () => {
  await nextTick();
  panelRef.value?.querySelector('.pal-item.is-active')?.scrollIntoView({ block: 'nearest' });
});

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    query.value = '';
    active.value = 0;
    void loadData();
    void nextTick(() => {
      inputRef.value?.focus();
    });
  },
);

async function execute(item: PaletteItem): Promise<void> {
  emit('close');
  await item.run();
}

function onInputKey(e: KeyboardEvent): void {
  if (e.isComposing) return;
  const total = flat.value.length;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (total) active.value = (active.value + 1) % total;
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (total) active.value = (active.value - 1 + total) % total;
    return;
  }
  if (e.key === 'Home' && total) {
    e.preventDefault();
    active.value = 0;
    return;
  }
  if (e.key === 'End' && total) {
    e.preventDefault();
    active.value = total - 1;
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    const item = flat.value[active.value];
    if (item) void execute(item);
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}

function onWindowKey(e: KeyboardEvent): void {
  if (!props.open) return;
  if (e.key === 'Escape' && e.target !== inputRef.value) {
    e.preventDefault();
    emit('close');
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) window.addEventListener('keydown', onWindowKey, true);
    else window.removeEventListener('keydown', onWindowKey, true);
  },
);
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKey, true));

function onImported(): void {
  void loadData();
  sync.bumpData();
}
</script>

<template>
  <Teleport to="body">
    <Transition name="palette">
      <div v-if="open" class="palette-mask" @mousedown.self="emit('close')">
        <section ref="panelRef" class="palette glass" role="dialog" aria-modal="true" aria-label="命令面板">
          <header class="pal-head">
            <UiIcon name="search" :size="18" />
            <input
              ref="inputRef"
              v-model="query"
              class="pal-input"
              type="text"
              placeholder="搜索笔记、文件夹，或输入命令…"
              aria-label="命令面板"
              autocomplete="off"
              spellcheck="false"
              @keydown="onInputKey"
            />
            <kbd class="pal-esc">Esc</kbd>
          </header>

          <div class="pal-body" role="listbox" aria-label="命令面板结果">
            <p v-if="loading" class="pal-empty">正在加载笔记与文件夹…</p>
            <p v-else-if="!flat.length" class="pal-empty">没有匹配的结果，换个关键词试试</p>
            <template v-for="section in sections" :key="section.title">
              <div v-if="section.items.length" class="pal-group" :data-group="section.title">
                <p class="pal-group-title">{{ section.title }}</p>
                <button
                  v-for="row in section.items"
                  :key="row.item.key"
                  type="button"
                  class="pal-item"
                  :class="{ 'is-active': row.index === active }"
                  role="option"
                  :aria-selected="row.index === active"
                  :data-key="row.item.key"
                  @mousemove="active = row.index"
                  @click="execute(row.item)"
                >
                  <span class="pal-ico"><UiIcon :name="row.item.icon" :size="17" /></span>
                  <span class="pal-text">
                    <span class="pal-label">{{ row.item.label }}</span>
                    <span v-if="row.item.sub" class="pal-sub">{{ row.item.sub }}</span>
                  </span>
                  <span v-if="row.item.group === '命令'" class="pal-kind">命令</span>
                  <UiIcon v-if="row.index === active" name="chevron" :size="14" class="pal-go" />
                </button>
              </div>
            </template>
          </div>

          <footer class="pal-foot">
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>Enter</kbd> 执行</span>
            <span><kbd>Esc</kbd> 关闭</span>
            <span class="pal-tip">Ctrl+K / Ctrl+P</span>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>

  <ImportDialog :open="importOpen" :folder-id="null" @close="importOpen = false" @done="onImported" />

  <AppDialog
    :open="restoreOpen"
    title="恢复整库备份"
    confirm-label="开始恢复"
    :busy="busy"
    @close="restoreOpen = false; pendingFile = null"
    @confirm="confirmRestore"
  >
    <p class="restore-file">将恢复：{{ pendingFile?.name || '备份.zip' }}</p>
    <label class="restore-opt">
      <input v-model="restoreMode" type="radio" value="merge" />
      <span><strong>合并</strong>：只补回备份里缺失的笔记；同名笔记跳过，保留现有内容</span>
    </label>
    <label class="restore-opt">
      <input v-model="restoreMode" type="radio" value="overwrite" />
      <span><strong>覆盖</strong>：同名笔记用备份里的版本替换，不删除现有额外笔记</span>
    </label>
  </AppDialog>

  <input
    ref="fileRef"
    class="pal-file"
    type="file"
    accept=".zip,application/zip"
    aria-hidden="true"
    tabindex="-1"
    @change="onFilePicked"
  />
</template>

<style scoped>
.palette-mask {
  position: fixed;
  inset: 0;
  z-index: 38;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12vh var(--sp-2) var(--sp-2);
  padding-left: calc(var(--sp-2) + var(--content-offset));
  background: var(--overlay-bg);
}

.palette {
  display: flex;
  flex-direction: column;
  width: min(640px, 100%);
  max-height: min(70vh, 600px);
  border-radius: var(--r-xl);
  background: var(--glass-bg);
  box-shadow: var(--shadow-3);
  overflow: hidden;
}

.pal-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--divider);
  color: var(--text-2);
}

.pal-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 32px;
  border: none;
  outline: none;
  background: transparent;
  font-size: var(--fs-base);
  color: var(--text);
}

.pal-esc,
.pal-foot kbd {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  border-radius: var(--r-xs);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-2);
  background: var(--surface-2);
  border: 1px solid var(--surface-border);
}

.pal-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: var(--sp-1);
}

.pal-empty {
  padding: var(--sp-4) var(--sp-2);
  text-align: center;
  font-size: var(--fs-sm);
  color: var(--text-2);
}

.pal-group + .pal-group {
  margin-top: 6px;
}

.pal-group-title {
  padding: 6px 10px 4px;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--text-2);
  letter-spacing: 0.02em;
}

.pal-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--r-md);
  text-align: left;
  color: var(--text);
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.pal-item.is-active {
  background: var(--selected-bg);
}

.pal-ico {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--r-sm);
  color: var(--accent);
  background: var(--accent-soft);
}

.pal-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.pal-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-sm);
  font-weight: 520;
}

.pal-sub {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.pal-kind {
  flex: none;
  padding: 1px 7px;
  border-radius: var(--r-pill);
  font-size: 11px;
  color: var(--text-2);
  background: var(--surface-2);
}

.pal-go {
  flex: none;
  color: var(--text-2);
}

.pal-foot {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: 8px 14px;
  border-top: 1px solid var(--divider);
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.pal-foot span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.pal-tip {
  margin-left: auto;
  font-family: var(--font-mono);
}

.pal-file {
  display: none;
}

.restore-file {
  margin-bottom: var(--sp-1);
  font-size: var(--fs-sm);
  color: var(--text-2);
  word-break: break-all;
}

.restore-opt {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 0;
  font-size: var(--fs-sm);
  line-height: 1.55;
  color: var(--text);
  cursor: pointer;
}

.restore-opt input {
  margin-top: 3px;
  accent-color: var(--accent);
}

.palette-enter-active,
.palette-leave-active {
  transition: opacity var(--dur) var(--ease-smooth);
}

.palette-enter-active .palette,
.palette-leave-active .palette {
  transition: transform var(--dur) var(--ease-smooth);
}

.palette-enter-from,
.palette-leave-to {
  opacity: 0;
}

.palette-enter-from .palette,
.palette-leave-to .palette {
  transform: translateY(-10px) scale(0.985);
}

@media (prefers-reduced-motion: reduce) {
  .palette-enter-active,
  .palette-leave-active,
  .palette-enter-active .palette,
  .palette-leave-active .palette {
    transition: none;
  }
}
</style>
