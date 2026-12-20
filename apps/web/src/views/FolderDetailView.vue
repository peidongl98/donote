<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { createLatest } from '@/utils/latest';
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

const currentPage = computed(
  () => folders.value.find((f) => f.id === folderId.value)?.page_id ?? null,
);
const subtitle = computed(() => `${notes.value.length} 篇${currentPage.value ? '子笔记' : '笔记'}`);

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

const loadLatest = createLatest();
async function load(): Promise<void> {
  const id = folderId.value; // 记下这批结果属于哪个文件夹
  const token = loadLatest.begin();
  loading.value = true;
  try {
    const [list, noteList] = await Promise.all([
      foldersApi.list(),
      notesApi.list({ folder_id: id }),
    ]);
    // 拉到一半用户又切走了 / 又触发了新一轮重载：这批结果作废
    if (id !== folderId.value || !loadLatest.isLatest(token)) return;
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
      <!-- 目录里有 index.md 时它是页面：页面本身打开笔记详情，这里只列它下面的子笔记 -->
      <RouterLink
        v-if="!loading && currentPage"
        class="page-entry"
        :to="`/notes/${currentPage}`"
      >
        <span class="page-entry-ico" aria-hidden="true">📄</span>
        <span class="page-entry-main">
          <span class="page-entry-title">{{ folderName }}</span>
          <span class="page-entry-sub">这是一个页面，点开阅读或编辑正文</span>
        </span>
        <span class="page-entry-go">打开页面</span>
      </RouterLink>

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
.page-entry {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-top: var(--sp-2);
  padding: var(--sp-2);
  border-radius: var(--r-lg);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  color: var(--text);
  text-decoration: none;
  transition:
    transform var(--dur) var(--ease-spring),
    background-color var(--dur-fast) var(--ease-smooth);
}

.page-entry:hover {
  transform: translateY(-1px);
  background: var(--accent-soft);
}

.page-entry-ico {
  font-size: 20px;
  line-height: 1;
}

.page-entry-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.page-entry-title {
  font-size: var(--fs-base);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.page-entry-sub {
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.page-entry-go {
  flex: none;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--accent);
}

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
