<script setup lang="ts">
/**
 * 冲突快照对比弹窗（0.4.29）：左=当前版本（我的），右=另一端版本，行级 diff 高亮。
 * 三个动作：采用对方的 / 保留我的 / 忽略；结果通过 resolved 交给父级刷新。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UiIcon from '@/components/UiIcon.vue';
import { getConflict, resolveConflictWithId, type ConflictDetail, type ConflictResolveAction, type ConflictSnapshot } from '@/services/conflicts';
import { diffLines } from '@/utils/line-diff';
import { useUiStore } from '@/stores/ui';
import { useSyncStore } from '@/stores/sync';

const props = defineProps<{
  open: boolean;
  snapshot: ConflictSnapshot | null;
  currentTitle: string;
  currentContent: string;
}>();
const emit = defineEmits<{ close: []; resolved: [action: ConflictResolveAction, newId?: string] }>();

const ui = useUiStore();
const sync = useSyncStore();

const detail = ref<ConflictDetail | null>(null);
const loading = ref(false);
const busy = ref(false);
const error = ref('');

const diff = computed(() => diffLines(props.currentContent ?? '', detail.value?.content ?? ''));
const otherTitle = computed(() => detail.value?.title || detail.value?.note_title || props.snapshot?.title || '另一端版本');

async function load(): Promise<void> {
  const snap = props.snapshot;
  if (!props.open || !snap) return;
  loading.value = true;
  error.value = '';
  detail.value = null;
  try {
    const res = await getConflict(snap.id);
    if (!res) error.value = '这条冲突快照已经不存在了';
    detail.value = res;
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.open, props.snapshot?.id] as const,
  () => void load(),
  { immediate: true },
);

async function act(action: ConflictResolveAction): Promise<void> {
  const snap = props.snapshot;
  if (!snap || busy.value) return;
  busy.value = true;
  try {
    // adopt-remote 若对方标题不同会改名换 id：把新 id 交给调用方同步路由
    const newId = await resolveConflictWithId(snap.id, action);
    sync.bumpData();
    emit('resolved', action, newId || undefined);
    emit('close');
  } catch (err) {
    ui.toast(err instanceof Error ? `处理失败：${err.message}` : '处理失败');
  } finally {
    busy.value = false;
  }
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && props.open) {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}
watch(
  () => props.open,
  (open) => {
    if (open) window.addEventListener('keydown', onKey, true);
    else window.removeEventListener('keydown', onKey, true);
  },
);
onBeforeUnmount(() => window.removeEventListener('keydown', onKey, true));
</script>

<template>
  <Teleport to="body">
    <Transition name="conflict-dialog">
      <div v-if="open" class="conflict-mask" role="presentation" @click.self="emit('close')">
        <section class="conflict-dialog glass" role="dialog" aria-modal="true" aria-label="对比两个版本">
          <header class="cd-head">
            <div class="cd-title">
              <UiIcon name="info" :size="18" />
              <h2>对比两个版本</h2>
              <span v-if="snapshot" class="cd-note">{{ snapshot.note_title || currentTitle }}</span>
            </div>
            <button type="button" class="cd-close" aria-label="关闭" @click="emit('close')">
              <UiIcon name="close" :size="18" />
            </button>
          </header>

          <div v-if="loading" class="cd-state">正在读取另一端的版本…</div>
          <div v-else-if="error" class="cd-state is-error">{{ error }}</div>
          <template v-else>
            <div class="cd-meta">
              <span>新增 <b class="add">{{ diff.added }}</b> 行</span>
              <span>删除 <b class="del">{{ diff.removed }}</b> 行</span>
              <span class="cd-hint">左：当前版本（我的） · 右：另一端保存的版本</span>
            </div>
            <div class="cd-columns">
              <section class="cd-col">
                <header class="cd-col-head">
                  <span class="badge mine">当前版本</span>
                  <strong>{{ currentTitle || '无标题笔记' }}</strong>
                </header>
                <div class="cd-code" role="region" aria-label="当前版本内容">
                  <div
                    v-for="(line, i) in diff.left"
                    :key="`l-${i}`"
                    class="cd-line"
                    :class="`is-${line.kind}`"
                  >
                    <span class="cd-no">{{ line.no ?? '' }}</span>
                    <span class="cd-text">{{ line.text || '\u00a0' }}</span>
                  </div>
                </div>
              </section>
              <section class="cd-col">
                <header class="cd-col-head">
                  <span class="badge other">另一端版本</span>
                  <strong>{{ otherTitle }}</strong>
                </header>
                <div class="cd-code" role="region" aria-label="另一端版本内容">
                  <div
                    v-for="(line, i) in diff.right"
                    :key="`r-${i}`"
                    class="cd-line"
                    :class="`is-${line.kind}`"
                  >
                    <span class="cd-no">{{ line.no ?? '' }}</span>
                    <span class="cd-text">{{ line.text || '\u00a0' }}</span>
                  </div>
                </div>
              </section>
            </div>
          </template>

          <footer class="cd-foot">
            <button type="button" class="cd-btn ghost" :disabled="busy" @click="act('dismiss')">忽略</button>
            <span class="cd-spacer" />
            <button type="button" class="cd-btn" :disabled="busy" @click="act('keep-local')">保留我的</button>
            <button type="button" class="cd-btn primary" :disabled="busy" @click="act('adopt-remote')">
              采用对方的
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.conflict-mask {
  position: fixed;
  inset: 0;
  z-index: 36;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--sp-2);
  padding-left: calc(var(--sp-2) + var(--content-offset));
  background: var(--overlay-bg);
}

.conflict-dialog {
  display: flex;
  flex-direction: column;
  width: min(1080px, 100%);
  max-height: min(86vh, 820px);
  border-radius: var(--r-xl);
  background: var(--glass-bg);
  box-shadow: var(--shadow-3);
  overflow: hidden;
}

.cd-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-1);
  padding: var(--sp-2) var(--sp-2) var(--sp-1);
}

.cd-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.cd-title h2 {
  font-size: var(--fs-md);
  font-weight: 650;
}

.cd-note {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-sm);
  color: var(--text-2);
}

.cd-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--r-pill);
  color: var(--text-2);
}

.cd-close:hover {
  background: var(--hover-bg);
  color: var(--text);
}

.cd-state {
  padding: var(--sp-5) var(--sp-2);
  text-align: center;
  font-size: var(--fs-sm);
  color: var(--text-2);
}

.cd-state.is-error {
  color: var(--danger);
}

.cd-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
  padding: 0 var(--sp-2) var(--sp-1);
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.cd-meta b.add {
  color: var(--status-ok);
}

.cd-meta b.del {
  color: var(--danger);
}

.cd-hint {
  margin-left: auto;
}

.cd-columns {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-1);
  min-height: 0;
  flex: 1 1 auto;
  padding: 0 var(--sp-2);
}

.cd-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-radius: var(--r-md);
  border: 1px solid var(--surface-border);
  background: var(--surface);
  overflow: hidden;
}

.cd-col-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--divider);
  font-size: var(--fs-sm);
  background: var(--surface-2);
}

.cd-col-head strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}

.badge {
  flex: none;
  padding: 2px 8px;
  border-radius: var(--r-pill);
  font-size: var(--fs-xs);
  font-weight: 600;
}

.badge.mine {
  color: var(--accent);
  background: var(--accent-soft);
}

.badge.other {
  color: var(--status-warn);
  background: var(--status-warn-soft);
}

.cd-code {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 8px 0;
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.65;
}

.cd-line {
  display: flex;
  gap: 10px;
  padding: 0 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

.cd-no {
  flex: none;
  width: 30px;
  text-align: right;
  color: var(--text-2);
  opacity: 0.65;
  user-select: none;
}

.cd-text {
  flex: 1 1 auto;
  min-width: 0;
}

.cd-line.is-add {
  background: var(--status-ok-soft);
}

.cd-line.is-del {
  background: var(--danger-soft);
}

.cd-line.is-empty {
  background: var(--surface-2);
  opacity: 0.45;
}

.cd-foot {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: var(--sp-2);
}

.cd-spacer {
  flex: 1 1 auto;
}

.cd-btn {
  height: 38px;
  padding: 0 var(--sp-2);
  border-radius: var(--r-sm);
  font-size: var(--fs-sm);
  font-weight: 560;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--surface-border);
  transition:
    background-color var(--dur-fast) var(--ease-smooth),
    border-color var(--dur-fast) var(--ease-smooth);
}

.cd-btn:hover:not(:disabled) {
  border-color: var(--accent-ring);
}

.cd-btn.ghost {
  color: var(--text-2);
}

.cd-btn.primary {
  color: var(--on-accent);
  background: var(--accent);
  border-color: var(--accent);
}

.cd-btn:disabled {
  opacity: 0.55;
}

.conflict-dialog-enter-active,
.conflict-dialog-leave-active {
  transition: opacity var(--dur) var(--ease-smooth);
}

.conflict-dialog-enter-active .conflict-dialog,
.conflict-dialog-leave-active .conflict-dialog {
  transition: transform var(--dur) var(--ease-smooth);
}

.conflict-dialog-enter-from,
.conflict-dialog-leave-to {
  opacity: 0;
}

.conflict-dialog-enter-from .conflict-dialog,
.conflict-dialog-leave-to .conflict-dialog {
  transform: translateY(10px) scale(0.985);
}

@media (prefers-reduced-motion: reduce) {
  .conflict-dialog-enter-active,
  .conflict-dialog-leave-active,
  .conflict-dialog-enter-active .conflict-dialog,
  .conflict-dialog-leave-active .conflict-dialog {
    transition: none;
  }
}
</style>
