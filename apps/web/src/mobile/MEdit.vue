<script setup lang="ts">
/**
 * 写作态（移动端）。
 *
 * 桌面编辑器有 40 多个按钮排成两条；手机上那是不可用的 —— 一行放不下、误触率高、
 * 还会把键盘顶到只剩半屏。这里只留七个高频动作，其余进「更多」抽屉。
 *
 * 文档引擎仍是同一个 Milkdown 实例（NoteEditor 的 chrome="none"），
 * 所以 Markdown 语法、表格、公式、图片、`[[…]]` 链接的行为和桌面完全一致，
 * 不同的只是「怎么够得着这些命令」。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { decodeId, notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import { pickImage } from '@/services/pick-image';
import { uploadAttachment } from '@/services/attachments';
import { runOptimistic } from '@/services/optimistic';
import NoteEditor from '@/components/editor/NoteEditor.vue';
import { clearBackHandler, goBack, setBackHandler } from './back';
import {
  insertHr,
  insertMath,
  insertTable,
  redo,
  setHeading,
  toggleBlockquote,
  toggleBulletList,
  toggleCodeBlock,
  toggleStrong,
  toggleTaskList,
  undo,
} from '@/components/editor/commands';
import type { Editor } from '@milkdown/kit/core';
import MSheet, { type SheetItem } from './MSheet.vue';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();

const id = computed(() => String(route.params.id ?? ''));
const title = ref('');
const content = ref('');
const mode = ref<'wysiwyg' | 'source'>('wysiwyg');
const titleIndex = ref<Record<string, string>>({});
const status = ref<'idle' | 'saving' | 'saved'>('idle');
const loading = ref(true);

const editorRef = ref<InstanceType<typeof NoteEditor> | null>(null);
const commands = computed(() => editorRef.value?.state);

const ed = (): Editor | null => editorRef.value?.getEditor() ?? null;

/* ------------------------------ 读取 ------------------------------ */

async function load(): Promise<void> {
  try {
    const res = await notesApi.get(id.value);
    title.value = res.note.title;
    content.value = res.note.content;
  } catch {
    ui.toast('这篇笔记打不开');
    await router.replace('/m');
  } finally {
    loading.value = false;
  }
  try {
    titleIndex.value = await notesApi.titleIndex();
  } catch {
    titleIndex.value = {};
  }
}

/* ------------------------------ 保存 ------------------------------ */

let timer: ReturnType<typeof setTimeout> | null = null;
let saving = false;
let pending = false;
/**
 * 有没有真的改过内容。
 *
 * 不加这个标志的话，进编辑页什么都不动、点「完成」也会 PUT 一次 ——
 * 文件 mtime 被刷新，列表里的「最后修改」变成刚才，坚果云的请求额度也白花一次
 * （免费版 600 次 / 30 分钟）。
 */
let dirty = false;
/** 已经点了删除：卸载时不再把未落盘的改动写回去（写回去会和后台删除抢同一个文件） */
let removed = false;

async function flush(): Promise<void> {
  if (removed) return;
  if (saving) {
    pending = true;
    return;
  }
  if (!dirty) return;
  // 先清再存：保存期间用户继续打字会把 dirty 重新置真，finally 里接着存下一轮
  dirty = false;
  saving = true;
  status.value = 'saving';
  try {
    const res = await notesApi.update(id.value, {
      title: title.value.trim() || '无标题笔记',
      content: content.value,
    });
    // 改标题会连带改文件名（也就是路由 id），不跟上就会继续往旧路径写
    if (res.note && res.note.id !== id.value) await router.replace(`/m/edit/${res.note.id}`);
    status.value = 'saved';
  } catch {
    dirty = true;
    status.value = 'idle';
    ui.toast('保存失败，检查网络');
  } finally {
    saving = false;
    if (pending) {
      pending = false;
      void flush();
    }
  }
}

function schedule(): void {
  dirty = true;
  status.value = 'saving';
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, 700);
}

/**
 * 保存的触发点写成**显式事件**，不用 watch。
 * 鸿蒙 ArkWeb 上实测：`watch([title, content])` 在 IME 输入路径下不触发，
 * 而 `@input` / `@update:model-value` 是可靠的 —— 少一层隐式依赖，也更好排查。
 */
function editTitle(event: Event): void {
  title.value = (event.target as HTMLInputElement).value;
  if (!loading.value) schedule();
}

function editContent(next: string): void {
  content.value = next;
  if (!loading.value) schedule();
}

/* ------------------------------ 键盘让位 ------------------------------ */

/**
 * 鸿蒙/安卓的软键盘默认盖在页面上而不是压缩视口，底部工具条会被埋掉。
 * visualViewport 的高度差就是键盘高度，用它把工具条抬起来。
 */
const kb = ref(0);

function onViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  kb.value = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
}

/* ------------------------------ 命令 ------------------------------ */

function heading(): void {
  const now = commands.value?.heading ?? 0;
  const next = now === 0 ? 1 : now === 3 ? 0 : now + 1;
  setHeading(ed(), next);
}

const headingLabel = computed(() => {
  const h = commands.value?.heading ?? 0;
  return h ? `H${h}` : '正文';
});

function image(): void {
  void (async () => {
    const picked = await pickImage();
    if (!picked) return;
    try {
      const { url } = await uploadAttachment(decodeId(id.value), picked.name, picked.data);
      await editorRef.value?.placeImage(url, picked.name.replace(/\.[^.]+$/, '') || '图片');
    } catch {
      ui.toast('图片没插进去');
    }
  })();
}

const more = ref(false);
const moreItems = computed<SheetItem[]>(() => [
  { key: 'undo', label: '撤销' },
  { key: 'redo', label: '重做' },
  { key: 'hr', label: '分割线' },
  { key: 'code', label: '代码块' },
  { key: 'table', label: '插入表格' },
  { key: 'math', label: '插入公式' },
  { key: mode.value === 'wysiwyg' ? 'source' : 'wysiwyg', label: mode.value === 'wysiwyg' ? '切到源码模式' : '切回所见即所得' },
  { key: 'delete', label: '删除这篇笔记', danger: true },
]);

async function onMore(key: string): Promise<void> {
  more.value = false;
  const editor = ed();
  if (key === 'undo') undo(editor);
  else if (key === 'redo') redo(editor);
  else if (key === 'hr') insertHr(editor);
  else if (key === 'code') toggleCodeBlock(editor, commands.value?.codeBlock ?? false);
  else if (key === 'table') insertTable(editor);
  else if (key === 'math') insertMath(editor);
  else if (key === 'source') mode.value = 'source';
  else if (key === 'wysiwyg') mode.value = 'wysiwyg';
  else if (key === 'delete') {
    removed = true;
    dirty = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    runOptimistic({
      paths: [decodeId(id.value)],
      run: () => notesApi.remove(id.value),
      done: '已移入回收站',
      fail: '删除失败，条目已恢复',
    });
    await router.replace('/m');
  }
}

/* ------------------------------ 笔记链接 ------------------------------ */

async function openWikilink(name: string, exists: boolean): Promise<void> {
  if (exists && titleIndex.value[name]) {
    await router.push(`/m/edit/${titleIndex.value[name]}`);
    return;
  }
  try {
    const res = await notesApi.create({ title: name });
    await router.push(`/m/edit/${res.note.id}`);
  } catch {
    ui.toast('创建失败');
  }
}

async function createNote(name: string): Promise<void> {
  if (titleIndex.value[name]) return;
  try {
    const res = await notesApi.create({ title: name });
    titleIndex.value = { ...titleIndex.value, [name]: res.note.id };
  } catch {
    /* 建不出来时正文里的 [[…]] 仍然有效，下次能再点 */
  }
}

/* ------------------------------ 生命周期 ------------------------------ */

async function back(): Promise<void> {
  if (timer) clearTimeout(timer);
  await flush();
  goBack(router);
}

onMounted(() => {
  void load();
  // 侧滑和左上角返回箭头走同一段逻辑：先落盘再退
  setBackHandler(back);
  window.visualViewport?.addEventListener('resize', onViewport);
  window.visualViewport?.addEventListener('scroll', onViewport);
});

onBeforeUnmount(() => {
  clearBackHandler(back);
  window.visualViewport?.removeEventListener('resize', onViewport);
  window.visualViewport?.removeEventListener('scroll', onViewport);
  if (timer) {
    clearTimeout(timer);
    void flush();
  }
});
</script>

<template>
  <div class="m-edit" :style="{ '--kb': `${kb}px` }">
    <header class="m-bar">
      <button type="button" class="m-back" aria-label="返回" @click="back">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
          <path d="M14.5 5.5 8 12l6.5 6.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <span class="state">
        {{ status === 'saving' ? '保存中…' : status === 'saved' ? '已保存' : '' }}
      </span>
      <button type="button" class="m-action" @click="back">完成</button>
    </header>

    <div class="m-body is-flush">
      <div v-if="loading" class="m-empty">正在打开…</div>
      <template v-else>
        <input :value="title" class="m-title" placeholder="无标题笔记" aria-label="笔记标题" @input="editTitle" />
        <NoteEditor
          ref="editorRef"
          :model-value="content"
          chrome="none"
          :mode="mode"
          :title-index="titleIndex"
          class="m-canvas"
          @update:model-value="editContent"
          @pick-image="image"
          @open-wikilink="openWikilink"
          @create-note="createNote"
        />
      </template>
    </div>

    <div class="m-tools">
      <button type="button" class="tool" :class="{ on: commands && commands.heading > 0 }" @click="heading">
        {{ headingLabel }}
      </button>
      <button type="button" class="tool bold" :class="{ on: commands?.strong }" @click="toggleStrong(ed())">B</button>
      <button type="button" class="tool" :class="{ on: commands?.bulletList }" @click="toggleBulletList(ed())">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <path d="M9 7h9M9 12h9M9 17h9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          <circle cx="5" cy="7" r="1.4" fill="currentColor" />
          <circle cx="5" cy="12" r="1.4" fill="currentColor" />
          <circle cx="5" cy="17" r="1.4" fill="currentColor" />
        </svg>
      </button>
      <button type="button" class="tool" :class="{ on: commands?.taskList }" @click="toggleTaskList(ed())">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <rect x="4" y="5.5" width="8" height="8" rx="2" stroke="currentColor" stroke-width="1.7" />
          <path d="m5.8 9.4 1.6 1.6 2.6-3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
          <path d="M15 9.5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
      </button>
      <button type="button" class="tool" :class="{ on: commands?.blockquote }" @click="toggleBlockquote(ed())">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <path d="M7 8.5c-1.4 0-2.5 1.1-2.5 2.5S5.6 13.5 7 13.5c0 1.6-1 2.6-2.4 3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          <path d="M16 8.5c-1.4 0-2.5 1.1-2.5 2.5s1.1 2.5 2.5 2.5c0 1.6-1 2.6-2.4 3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
      </button>
      <button type="button" class="tool" aria-label="插入图片" @click="image">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <rect x="4" y="5.5" width="16" height="13" rx="2.5" stroke="currentColor" stroke-width="1.7" />
          <circle cx="9" cy="10" r="1.5" fill="currentColor" />
          <path d="m5.5 16.5 4-4 3.2 3.2 2.3-2.1 3.5 3.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <button type="button" class="tool" aria-label="更多" @click="more = true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <circle cx="6" cy="12" r="1.6" fill="currentColor" />
          <circle cx="12" cy="12" r="1.6" fill="currentColor" />
          <circle cx="18" cy="12" r="1.6" fill="currentColor" />
        </svg>
      </button>
    </div>

    <MSheet :open="more" title="更多" :items="moreItems" @pick="onMore" @close="more = false" />
  </div>
</template>

<style scoped>
.m-edit {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.state {
  flex: 1 1 auto;
  text-align: right;
  padding-right: 6px;
  font-size: 13px;
  color: var(--text-2);
}

.m-edit .m-body {
  /* 底部工具条是浮在内容上的，正文要留出它的高度，否则最后几行永远被压住 */
  padding-bottom: calc(64px + var(--safe-bottom, 0px));
}

.m-title {
  width: 100%;
  padding: 18px var(--m-pad) 8px;
  font-size: 25px;
  font-weight: 700;
  line-height: 1.3;
  color: var(--text);
  background: transparent;
}

.m-canvas {
  padding: 0 var(--m-pad) 4px;
}

/* 底部工具条：键盘弹起时整体抬到键盘上沿 */
.m-tools {
  position: absolute;
  left: 0;
  right: 0;
  bottom: var(--kb, 0px);
  z-index: 9;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 6px 8px calc(6px + var(--safe-bottom, 0px));
  background: color-mix(in srgb, var(--bg, var(--surface)) 94%, transparent);
  backdrop-filter: blur(18px);
  border-top: 1px solid color-mix(in srgb, var(--surface-border) 60%, transparent);
  transition: bottom 120ms ease-out;
}

.tool {
  flex: 1 1 0;
  height: 44px;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-2);
}

.tool.bold {
  font-size: 18px;
  font-family: var(--font-serif, ui-serif, Georgia, serif);
}

.tool:active {
  background: var(--surface);
}

.tool.on {
  color: var(--accent);
  background: var(--accent-soft);
}
</style>
