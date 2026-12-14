<script setup lang="ts">
/**
 * 阅读态（移动端）。
 *
 * 手机上「打开一篇笔记」的默认动作是**看**，不是改。所以这里先给全屏正文：
 * 17px 正文、左右 18px、行高 1.8，顶部只留返回和「编辑」两个动作。
 * 想写再点编辑，进 MEdit —— 阅读与写作分属两个全屏页面。
 */
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import MarkdownView from '@/components/MarkdownView.vue';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();

const title = ref('');
const content = ref('');
const updated = ref<number | null>(null);
const loading = ref(true);

const id = computed(() => String(route.params.id ?? ''));

async function load(): Promise<void> {
  loading.value = true;
  try {
    const res = await notesApi.get(id.value);
    title.value = res.note.title;
    content.value = res.note.content;
    updated.value = res.note.updated_at ?? '';
  } catch {
    ui.toast('这篇笔记打不开');
  } finally {
    loading.value = false;
  }
}

function back(): void {
  // 从列表点进来时 history 有上一页；直接输 URL 进来则退回列表 Tab
  if (window.history.length > 1) router.back();
  else void router.replace('/m');
}

onMounted(load);
</script>

<template>
  <div class="m-reader">
    <header class="m-bar">
      <button type="button" class="m-back" aria-label="返回" @click="back">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
          <path d="M14.5 5.5 8 12l6.5 6.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <span class="crumb">{{ title || '笔记' }}</span>
      <button type="button" class="m-action" @click="router.push(`/m/edit/${id}`)">编辑</button>
    </header>

    <div class="m-body is-flush">
      <div v-if="loading" class="m-empty">正在打开…</div>
      <article v-else class="sheet">
        <h1 class="title">{{ title || '无标题笔记' }}</h1>
        <p v-if="updated" class="meta">{{ new Date(updated).toLocaleString('zh-CN') }}</p>
        <MarkdownView :source="content" empty="这篇还没有内容，点右上角「编辑」写点什么。" />
      </article>
    </div>
  </div>
</template>

<style scoped>
.m-reader {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.crumb {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 15px;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sheet {
  padding: 10px var(--m-pad) 48px;
}

.title {
  margin: 6px 0 4px;
  font-size: 27px;
  line-height: 1.3;
  font-weight: 700;
  letter-spacing: 0.2px;
}

.meta {
  margin-bottom: 18px;
  font-size: var(--m-fs-meta);
  color: var(--text-2);
}

/* 正文在移动端放大一档：桌面 16px 是给 27 寸看的，手机要 17.5px */
.sheet :deep(.md) {
  font-size: 17.5px;
  line-height: 1.82;
}

.sheet :deep(.md h1) {
  font-size: 24px;
}

.sheet :deep(.md h2) {
  font-size: 20px;
}

.sheet :deep(.md h3) {
  font-size: 18px;
}

.sheet :deep(.md img) {
  max-width: 100%;
  border-radius: 12px;
}

.sheet :deep(.md pre) {
  /* 手机上代码块要能横滑，不能把版心撑破 */
  overflow-x: auto;
  font-size: 14px;
}
</style>
