<script setup lang="ts">
/**
 * 文件夹（移动端）。
 *
 * 手机上不做可展开的树：一层层点进去，顶部给一条面包屑。树在窄屏里展开会横着溢出，
 * 而「进去 / 退回」本来就是手机最熟的两个手势。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { foldersApi, notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';

const router = useRouter();
const ui = useUiStore();

const folders = ref<FolderDTO[]>([]);
const loading = ref(true);
/** 空串 = 根目录（显示文件夹清单）；否则显示这个文件夹里的笔记 */
const openedId = ref('');
const openedName = ref('');
const notes = ref<NoteSummaryDTO[]>([]);
const notesLoading = ref(false);

const children = computed(() =>
  folders.value
    .filter((f) => (f.parent_id ?? '') === openedId.value)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh')),
);

function countOf(id: string): number {
  return folders.value.filter((f) => (f.parent_id ?? '') === id).length;
}

async function loadFolders(): Promise<void> {
  try {
    folders.value = (await foldersApi.list()).items;
  } catch {
    ui.toast('文件夹读取失败');
  } finally {
    loading.value = false;
  }
}

async function open(id: string, name: string): Promise<void> {
  openedId.value = id;
  openedName.value = name;
  notesLoading.value = true;
  try {
    const res = await notesApi.list({ folder_id: id });
    notes.value = res.items;
  } catch {
    notes.value = [];
  } finally {
    notesLoading.value = false;
  }
}

function back(): void {
  openedId.value = '';
  openedName.value = '';
  notes.value = [];
}

onMounted(loadFolders);
</script>

<template>
  <div class="m-folders">
    <header class="m-bar">
      <button v-if="openedId" type="button" class="m-back" aria-label="返回" @click="back">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
          <path d="M14.5 5.5 8 12l6.5 6.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <h1>{{ openedId ? openedName : '文件夹' }}</h1>
    </header>

    <div class="m-body is-flush">
      <div v-if="loading" class="m-empty">正在读取…</div>

      <!-- 根目录：文件夹清单 -->
      <template v-else-if="!openedId">
        <div v-if="!children.length" class="m-empty">
          <strong>还没有文件夹</strong>
          桌面端可以把笔记挂到目录下。
        </div>
        <button
          v-for="folder in children"
          :key="folder.id"
          type="button"
          class="m-row is-select"
          @click="open(folder.id, folder.name)"
        >
          <span class="glyph">📁</span>
          <span class="m-row-main">
            <span class="m-row-title">{{ folder.name }}</span>
            <span class="m-row-meta">
              {{ folder.note_count }} 篇<template v-if="countOf(folder.id)"> · {{ countOf(folder.id) }} 个子文件夹</template>
            </span>
          </span>
          <span class="chev">›</span>
        </button>
      </template>

      <!-- 进到某个文件夹：笔记 + 子文件夹 -->
      <template v-else>
        <div v-if="notesLoading" class="m-empty">正在读取…</div>
        <template v-else>
          <button
            v-for="sub in children"
            :key="sub.id"
            type="button"
            class="m-row is-select"
            @click="open(sub.id, sub.name)"
          >
            <span class="glyph">📁</span>
            <span class="m-row-main">
              <span class="m-row-title">{{ sub.name }}</span>
              <span class="m-row-meta">{{ sub.note_count }} 篇</span>
            </span>
            <span class="chev">›</span>
          </button>

          <div v-if="!notes.length && !children.length" class="m-empty">
            <strong>这里是空的</strong>
            新建的笔记会先落在「全部笔记」。
          </div>

          <button
            v-for="note in notes"
            :key="note.id"
            type="button"
            class="m-row"
            @click="router.push(`/m/note/${note.id}`)"
          >
            <span class="m-row-title">{{ note.title || '无标题笔记' }}</span>
            <span v-if="note.excerpt" class="m-row-sub">{{ note.excerpt }}</span>
          </button>
        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.m-folders {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.m-row-main {
  flex: 1 1 auto;
  min-width: 0;
}

.glyph {
  font-size: 20px;
  line-height: 1;
}

.chev {
  color: var(--text-2);
  font-size: 22px;
  opacity: 0.5;
}
</style>
