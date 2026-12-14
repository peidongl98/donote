<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { foldersApi, notesApi } from '@/storage/notes';
import { useSelectionStore } from '@/stores/selection';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { flattenFolders } from '@/utils/folder-tree';
import { useLongPress } from '@/utils/long-press';
import AppHeader from '@/components/AppHeader.vue';
import BatchToolbar from '@/components/BatchToolbar.vue';
import NoteCard from '@/components/NoteCard.vue';
import NoteActionMenu from '@/components/NoteActionMenu.vue';
import SelectToggle from '@/components/SelectToggle.vue';
import EmptyState from '@/components/EmptyState.vue';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();
const sel = useSelectionStore();

/**
 * 正在看的是哪个文件夹。必须是响应式的：`/folders/:id` 是同一条路由记录，
 * 由 A 切到 B 时**组件被复用、不会重建**，写死在 setup 里的话地址栏变了、
 * 画面还是上一个文件夹（列表页点行看着正常，是因为那是另一次挂载）。
 */
const folderId = ref(String(route.params.id));
const folderName = ref('文件夹');
const folders = ref<FolderDTO[]>([]);
const notes = ref<NoteSummaryDTO[]>([]);
const loading = ref(true);
/** 右键 / 「更多」打开的那篇笔记 */
const menuNote = ref<NoteSummaryDTO | null>(null);

const subtitle = computed(() => `${notes.value.length} 篇笔记`);

/* ------------------------------ 多选 ------------------------------ */

const selectedIds = computed(() => notes.value.map((n) => n.id).filter((id) => sel.has(id)));
const allIds = computed(() => notes.value.map((n) => n.id));
const batchTargets = computed(() => flattenFolders(folders.value));
const labelOf = (id: string): string => notes.value.find((n) => n.id === id)?.title ?? '这篇笔记';

const pressId = ref('');
const press = useLongPress(() => enterSelect(pressId.value));

function startPress(id: string, event: PointerEvent): void {
  pressId.value = id;
  press.start(event);
}

function enterSelect(id: string): void {
  if (!sel.selecting) sel.enterSelecting('notes');
  if (id) sel.toggle(id);
}

/** 顶栏「选择」：进入多选并选中第一条，见 HomeView 同名方法的说明 */
function startSelect(): void {
  if (sel.selecting) return;
  sel.enterSelecting('notes');
  const first = notes.value[0];
  if (first) sel.toggle(first.id);
}

function selectFromMenu(note: NoteSummaryDTO): void {
  menuNote.value = null;
  enterSelect(note.id);
}

function onBlank(): void {
  if (sel.selecting) sel.exitSelecting();
}

async function load(): Promise<void> {
  const id = folderId.value; // 记下这批结果属于哪个文件夹
  loading.value = true;
  try {
    const [list, noteList] = await Promise.all([
      foldersApi.list(),
      notesApi.list({ folder_id: id }),
    ]);
    // 拉到一半用户又切走了：这批结果作废，别把上一个文件夹的笔记画到新文件夹上
    if (id !== folderId.value) return;
    const folder = list.items.find((f) => f.id === id);
    if (!folder) {
      ui.toast('文件夹不存在');
      await router.replace('/folders');
      return;
    }
    folders.value = list.items;
    folderName.value = folder.name;
    notes.value = noteList.items;
  } catch {
    ui.toast('加载失败');
  } finally {
    if (id === folderId.value) loading.value = false;
  }
}

async function create(): Promise<void> {
  try {
    const res = await notesApi.create({ title: '', content: '', folder_id: folderId.value });
    await router.push(`/notes/${res.note.id}`);
  } catch {
    ui.toast('新建失败');
  }
}

onMounted(load);

/**
 * 换文件夹：A → B 时组件被复用（同一条路由记录），不监听就没人去重取。
 * 与 `NoteEditView` 的同名处理是一回事 —— 两个带 param 的详情页都得管这件事；
 * 别的页面（`/`、`/trash`、`/settings`…）每次导航都是新挂载，不需要。
 */
watch(
  () => (route.name === 'folder' ? String(route.params.id) : ''),
  (id) => {
    if (!id || id === folderId.value) return;
    folderId.value = id;
    notes.value = []; // 先清空，免得旧文件夹的笔记在加载期间留在画面上
    void load();
  },
);

/** 缓存层在后台校验出云端有更新，列表跟着刷一次 */
watch(() => sync.dataVersion, load);
</script>

<template>
  <div class="page page-full" @click.self="onBlank">
    <AppHeader
      :crumbs="[{ label: '文件夹', to: '/folders' }, { label: folderName }]"
      back
      back-to="/folders"
    >
      <template #actions>
        <SelectToggle
          v-if="!loading && notes.length"
          :selecting="sel.selecting"
          @start="startSelect"
          @exit="sel.exitSelecting()"
        />
        <button class="add" type="button" aria-label="在此文件夹新建笔记" @click="create">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="M12 6v12M6 12h12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </button>
      </template>
    </AppHeader>

    <div class="page-body">
      <EmptyState v-if="loading" loading title="加载中" />
      <EmptyState v-else-if="!notes.length" title="这个文件夹还是空的" hint="点右上角加号，直接在这里写笔记">
        <template #icon>
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
            <path
              d="M4 7.5A2.5 2.5 0 0 1 6.5 5h3l2 2.5h6A2.5 2.5 0 0 1 20 10v6.5A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5v-9Z"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linejoin="round"
            />
          </svg>
        </template>
      </EmptyState>
      <p v-if="!loading && notes.length" class="section-title">{{ subtitle }}</p>

      <div v-if="!loading && notes.length" class="stack">
        <NoteCard
          v-for="note in notes"
          :key="note.id"
          :note="note"
          :selectable="sel.selecting"
          :selected="sel.has(note.id)"
          @menu="menuNote = $event"
          @enter="enterSelect"
          @toggle="(id) => sel.toggle(id)"
          @range="sel.selectRange(allIds, $event)"
          @longpress="enterSelect($event.id)"
        />
      </div>
    </div>

    <BatchToolbar
      v-if="sel.selecting && sel.source === 'list'"
      context="notes"
      :ids="selectedIds"
      :all-ids="allIds"
      :label-of="labelOf"
      :targets="batchTargets"
      @done="load"
    />

    <NoteActionMenu
      :note="menuNote"
      @close="menuNote = null"
      @done="load"
      @select="selectFromMenu"
    />
  </div>
</template>

<style scoped>
.add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill);
  color: var(--accent);
  transition: background-color var(--dur-fast) var(--ease-smooth);
}

.add:hover {
  background: var(--accent-soft);
}
</style>
