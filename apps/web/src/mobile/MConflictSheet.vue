<script setup lang="ts">
/**
 * 冲突对比抽屉（另一端的修改）。
 *
 * 打开才渲染：左右两栏（窄屏上下两栏）逐行对比「当前版本」与「另一端版本」；
 * 行级 LCS diff，绿色 = 对方新增的行，红色 = 当前版本里不再保留的行。
 * 底部三个动作：采用对方的 / 保留我的 / 忽略；都交给数据层 resolveConflict，成功后由页面刷新。
 */
import { computed, ref, watch } from 'vue';
import { diffLines } from '@/utils/line-diff';
import MIcon from './MIcon.vue';

export interface ConflictLike {
  id: string;
  note_id?: string;
  note_title?: string;
  created_at?: number;
  title?: string;
  content?: string;
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    snapshot: ConflictLike | null;
    currentTitle: string;
    currentContent: string;
    busy?: boolean;
  }>(),
  { busy: false },
);

const emit = defineEmits<{
  close: [];
  resolve: [action: 'adopt-remote' | 'keep-local' | 'dismiss'];
}>();

const diff = computed(() =>
  diffLines(props.currentContent, props.snapshot?.content ?? ''),
);

const remoteTitle = computed(() => props.snapshot?.title || props.currentTitle || '无标题笔记');
const whenText = computed(() => {
  const at = props.snapshot?.created_at;
  return at ? new Date(at).toLocaleString('zh-CN') : '';
});

const scroller = ref<HTMLElement | null>(null);

watch(
  () => props.open,
  (open) => {
    if (open && scroller.value) scroller.value.scrollTop = 0;
  },
);
</script>

<template>
  <Teleport to="body">
    <Transition name="m-conflict-t">
      <div v-if="open && snapshot" class="m-mask m-conflict-mask" @click.self="emit('close')">
        <div class="m-conflict-sheet" role="dialog" aria-modal="true" aria-label="另一端的修改对比">
          <div class="m-sheet-grip" />
          <header class="m-conflict-head">
            <div class="m-conflict-titles">
              <h2>另一端的修改</h2>
              <p class="m-conflict-sub" :title="snapshot.note_title || currentTitle">
                {{ snapshot.note_title || currentTitle || '这篇笔记' }}<template v-if="whenText"> · {{ whenText }}</template>
              </p>
            </div>
            <button type="button" class="m-conflict-close" aria-label="关闭对比" @click="emit('close')">
              <MIcon name="close" :size="20" />
            </button>
          </header>

          <p class="m-conflict-sum">
            逐行对比：对方新增 <b class="is-added">{{ diff.added }}</b> 行，你这边有
            <b class="is-removed">{{ diff.removed }}</b> 行未保留。绿色是对方版本里的改动，红色是你当前版本里的旧行。
          </p>

          <div ref="scroller" class="m-conflict-panes">
            <section class="m-conflict-pane is-current">
              <h3>
                <span>当前版本（我的）</span>
                <span class="m-conflict-title">{{ currentTitle || '无标题笔记' }}</span>
              </h3>
              <div class="m-conflict-scroll" tabindex="0" aria-label="当前版本正文">
                <div
                  v-for="(line, i) in diff.left"
                  :key="'l' + i"
                  class="m-c-line"
                  :class="{ 'is-removed': line.kind === 'del', 'is-empty': line.kind === 'empty' }"
                >
                  <span class="m-c-no">{{ line.no ?? '' }}</span>
                  <span class="m-c-tx">{{ line.kind === 'empty' ? ' ' : line.text || ' ' }}</span>
                </div>
              </div>
            </section>
            <section class="m-conflict-pane is-remote">
              <h3>
                <span>另一端的版本</span>
                <span class="m-conflict-title">{{ remoteTitle }}</span>
              </h3>
              <div class="m-conflict-scroll" tabindex="0" aria-label="另一端版本正文">
                <div
                  v-for="(line, i) in diff.right"
                  :key="'r' + i"
                  class="m-c-line"
                  :class="{ 'is-added': line.kind === 'add', 'is-empty': line.kind === 'empty' }"
                >
                  <span class="m-c-no">{{ line.no ?? '' }}</span>
                  <span class="m-c-tx">{{ line.kind === 'empty' ? ' ' : line.text || ' ' }}</span>
                </div>
              </div>
            </section>
          </div>

          <footer class="m-conflict-actions">
            <button type="button" class="m-c-act" :disabled="busy" @click="emit('resolve', 'dismiss')">忽略</button>
            <button type="button" class="m-c-act" :disabled="busy" @click="emit('resolve', 'keep-local')">保留我的</button>
            <button type="button" class="m-c-act is-primary" :disabled="busy" @click="emit('resolve', 'adopt-remote')">
              {{ busy ? '处理中…' : '采用对方的' }}
            </button>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.m-conflict-mask {
  z-index: 95;
  align-items: flex-end;
}
.m-conflict-sheet {
  display: flex;
  flex-direction: column;
  width: 100%;
  /* 固定高度：flex:1 + min-height:0 的对比栏在「auto 高度」容器里会被压成 0，必须给确定高度 */
  height: 86vh;
  height: 86dvh;
  max-height: 90dvh;
  padding-bottom: var(--safe-bottom, 0px);
  border-radius: var(--r-xl, 24px) var(--r-xl, 24px) 0 0;
  background: var(--surface);
  box-shadow: var(--shadow-2);
  overflow: hidden;
}
.m-conflict-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 6px 16px 8px;
}
.m-conflict-titles {
  flex: 1 1 auto;
  min-width: 0;
}
.m-conflict-head h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
}
.m-conflict-sub {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.m-conflict-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--r-pill, 999px);
  color: var(--text-2);
  background: color-mix(in srgb, var(--text) 6%, transparent);
  transition: transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease);
}
.m-conflict-close:active {
  transform: scale(0.94);
}
.m-conflict-sum {
  margin: 0 16px 10px;
  padding: 8px 12px;
  border-radius: var(--r-sm, 12px);
  background: color-mix(in srgb, var(--text) 5%, transparent);
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-2);
}
.m-conflict-sum b {
  font-variant-numeric: tabular-nums;
}
.m-conflict-sum .is-added {
  color: var(--ok, #2f9e5b);
}
.m-conflict-sum .is-removed {
  color: var(--danger, #e5484d);
}
.m-conflict-panes {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 12px 10px;
  overflow: hidden;
}
.m-conflict-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 0;
  border-radius: var(--r-md, 16px);
  border: 1px solid var(--m-card-line);
  background: var(--m-card, var(--surface));
  overflow: hidden;
}
.m-conflict-pane h3 {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 0;
  padding: 8px 12px;
  font-size: 13px;
  font-weight: 650;
  border-bottom: 1px solid var(--m-card-line);
}
.m-conflict-pane.is-remote h3 span:first-child {
  color: var(--accent);
}
.m-conflict-title {
  flex: 1 1 auto;
  min-width: 0;
  font-weight: 500;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.m-conflict-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 4px 0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
  line-height: 1.55;
}
.m-c-line {
  display: flex;
  gap: 8px;
  padding: 1px 10px;
  border-radius: var(--r-xs, 8px);
  color: var(--text);
}
.m-c-line .m-c-no {
  flex: none;
  width: 22px;
  text-align: right;
  color: var(--text-2);
  opacity: 0.55;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.m-c-line .m-c-tx {
  flex: 1 1 auto;
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
}
.m-c-line.is-removed {
  background: color-mix(in srgb, var(--danger, #e5484d) 12%, transparent);
}
.m-c-line.is-removed .m-c-tx {
  text-decoration: line-through;
  text-decoration-color: color-mix(in srgb, var(--danger, #e5484d) 60%, transparent);
}
.m-c-line.is-added {
  background: color-mix(in srgb, var(--ok, #2f9e5b) 13%, transparent);
}
.m-c-line.is-empty {
  background: color-mix(in srgb, var(--text) 3%, transparent);
}
.m-conflict-actions {
  display: grid;
  grid-template-columns: 0.8fr 1fr 1.25fr;
  gap: 8px;
  padding: 10px 12px calc(10px + var(--safe-bottom, 0px));
  border-top: 1px solid var(--m-card-line);
  background: var(--surface);
}
.m-c-act {
  height: 44px;
  border-radius: var(--r-md, 16px);
  background: color-mix(in srgb, var(--text) 6%, transparent);
  color: var(--text);
  font-size: 14px;
  font-weight: 600;
  transition: transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease);
}
.m-c-act:active {
  transform: scale(0.96);
}
.m-c-act:disabled {
  opacity: 0.55;
}
.m-c-act.is-primary {
  background: var(--accent);
  color: var(--on-accent, #fff);
}
.m-conflict-t-enter-active,
.m-conflict-t-leave-active {
  transition: opacity 200ms var(--m-ease-out, ease-out);
}
.m-conflict-t-enter-active .m-conflict-sheet,
.m-conflict-t-leave-active .m-conflict-sheet {
  transition: transform 240ms var(--m-ease-out, ease-out);
}
.m-conflict-t-enter-from,
.m-conflict-t-leave-to {
  opacity: 0;
}
.m-conflict-t-enter-from .m-conflict-sheet,
.m-conflict-t-leave-to .m-conflict-sheet {
  transform: translateY(100%);
}

@media (min-width: 720px) {
  .m-conflict-mask {
    align-items: center;
    justify-content: center;
  }
  .m-conflict-sheet {
    width: min(760px, 92vw);
    height: min(84vh, 640px);
    height: min(84dvh, 640px);
    max-height: none;
    border-radius: var(--r-xl, 24px);
  }
  .m-conflict-panes {
    flex-direction: row;
    gap: 12px;
  }
  .m-conflict-pane {
    min-height: 0;
  }
  .m-conflict-t-enter-from .m-conflict-sheet,
  .m-conflict-t-leave-to .m-conflict-sheet {
    transform: translateY(18px) scale(0.98);
  }
}
@media (prefers-reduced-motion: reduce) {
  .m-conflict-t-enter-active,
  .m-conflict-t-leave-active,
  .m-conflict-t-enter-active .m-conflict-sheet,
  .m-conflict-t-leave-active .m-conflict-sheet {
    transition: none !important;
  }
}
</style>
