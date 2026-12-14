<script setup lang="ts">
/**
 * 搜索（移动端独立一个 Tab）。
 *
 * 桌面把搜索塞在列表顶上；手机上那会吃掉首屏最宝贵的一段高度，且一进页面就抢焦点。
 * 这里做成独立页：进来直接弹键盘，输入即时出结果，点一条进阅读。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { notesApi } from '@/storage/notes';

const router = useRouter();
const keyword = ref('');
const rows = ref<NoteSummaryDTO[]>([]);
const loading = ref(false);
const input = ref<HTMLInputElement | null>(null);

let timer: ReturnType<typeof setTimeout> | null = null;

async function run(): Promise<void> {
  const q = keyword.value.trim();
  if (!q) {
    rows.value = [];
    return;
  }
  loading.value = true;
  try {
    const res = await notesApi.list({ q });
    rows.value = res.items;
  } catch {
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

watch(keyword, () => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(run, 260);
});

onMounted(() => {
  // 自动聚焦：手机上少一次点击，键盘直接到位
  setTimeout(() => input.value?.focus(), 120);
});

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer);
});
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

    <div class="m-body is-flush">
      <div v-if="!keyword.trim()" class="m-empty">
        <strong>搜点什么</strong>
        支持标题、正文、标签名。
      </div>
      <div v-else-if="loading" class="m-empty">搜索中…</div>
      <div v-else-if="!rows.length" class="m-empty">
        <strong>没有匹配</strong>
        换个关键词试试。
      </div>
      <button
        v-for="note in rows"
        v-else
        :key="note.id"
        type="button"
        class="m-row"
        @click="router.push(`/m/note/${note.id}`)"
      >
        <span class="m-row-title">{{ note.title || '无标题笔记' }}</span>
        <span v-if="note.excerpt" class="m-row-sub">{{ note.excerpt.replace(/^[\s>#*\-+`]+/gm, "").replace(/\s+/g, " ") }}</span>
      </button>
    </div>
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
