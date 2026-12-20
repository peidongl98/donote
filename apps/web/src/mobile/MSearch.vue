<script setup lang="ts">
/**
 * 搜索（移动端独立一个 Tab）。
 *
 * 桌面把搜索塞在列表顶上；手机上那会吃掉首屏最宝贵的一段高度，且一进页面就抢焦点。
 * 这里做成独立页：进来直接弹键盘，输入即时出结果，点一条进阅读。
 * 结果行和笔记列表同一套手势：长按菜单、左滑删除。
 */
import { onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { decodeId, notesApi } from '@/storage/notes';
import { createLatest } from '@/utils/latest';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { runOptimistic } from '@/services/optimistic';
import { clearBackHandler, setBackHandler } from './back';
import MNoteRow from './MNoteRow.vue';
import MNoteActions from './MNoteActions.vue';
import MSharePanel from './MSharePanel.vue';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();
const keyword = ref('');
const rows = ref<NoteSummaryDTO[]>([]);
const loading = ref(false);
const input = ref<HTMLInputElement | null>(null);
const menuNote = ref<NoteSummaryDTO | null>(null);
const shareNote = ref<NoteSummaryDTO | null>(null);

let timer: ReturnType<typeof setTimeout> | null = null;

const searchLatest = createLatest();
async function run(quiet = false): Promise<void> {
  const token = searchLatest.begin();
  const q = keyword.value.trim();
  if (!q) {
    rows.value = [];
    loading.value = false;
    return;
  }
  if (!quiet) loading.value = true;
  try {
    const res = await notesApi.list({ q });
    // 连续输入时旧关键词的慢结果直接丢弃，别盖回新关键词的结果
    if (!searchLatest.isLatest(token)) return;
    rows.value = res.items;
  } catch {
    if (searchLatest.isLatest(token)) rows.value = [];
  } finally {
    if (searchLatest.isLatest(token)) loading.value = false;
  }
}

watch(keyword, () => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(run, 260);
});

/* 返回键先把分享面板 / 长按菜单收掉，再交给壳退页面 */
function onSystemBack(): void {
  if (shareNote.value) {
    shareNote.value = null;
    return;
  }
  menuNote.value = null;
}

watch([menuNote, shareNote], ([note, share]) => {
  setBackHandler(note || share ? onSystemBack : null);
});

function openShare(note: NoteSummaryDTO | null): void {
  if (!note) return;
  shareNote.value = note;
}

function quickDelete(note: NoteSummaryDTO): void {
  runOptimistic({
    paths: [decodeId(note.id)],
    run: () => notesApi.remove(note.id),
    done: '已移入回收站',
    fail: '删除失败，条目已恢复',
  });
}

/** 乐观删除 / 后台结果落地都会让 dataVersion 变一次：重跑当前搜索对齐列表 */
watch(
  () => sync.dataVersion,
  () => {
    if (keyword.value.trim()) void run(true);
  },
);

onMounted(() => {
  // 自动聚焦：手机上少一次点击，键盘直接到位
  setTimeout(() => input.value?.focus(), 120);
});

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer);
});

onUnmounted(() => clearBackHandler(onSystemBack));
</script>

<template>
  <div class="m-search-page">
    <header class="m-bar">
      <h1 style="font-size: 20px">搜索</h1>
    </header>

    <div class="m-search">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true">
        <circle cx="11" cy="11" r="6.5" stroke="currentColor" stroke-width="1.7" />
        <path d="m16 16 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
      </svg>
      <input ref="input" v-model="keyword" type="search" placeholder="标题或正文关键词" enterkeyhint="search" />
      <button v-if="keyword" type="button" class="clear" @click="keyword = ''">×</button>
    </div>

    <div class="m-body">
      <div v-if="!keyword.trim()" class="m-empty">
        <strong>搜点什么</strong>
        支持标题、正文、标签名。
      </div>
      <div v-else-if="loading" class="m-empty">搜索中…</div>
      <div v-else-if="!rows.length" class="m-empty">
        <strong>没有匹配</strong>
        换个关键词试试。
      </div>
      <div v-else class="m-card">
        <MNoteRow
          v-for="note in rows"
          :key="note.id"
          :note="note"
          @open="router.push(`/m/note/${note.id}`)"
          @menu="menuNote = $event"
          @remove="quickDelete"
        />
      </div>
    </div>

    <MNoteActions
      :note="menuNote"
      :allow-select="false"
      @close="menuNote = null"
      @done="run"
      @share="openShare"
    />
    <MSharePanel
      :open="shareNote !== null"
      :note-id="shareNote?.id ?? ''"
      :title="shareNote?.title"
      @close="shareNote = null"
    />
  </div>
</template>

<style scoped>
.m-search-page {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.clear {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  font-size: 17px;
  color: var(--text-2);
  background: color-mix(in srgb, var(--text-2) 18%, transparent);
}
</style>
