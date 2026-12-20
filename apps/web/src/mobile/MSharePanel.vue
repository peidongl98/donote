<script setup lang="ts">
/**
 * 分享与导出面板（移动端）。
 *
 * 顶部是笔记标题与内容预览，下面是带图标的动作列表：
 * 分享文本 / 复制全文 / 导出 Markdown / 导出网页（.html）/ 导出 Word（.docx）。
 * 生成期间在面板内显示进度，完成给一句明确提示（已交给系统分享 / 已复制 / 已保存）。
 */
import { computed, ref, watch } from 'vue';
import { decodeId, notesApi } from '@/storage/notes';
import { useUiStore } from '@/stores/ui';
import { copyNote, shareNoteFile, shareText, type ShareFormat } from '@/services/share-note';
import MIcon from './MIcon.vue';

const props = defineProps<{
  open: boolean;
  noteId: string;
  /** 可选：调用方手上有更新的标题 / 正文（如编辑页刚改完）时直接传，省一次读取 */
  title?: string;
  content?: string;
}>();
const emit = defineEmits<{ close: [] }>();

const ui = useUiStore();
const loading = ref(false);
const busy = ref('');
const full = ref<{ path: string; title: string; content: string } | null>(null);

type ActionKey = 'text' | 'copy' | 'md' | 'html' | 'docx';
const ACTIONS: Array<{ key: ActionKey; label: string; hint: string; icon: string }> = [
  { key: 'text', label: '分享文本', hint: '交给系统分享面板', icon: 'share' },
  { key: 'copy', label: '复制全文', hint: 'Markdown 原文', icon: 'copy' },
  { key: 'md', label: '导出 Markdown', hint: '.md', icon: 'download' },
  { key: 'html', label: '导出网页', hint: '.html', icon: 'note' },
  { key: 'docx', label: '导出 Word', hint: '.docx', icon: 'note' },
];

const preview = computed(() => {
  const text = (full.value?.content ?? '').replace(/[#>*`~\-\[\]()]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, 96);
});

async function load(): Promise<void> {
  if (!props.open) return;
  busy.value = '';
  if (props.content !== undefined) {
    full.value = {
      path: decodeId(props.noteId),
      title: props.title?.trim() || '无标题笔记',
      content: props.content,
    };
    return;
  }
  loading.value = true;
  try {
    const res = await notesApi.get(props.noteId);
    full.value = { path: decodeId(props.noteId), title: res.note.title, content: res.note.content };
  } catch {
    ui.toast('这篇笔记打不开');
    emit('close');
  } finally {
    loading.value = false;
  }
}

watch(() => [props.open, props.noteId] as const, () => void load(), { immediate: true });

function finish(result: 'saved' | 'shared' | 'canceled'): void {
  if (result === 'canceled') {
    ui.toast('已取消', 1800);
    return;
  }
  ui.toast(result === 'shared' ? '已交给系统分享' : '已保存', 2200);
  emit('close');
}

async function run(key: ActionKey): Promise<void> {
  const note = full.value;
  if (!note || busy.value) return;
  busy.value = key;
  try {
    if (key === 'text') {
      const outcome = await shareText(note.title, `${note.title}\n\n${note.content}`);
      if (outcome === 'canceled') ui.toast('已取消', 1800);
      else if (outcome === 'copied') ui.toast('系统不支持分享，已复制全文', 2400);
      if (outcome !== 'canceled') emit('close');
    } else if (key === 'copy') {
      const ok = await copyNote(note.content);
      ui.toast(ok ? '已复制全文' : '复制失败，请检查剪贴板权限', 2200);
      if (ok) emit('close');
    } else {
      const result = await shareNoteFile(note, key as ShareFormat);
      finish(result);
    }
  } catch (err) {
    ui.toast(err instanceof Error ? `导出失败：${err.message}` : '导出失败', 3200);
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="m-share">
      <div v-if="open" class="m-share-mask" @click.self="emit('close')">
        <div class="m-share-sheet" role="dialog" aria-modal="true" aria-label="分享与导出">
          <div class="m-share-grip" />
          <div class="m-share-head">
            <h2>{{ full?.title || title || '分享与导出' }}</h2>
            <p v-if="loading" class="m-share-preview">正在读取正文…</p>
            <p v-else-if="preview" class="m-share-preview">{{ preview }}</p>
          </div>
          <div class="m-share-actions">
            <button
              v-for="(action, i) in ACTIONS"
              :key="action.key"
              type="button"
              class="m-share-item"
              :style="{ animationDelay: `${i * 20}ms` }"
              :disabled="loading || !!busy"
              :aria-busy="busy === action.key"
              @click="run(action.key)"
            >
              <span class="ico">
                <MIcon :name="busy === action.key ? 'restore' : action.icon" :size="20" />
              </span>
              <span class="txt">
                <strong>{{ action.label }}</strong>
                <small>{{ busy === action.key ? '正在生成…' : action.hint }}</small>
              </span>
            </button>
          </div>
          <button type="button" class="m-share-cancel" @click="emit('close')">取消</button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.m-share-mask {
  position: fixed;
  inset: 0;
  z-index: 45;
  display: flex;
  align-items: flex-end;
  background: var(--m-overlay);
  animation: m-fade var(--m-dur-2, 220ms) var(--m-ease-out, ease);
}
.m-share-sheet {
  width: 100%;
  max-height: 82dvh;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px 0 calc(var(--safe-bottom, 0px) + 10px);
  border-radius: var(--r-xl, 24px) var(--r-xl, 24px) 0 0;
  background: var(--bg, var(--surface));
  box-shadow: var(--m-sheet-shadow);
  animation: m-share-up 280ms var(--m-ease-spring, cubic-bezier(0.34, 1.32, 0.64, 1));
}
.m-share-grip {
  width: 38px;
  height: 4px;
  margin: 6px auto 12px;
  border-radius: var(--r-pill, 999px);
  background: color-mix(in srgb, var(--text-2) 40%, transparent);
}
.m-share-head {
  padding: 0 var(--m-pad) 12px;
}
.m-share-head h2 {
  font-size: 19px;
  font-weight: 700;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.m-share-preview {
  margin-top: 6px;
  font-size: 14px;
  line-height: 1.5;
  color: var(--text-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.m-share-actions {
  margin: 0 var(--m-pad);
  border-radius: var(--m-radius, 18px);
  background: var(--m-card, var(--surface));
  overflow: hidden;
}
.m-share-item {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 58px;
  padding: 8px 14px;
  text-align: left;
  color: var(--text);
  border-radius: var(--r-sm, 12px);
  animation: m-share-item-in 240ms var(--m-ease-spring, ease) both;
  transition:
    background-color var(--m-dur-1, 140ms) var(--m-ease-out, ease),
    transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease);
}
.m-share-item + .m-share-item {
  border-top: 1px solid color-mix(in srgb, var(--surface-border) 55%, transparent);
}
.m-share-item:active {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  transform: scale(0.985);
}
.m-share-item:disabled {
  opacity: 0.55;
}
.m-share-item .ico {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: var(--r-sm, 12px);
  color: var(--accent);
  background: var(--accent-soft);
}
.m-share-item .txt {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.m-share-item strong {
  font-size: 16px;
  font-weight: 600;
}
.m-share-item small {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-2);
}
.m-share-cancel {
  width: calc(100% - var(--m-pad) * 2);
  height: 52px;
  margin: 12px var(--m-pad) 0;
  border-radius: var(--r-md, 16px);
  font-size: 17px;
  font-weight: 600;
  color: var(--text);
  background: var(--m-card, var(--surface));
  transition:
    background-color var(--m-dur-1, 140ms) var(--m-ease-out, ease),
    transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease);
}
.m-share-cancel:active {
  background: var(--surface);
  transform: scale(0.98);
}
@keyframes m-share-up {
  from {
    transform: translateY(100%);
  }
}
@keyframes m-share-item-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
}
.m-share-enter-active,
.m-share-leave-active {
  transition: opacity 180ms ease;
}
.m-share-enter-from,
.m-share-leave-to {
  opacity: 0;
}
.m-share-leave-active .m-share-sheet {
  transition: transform 200ms var(--m-ease-in, ease-in);
}
.m-share-leave-to .m-share-sheet {
  transform: translateY(100%);
}
@media (prefers-reduced-motion: reduce) {
  .m-share-mask,
  .m-share-sheet,
  .m-share-item {
    animation: none;
  }
  .m-share-item,
  .m-share-cancel,
  .m-share-leave-active .m-share-sheet {
    transition: none;
  }
}
</style>
