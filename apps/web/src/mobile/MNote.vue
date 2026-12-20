<script setup lang="ts">
/**
 * 阅读态（移动端）。
 *
 * 手机上「打开一篇笔记」的默认动作是**看**，不是改。所以这里先给全屏正文：
 * 17px 正文、左右 18px、行高 1.8，顶部只留返回和「编辑」两个动作。
 * 想写再点编辑，进 MEdit —— 阅读与写作分属两个全屏页面。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { decodeId, notesApi } from '@/storage/notes';
import { lookupTitle } from '@/utils/note-title';
import { createLatest } from '@/utils/latest';
import { useUiStore } from '@/stores/ui';
import MarkdownView from '@/components/MarkdownView.vue';
import { runOptimistic } from '@/services/optimistic';
import { copyNote } from '@/services/share-note';
import { docFontSize } from '@/components/editor/doc-font';
import { clearBackHandler, goBack, setBackHandler } from './back';
import MIcon from './MIcon.vue';
import MOffline from './MOffline.vue';
import MSheet, { type SheetItem } from './MSheet.vue';
import MSharePanel from './MSharePanel.vue';
import { isOfflineError } from './offline';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();

const title = ref('');
const content = ref('');
const updated = ref<number | null>(null);
const loading = ref(true);
/** 打开失败的原因：offline = 本机没副本且连不上；other = 其他错误（已删除 / 服务端异常等） */
const loadError = ref<'' | 'offline' | 'other'>('');
const titleIndex = ref<Record<string, string>>({});

const id = computed(() => String(route.params.id ?? ''));

const indexLatest = createLatest();
async function loadIndex(): Promise<void> {
  const token = indexLatest.begin();
  try {
    const index = await notesApi.titleIndex();
    if (indexLatest.isLatest(token)) titleIndex.value = index;
  } catch {
    if (indexLatest.isLatest(token)) titleIndex.value = {};
  }
}

const loadLatest = createLatest();
/**
 * @param keepPlaceholder 重试时保留占位（按钮显示「正在重试…」），不要在请求途中闪回空白
 */
async function load(keepPlaceholder = false): Promise<void> {
  const token = loadLatest.begin();
  if (!keepPlaceholder) loadError.value = '';
  loading.value = true;
  try {
    const res = await notesApi.get(id.value);
    // 连点两个链接时只认最后打开的那一篇
    if (!loadLatest.isLatest(token)) return;
    title.value = res.note.title;
    content.value = res.note.content;
    updated.value = res.note.updated_at ?? '';
    loadError.value = '';
  } catch (err) {
    if (!loadLatest.isLatest(token)) return;
    title.value = '';
    content.value = '';
    updated.value = null;
    loadError.value = isOfflineError(err) ? 'offline' : 'other';
  } finally {
    if (loadLatest.isLatest(token)) loading.value = false;
  }
}

async function openWikilink(name: string): Promise<void> {
  const target = lookupTitle(titleIndex.value, name);
  if (target) {
    await router.push(`/m/note/${target}`);
    return;
  }
  try {
    const res = await notesApi.create({ title: name });
    titleIndex.value = { ...titleIndex.value, [res.note.title]: res.note.id };
    await router.push(`/m/note/${res.note.id}`);
  } catch {
    ui.toast('创建失败，请稍后重试');
  }
}

function back(): void {
  goBack(router);
}

/** 系统返回 / 边缘侧滑：有弹层先关弹层，没有才退出阅读页 */
function onSystemBack(): void {
  if (shareOpen.value) {
    shareOpen.value = false;
    return;
  }
  if (moreOpen.value) {
    moreOpen.value = false;
    return;
  }
  back();
}

/* ------------------------------ 底部操作条 ------------------------------ */

const shareOpen = ref(false);
const moreOpen = ref(false);
const moreItems: SheetItem[] = [
  { key: 'copy', label: '复制全文' },
  { key: 'delete', label: '删除这篇笔记', danger: true },
];

async function onMore(key: string): Promise<void> {
  moreOpen.value = false;
  if (key === 'copy') {
    const ok = await copyNote(content.value);
    ui.toast(ok ? '已复制全文' : '复制失败，请检查剪贴板权限', 2200);
    return;
  }
  if (key === 'delete') {
    runOptimistic({
      paths: [decodeId(id.value)],
      run: () => notesApi.remove(id.value),
      done: '已移入回收站',
      fail: '删除失败，条目已恢复',
    });
    await router.replace('/m');
  }
}

// 同一路由换参（点 `[[…]]` / 换了 id）组件会被复用，必须自己重新读
watch(id, () => {
  void load();
  void loadIndex();
});

watch([shareOpen, moreOpen], ([share, more]) => {
  setBackHandler(share || more ? onSystemBack : null);
});

onMounted(() => {
  void load();
  void loadIndex();
});

onUnmounted(() => clearBackHandler(onSystemBack));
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
    </header>

    <div class="m-body is-flush">
      <div v-if="loading && !loadError" class="m-empty">正在打开…</div>
      <MOffline
        v-else-if="loadError"
        :title="loadError === 'offline' ? '离线时打不开这篇笔记' : '这篇笔记打不开'"
        :description="
          loadError === 'offline'
            ? '这篇笔记还没有下载到本机，连上网络后点「重试」就能打开。'
            : '可能已被删除或移动，返回列表看看其它笔记。'
        "
        :retrying="loading"
        @retry="load(true)"
        @back="back"
      />
      <article v-else class="sheet" :style="{ '--doc-font-size': `${docFontSize}px` }">
        <h1 class="title">{{ title || '无标题笔记' }}</h1>
        <p v-if="updated" class="meta">{{ new Date(updated).toLocaleString('zh-CN') }}</p>
        <MarkdownView
          :source="content"
          :title-index="titleIndex"
          empty="这篇还没有内容，点右上角「编辑」写点什么。"
          @open-wikilink="openWikilink"
        />
      </article>
    </div>

    <div v-if="!loadError" class="m-reader-bar">
      <button type="button" class="bar-btn is-primary" @click="shareOpen = true">
        <MIcon name="share" :size="20" />
        <span>分享</span>
      </button>
      <button type="button" class="bar-btn" @click="router.push(`/m/edit/${id}`)">
        <MIcon name="edit" :size="20" />
        <span>编辑</span>
      </button>
      <button type="button" class="bar-btn" aria-label="更多" @click="moreOpen = true">
        <MIcon name="more" :size="20" />
        <span>更多</span>
      </button>
    </div>

    <MSheet :open="moreOpen" title="更多" :items="moreItems" @pick="onMore" @close="moreOpen = false" />
    <MSharePanel
      :open="shareOpen"
      :note-id="id"
      :title="title"
      :content="content"
      @close="shareOpen = false"
    />
  </div>
</template>

<style scoped>
.m-reader {
  position: relative;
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
  padding: 10px var(--m-pad) 96px;
}

.m-reader-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 5;
  display: grid;
  grid-template-columns: 1.6fr 1fr 1fr;
  gap: 8px;
  padding: 10px var(--m-pad) calc(10px + var(--safe-bottom, 0px));
  background: color-mix(in srgb, var(--bg, var(--surface)) 97%, transparent);
  border-top: 1px solid var(--m-card-line);
}
.bar-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 48px;
  border-radius: 14px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  background: var(--m-card);
  transition:
    transform var(--m-dur-1) var(--m-ease-spring),
    background-color var(--m-dur-1) var(--m-ease-out);
}
.bar-btn:active {
  transform: scale(0.96);
}
.bar-btn.is-primary {
  color: var(--on-accent, #fff);
  background: var(--accent);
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

/*
 * 正文读「我的 → 正文字号」（docFontSize，默认 16px）；手机比桌面放大 1.5px，
 * 默认仍是 17.5px。标题改用相对字号，字放大时标题跟着放大，不会反过来比正文小。
 */
.sheet :deep(.md) {
  font-size: calc(var(--doc-font-size, 16px) + 1.5px);
  line-height: 1.82;
}

.sheet :deep(.md h1) {
  font-size: 1.37em;
}

.sheet :deep(.md h2) {
  font-size: 1.14em;
}

.sheet :deep(.md h3) {
  font-size: 1.03em;
}

.sheet :deep(.md h4) {
  font-size: 0.95em;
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

/* 页面块整行可点：触摸目标够高 */
.sheet :deep(.md a.md-wikilink.is-block) {
  min-height: 44px;
  padding: 10px 12px;
}
</style>
