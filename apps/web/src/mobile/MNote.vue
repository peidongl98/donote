<script setup lang="ts">
/**
 * 阅读态（移动端）。
 *
 * 手机上「打开一篇笔记」的默认动作是**看**，不是改。所以这里先给全屏正文：
 * 顶部只留返回和标题，底部 分享 / 编辑 / 更多 三个动作。
 * 0.4.29：阅读偏好（字号/行距/字体变量）、另一版本冲突提示条 + 对比抽屉、
 * 图片灯箱、选中文字快捷复制条、双指缩放切字号、图片懒加载。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { DavError, decodeId, encodeId, notesApi } from '@/storage/notes';
import { lookupTitle } from '@/utils/note-title';
import { createLatest } from '@/utils/latest';
import { useUiStore } from '@/stores/ui';
import { useSyncStore } from '@/stores/sync';
import MarkdownView from '@/components/MarkdownView.vue';
import { copyNote, copyText } from '@/services/share-note';
import {
  getConflict,
  listConflicts,
  type ConflictDetail,
  type ConflictResolveAction,
  type ConflictSnapshot,
} from '@/services/conflicts';
import { resolveConflictDetailed } from './conflict-resolve';
import { docFontSize } from '@/components/editor/doc-font';
import { clearBackHandler, goBack, setBackHandler } from './back';
import { haptic } from './haptic';
import { saveEditScroll } from './edit-scroll';
import { readerFontLabel, readerVars, reloadReaderPrefs, stepReaderFont } from './reader-prefs';
import MIcon from './MIcon.vue';
import MOffline from './MOffline.vue';
import MSheet, { type SheetItem } from './MSheet.vue';
import MSharePanel from './MSharePanel.vue';
import MImageViewer from './MImageViewer.vue';
import MConflictSheet from './MConflictSheet.vue';
import { isOfflineError } from './offline';
import { deleteWithUndo, restoreOrigins } from './undo';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();

const title = ref('');
const content = ref('');
const updated = ref<number | null>(null);
const loading = ref(true);
/** 打开失败的原因：offline = 本机没副本且连不上；other = 其他错误（已删除 / 服务端异常等） */
const loadError = ref<'' | 'offline' | 'other'>('');
const titleIndex = ref<Record<string, string>>({});
/** 标题索引是否至少成功加载过一次；未就绪时双链不按「缺失」渲染 */
const indexReady = ref(false);
const bodyEl = ref<HTMLElement | null>(null);
/** 向下阅读时底部操作条收起，向上/到顶/到底恢复 */
const barHidden = ref(false);
let lastScrollTop = 0;

const id = computed(() => String(route.params.id ?? ''));

const indexLatest = createLatest();
async function loadIndex(): Promise<void> {
  const token = indexLatest.begin();
  try {
    const index = await notesApi.titleIndex();
    if (indexLatest.isLatest(token)) {
      titleIndex.value = index;
      indexReady.value = true;
    }
  } catch {
    /* 失败时保留上一次索引（首次失败保持未就绪），不能把全部链接误判成红色缺失 */
  }
}

/* ------------------------------ 冲突快照（无感提示） ------------------------------ */

const conflicts = ref<ConflictSnapshot[]>([]);
const conflict = computed(() => conflicts.value[0] ?? null);
const compareOpen = ref(false);
const activeConflict = ref<ConflictDetail | null>(null);
const resolving = ref(false);
const conflictLatest = createLatest();
const externalLatest = createLatest();

async function refreshConflicts(): Promise<void> {
  const token = conflictLatest.begin();
  const noteId = id.value;
  if (!noteId) return;
  const list = await listConflicts(noteId);
  if (!conflictLatest.isLatest(token)) return;
  conflicts.value = list.filter((c) => !c.note_id || c.note_id === noteId);
}

async function openCompare(): Promise<void> {
  const first = conflict.value;
  if (!first) return;
  try {
    const detail = await getConflict(first.id);
    activeConflict.value = detail ?? {
      id: first.id,
      note_id: first.note_id,
      note_title: first.note_title || title.value,
      created_at: first.created_at,
      title: first.title || first.note_title || title.value,
      content: '',
    };
  } catch {
    ui.toast('读取另一端版本失败，请稍后重试');
    return;
  }
  selHide();
  compareOpen.value = true;
  haptic(4);
}

function closeCompare(): void {
  if (resolving.value) return;
  compareOpen.value = false;
  activeConflict.value = null;
}

async function resolveActive(action: ConflictResolveAction): Promise<void> {
  const snap = activeConflict.value ?? conflict.value;
  if (!snap || resolving.value) return;
  resolving.value = true;
  try {
    // 数据层在 adopt-remote 时返回解决后的 note id（对方标题不同会改名换 id）
    const outcome = await resolveConflictDetailed(snap.id, action);
    compareOpen.value = false;
    activeConflict.value = null;
    haptic(8);
    if (action === 'adopt-remote') {
      const nextId = outcome.noteId;
      if (nextId && nextId !== id.value) {
        // 改名换了 id：先跳新路由，路由 watcher 会重新 load / loadIndex / 刷新冲突
        await router.replace(`/m/note/${nextId}`);
      } else {
        await load(true);
        void loadIndex();
      }
      ui.toast('已采用另一端的版本');
    } else if (action === 'keep-local') {
      await load(true);
      ui.toast('已保留我的版本');
    } else {
      ui.toast('已忽略这条提示', 1800);
    }
    sync.bumpData();
    await refreshConflicts();
  } catch (err) {
    ui.toast(err instanceof Error && err.message ? err.message : '处理失败，请稍后重试');
  } finally {
    resolving.value = false;
  }
}

async function ignoreConflict(): Promise<void> {
  const first = conflict.value;
  if (!first) return;
  try {
    await resolveConflictDetailed(first.id, 'dismiss');
    conflicts.value = conflicts.value.filter((c) => c.id !== first.id);
    sync.bumpData();
    ui.toast('已忽略', 1800);
  } catch {
    ui.toast('操作失败，请稍后重试');
  }
}

/**
 * 后台自动合并 / 另一端写入落地后：按「内容是否真的变了」静默换正文（不只看 updated_at）。
 * 阅读页没有未保存编辑要保护；对比抽屉开着时不换（避免 diff 两侧错位），关掉后再对齐。
 */
async function checkExternalChange(): Promise<void> {
  if (loading.value || loadError.value || compareOpen.value) return;
  const token = externalLatest.begin();
  const cur = id.value;
  if (!cur) return;
  try {
    const res = await notesApi.get(cur);
    if (!externalLatest.isLatest(token) || loading.value || loadError.value || compareOpen.value || id.value !== cur) return;
    const note = res.note;
    if (note.title === title.value && note.content === content.value) {
      // 内容一致：只对齐时间（合并后 updated_at 变了但正文恰好相同的情况也不闪）
      if (note.updated_at && note.updated_at !== updated.value) updated.value = note.updated_at;
      return;
    }
    const keepScroll = bodyEl.value?.scrollTop ?? 0;
    selHide();
    title.value = note.title;
    content.value = note.content;
    updated.value = note.updated_at ?? updated.value;
    await nextTick();
    // 保持阅读位置：合并进来的段落通常在同一处，别把读者弹回顶部
    if (bodyEl.value) bodyEl.value.scrollTop = keepScroll;
    ui.toast('已载入另一端的修改', 2000);
  } catch {
    /* 静默：外部对齐失败不影响阅读 */
  }
}

/* ------------------------------ 读取 ------------------------------ */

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
    if (loadLatest.isLatest(token)) {
      loading.value = false;
      void refreshConflicts();
    }
  }
}

/** 目标笔记所在目录：普通笔记取同级目录；目录型笔记（X/index.md）取 X 目录本身 */
function siblingDir(rel: string): string {
  if (/\/index\.md$/i.test(rel)) return rel.replace(/\/index\.md$/i, '');
  const at = rel.lastIndexOf('/');
  return at >= 0 ? rel.slice(0, at) : '';
}

const pendingWikilink = ref('');
const pendingWikilinkItems: SheetItem[] = [{ key: 'create', label: '新建笔记' }];

async function openWikilink(name: string): Promise<void> {
  let target = lookupTitle(titleIndex.value, name);
  if (target) {
    await router.push(`/m/note/${target}`);
    return;
  }
  // 先同步索引；取不到就明确失败，绝不把「无法确认」当成「不存在」去新建
  let fresh: Record<string, string>;
  try {
    fresh = await notesApi.titleIndex();
    titleIndex.value = fresh;
    indexReady.value = true;
  } catch {
    ui.toast('无法确认笔记是否存在，请稍后重试', 2400);
    return;
  }
  target = lookupTitle(fresh, name);
  if (target) {
    await router.push(`/m/note/${target}`);
    return;
  }
  // 真缺失：单击只弹确认，确认后才在当前目录新建
  pendingWikilink.value = name;
}

async function onPendingWikilink(key: string): Promise<void> {
  if (key !== 'create') return;
  const name = pendingWikilink.value;
  pendingWikilink.value = '';
  if (!name) return;
  try {
    const dir = siblingDir(decodeId(id.value));
    const res = await notesApi.create({ title: name, folder_id: dir ? encodeId(dir) : null });
    titleIndex.value = { ...titleIndex.value, [res.note.title]: res.note.id };
    await router.push(`/m/note/${res.note.id}`);
  } catch {
    ui.toast('创建失败，请稍后重试');
  }
}

function back(): void {
  goBack(router);
}

/** 系统返回 / 边缘侧滑：有弹层先关弹层（灯箱 → 对比 → 分享 → 更多），没有才退出阅读页 */
function onSystemBack(): void {
  if (pendingWikilink.value) {
    pendingWikilink.value = '';
    return;
  }
  if (lightboxOpen.value) {
    lightboxOpen.value = false;
    return;
  }
  if (compareOpen.value) {
    compareOpen.value = false;
    activeConflict.value = null;
    return;
  }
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
  { key: 'newChild', label: '新建子笔记' },
  { key: 'copy', label: '复制全文' },
  { key: 'delete', label: '删除这篇笔记', danger: true },
];

/** 新建子笔记：父笔记若从单文件静默升级为页面形态，先把阅读页路由同步到新 id */
async function createChildNote(): Promise<void> {
  try {
    const res = await notesApi.createChild(id.value);
    if (res.parent.upgraded && res.parent.id !== id.value) {
      await router.replace(`/m/note/${res.parent.id}`);
    }
    await router.push(`/m/edit/${res.note.id}?new=1`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建子笔记失败，请稍后重试');
  }
}

async function onMore(key: string): Promise<void> {
  moreOpen.value = false;
  if (key === 'newChild') {
    await createChildNote();
    return;
  }
  if (key === 'copy') {
    const ok = await copyNote(content.value);
    ui.toast(ok ? '已复制全文' : '复制失败，请检查剪贴板权限', 2200);
    return;
  }
  if (key === 'delete') {
    const rel = decodeId(id.value);
    void router.replace('/m');
    deleteWithUndo({
      paths: [rel],
      run: () => notesApi.remove(id.value),
      fail: '删除失败，条目已恢复',
      undo: () => restoreOrigins([rel]),
    });
  }
}

/* ------------------------------ 滚动联动 ------------------------------ */

function openEdit(): void {
  const body = bodyEl.value;
  const y = body?.scrollTop ?? 0;
  let anchor = '';
  let offset = 0;
  if (body && y > 0) {
    const bodyRect = body.getBoundingClientRect();
    const blocks = body.querySelectorAll('.md p, .md h1, .md h2, .md h3, .md h4, .md li, .md blockquote, .md pre, .md table');
    for (const el of blocks) {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= bodyRect.top + 4) continue;
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length >= 3) {
        anchor = text.slice(0, 36);
        offset = Math.round(rect.top - bodyRect.top);
      }
      break;
    }
  }
  saveEditScroll({ y, anchor, offset });
  void router.push(`/m/edit/${id.value}`);
}

function onBodyScroll(): void {
  if (selVisible.value) selHide();
  const el = bodyEl.value;
  if (!el) return;
  const y = el.scrollTop;
  const max = el.scrollHeight - el.clientHeight;
  if (y <= 8 || y >= max - 8) {
    barHidden.value = false;
  } else if (y > lastScrollTop + 6) {
    if (!barHidden.value) {
      barHidden.value = true;
      try {
        if (!localStorage.getItem('donote.mobile.barTapHint')) {
          localStorage.setItem('donote.mobile.barTapHint', '1');
          ui.toast('双击屏幕可重新显示编辑栏', 2600);
        }
      } catch {
        /* 忽略 */
      }
    }
  } else if (y < lastScrollTop - 6) {
    barHidden.value = false;
  }
  if (Math.abs(y - lastScrollTop) > 4) lastScrollTop = y;
}

/* ------------------------------ 图片灯箱 + 懒加载 ------------------------------ */

const lightboxOpen = ref(false);
const lightboxImages = ref<string[]>([]);
const lightboxIndex = ref(0);

function decorateImages(): void {
  const root = bodyEl.value;
  if (!root) return;
  root.querySelectorAll<HTMLImageElement>('.md img').forEach((img) => {
    if (img.loading !== 'lazy') img.loading = 'lazy';
    if (img.decoding !== 'async') img.decoding = 'async';
  });
}

let lastBarTap = 0;

function onReaderClick(event: MouseEvent): void {
  if (selectingText()) return;
  const target = event.target as HTMLElement | null;
  // 编辑栏自动隐藏后：双击正文空白/文字重新唤醒（避免单击误触；链接/按钮/图片不参与）
  if (barHidden.value && target && !target.closest('a,button,img')) {
    const now = performance.now();
    if (now - lastBarTap < 320) {
      lastBarTap = 0;
      barHidden.value = false;
      haptic(4);
      return;
    }
    lastBarTap = now;
  } else if (!barHidden.value) {
    lastBarTap = 0;
  }
  const img = target?.closest?.('img') as HTMLImageElement | null;
  if (!img || !img.closest('.md') || img.closest('a')) return;
  const root = bodyEl.value;
  if (!root) return;
  const imgs = [...root.querySelectorAll<HTMLImageElement>('.md img')];
  const srcs = imgs.map((el) => el.currentSrc || el.src).filter(Boolean);
  const at = imgs.indexOf(img);
  if (!srcs.length) return;
  lightboxImages.value = srcs;
  lightboxIndex.value = Math.max(0, Math.min(at, srcs.length - 1));
  lightboxOpen.value = true;
  selHide();
  haptic(4);
}

function selectingText(): boolean {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && sel.toString().trim().length > 0;
}

/* ------------------------------ 选中文字快捷条 ------------------------------ */

const selVisible = ref(false);
const selText = ref('');
const selPos = ref({ top: 0, left: 0 });
let selRaf = 0;

function selHide(): void {
  selVisible.value = false;
  selText.value = '';
}

function computeSelection(): void {
  if (
    loading.value ||
    loadError.value ||
    lightboxOpen.value ||
    compareOpen.value ||
    shareOpen.value ||
    moreOpen.value ||
    !bodyEl.value
  ) {
    selHide();
    return;
  }
  const sel = window.getSelection();
  const root = bodyEl.value;
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !root) {
    selHide();
    return;
  }
  const toEl = (node: Node | null): Element | null =>
    !node ? null : node.nodeType === 1 ? (node as Element) : node.parentElement;
  const anchorEl = toEl(sel.anchorNode);
  const focusEl = toEl(sel.focusNode);
  if (!anchorEl || !focusEl || !root.contains(anchorEl) || !root.contains(focusEl)) {
    selHide();
    return;
  }
  if (!anchorEl.closest('.md') || !focusEl.closest('.md')) {
    selHide();
    return;
  }
  const text = sel.toString().replace(/^\s+|\s+$/g, '');
  if (!text || text.length > 6000) {
    selHide();
    return;
  }
  let rect: DOMRect | null = null;
  try {
    const range = sel.getRangeAt(0);
    const rects = range.getClientRects();
    rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  } catch {
    selHide();
    return;
  }
  if (!rect || (!rect.width && !rect.height)) {
    selHide();
    return;
  }
  const vw = window.innerWidth;
  const top = rect.top > 96 ? rect.top - 52 : rect.bottom + 10;
  selPos.value = {
    top: Math.round(top),
    left: Math.round(Math.min(vw - 64, Math.max(64, rect.left + rect.width / 2))),
  };
  selText.value = text;
  selVisible.value = true;
}

function onSelectionChange(): void {
  if (selRaf) return;
  selRaf = requestAnimationFrame(() => {
    selRaf = 0;
    computeSelection();
  });
}

function hideSelectionBar(): void {
  if (selVisible.value) selHide();
}

async function copySelection(): Promise<void> {
  const text = selText.value;
  if (!text) return;
  const ok = await copyText(text);
  ui.toast(ok ? '已复制所选文字' : '复制失败，请检查剪贴板权限', 2000);
  if (ok) haptic(4);
  selHide();
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    /* 某些 WebView 不允许清选区，无妨 */
  }
}

/* ------------------------------ 双指缩放调整字号 ------------------------------ */

let pinchBase = 0;
let pinchApplied = false;

function touchGap(touches: TouchList): number {
  return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY) || 1;
}

function onFetchPinchStart(e: TouchEvent): void {
  if (e.touches.length === 2) {
    pinchBase = touchGap(e.touches);
    pinchApplied = false;
  }
}

function onFetchPinchMove(e: TouchEvent): void {
  if (e.touches.length !== 2 || pinchBase <= 0 || pinchApplied) return;
  const ratio = touchGap(e.touches) / pinchBase;
  if (ratio > 1.22) {
    pinchApplied = true;
    applyPinch(1);
  } else if (ratio < 0.8) {
    pinchApplied = true;
    applyPinch(-1);
  }
}

function onFetchPinchEnd(e: TouchEvent): void {
  if (e.touches.length < 2) pinchBase = 0;
}

function applyPinch(dir: 1 | -1): void {
  const res = stepReaderFont(dir);
  haptic(6);
  if (res.changed) ui.toast(`正文字号：${readerFontLabel(res.prefs.fontSize)}`, 1600);
  else ui.toast(dir > 0 ? '已是最大字号' : '已是最小字号', 1600);
}

// 同一路由换参（点 `[[…]]` 换了 id）组件会被复用，必须自己重新读
watch(id, () => {
  barHidden.value = false;
  lastScrollTop = 0;
  conflicts.value = [];
  compareOpen.value = false;
  activeConflict.value = null;
  lightboxOpen.value = false;
  selHide();
  void load();
  void loadIndex();
});

watch([shareOpen, moreOpen, lightboxOpen, compareOpen, pendingWikilink], ([share, more, lb, compare, pending]) => {
  setBackHandler(share || more || lb || compare || pending ? onSystemBack : null);
});

// 正文换上（首次/重试/采用对方版本）后给图片补上懒加载并刷新冲突提示
watch(
  () => [loading.value, content.value] as const,
  async () => {
    await nextTick();
    decorateImages();
  },
);

// 后台数据落地（冲突快照生成 / 远端写入 / 自动合并）时刷新提示并按内容对齐当前阅读页
watch(
  () => sync.dataVersion,
  () => {
    void refreshConflicts();
    void checkExternalChange();
  },
);
// 对比抽屉关掉后再对齐一次（打开期间不换正文）
watch(compareOpen, (open) => {
  if (!open) void checkExternalChange();
});

onMounted(() => {
  reloadReaderPrefs();
  void load();
  void loadIndex();
  document.addEventListener('selectionchange', onSelectionChange);
  window.addEventListener('resize', hideSelectionBar);
  const el = bodyEl.value;
  el?.addEventListener('touchstart', onFetchPinchStart, { passive: true });
  el?.addEventListener('touchmove', onFetchPinchMove, { passive: true });
  el?.addEventListener('touchend', onFetchPinchEnd, { passive: true });
  el?.addEventListener('touchcancel', onFetchPinchEnd, { passive: true });
  void nextTick(decorateImages);
  setBackHandler(onSystemBack);
});

onUnmounted(() => {
  clearBackHandler(onSystemBack);
  document.removeEventListener('selectionchange', onSelectionChange);
  window.removeEventListener('resize', hideSelectionBar);
  const el = bodyEl.value;
  el?.removeEventListener('touchstart', onFetchPinchStart);
  el?.removeEventListener('touchmove', onFetchPinchMove);
  el?.removeEventListener('touchend', onFetchPinchEnd);
  el?.removeEventListener('touchcancel', onFetchPinchEnd);
  if (selRaf) cancelAnimationFrame(selRaf);
});
</script>

<template>
  <div class="m-reader" :style="readerVars">
    <header class="m-bar">
      <button type="button" class="m-back" aria-label="返回" @click="back">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
          <path d="M14.5 5.5 8 12l6.5 6.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <span class="crumb">{{ title || '笔记' }}</span>
    </header>

    <div ref="bodyEl" class="m-body is-flush" @scroll.passive="onBodyScroll" @click="onReaderClick">
      <!-- 另一端修改过：细圆角内联提示条（不弹窗、不打断阅读；点「查看」才打开对比抽屉） -->
      <div v-if="conflict && !loading && !loadError" class="m-conflict-bar" role="status" data-conflict-id="">
        <MIcon name="cloud" :size="18" class="m-conflict-ico" />
        <span class="m-conflict-txt">发现另一端的修改</span>
        <button type="button" class="m-conflict-btn m-conflict-view" @click="openCompare">查看</button>
        <button type="button" class="m-conflict-btn is-quiet m-conflict-ignore" @click="ignoreConflict">忽略</button>
      </div>
      <div v-if="loading && !loadError" class="m-skel m-skel-reader" aria-label="正在打开">
        <span class="sk-block m-skel-title lg" style="width: 62%" />
        <span class="sk-block m-skel-meta" style="width: 34%" />
        <span v-for="n in 6" :key="n" class="sk-block m-skel-line" :style="{ width: `${n % 3 === 0 ? 70 : 94}%` }" />
      </div>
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
          :index-ready="indexReady"
          empty="这篇还没有内容，点右上角「编辑」写点什么。"
          @open-wikilink="openWikilink"
        />
      </article>
    </div>

    <div v-if="!loadError" class="m-reader-bar" :class="{ 'is-hidden': barHidden }">
      <button type="button" class="bar-btn is-primary" @click="shareOpen = true">
        <MIcon name="share" :size="20" />
        <span>分享</span>
      </button>
      <button type="button" class="bar-btn" @click="openEdit">
        <MIcon name="edit" :size="20" />
        <span>编辑</span>
      </button>
      <button type="button" class="bar-btn" aria-label="更多" @click="moreOpen = true">
        <MIcon name="more" :size="20" />
        <span>更多</span>
      </button>
    </div>

    <!-- 选中文字快捷条（阅读页）：复制选区 -->
    <div
      v-if="selVisible"
      class="m-sel-bar"
      :style="{ top: selPos.top + 'px', left: selPos.left + 'px' }"
      role="toolbar"
      aria-label="选中文字操作"
      @mousedown.prevent
      @touchstart.stop
    >
      <button type="button" class="m-sel-btn" aria-label="复制所选文字" @click="copySelection">
        <MIcon name="copy" :size="16" />
        <span>复制</span>
      </button>
    </div>

    <MSheet :open="moreOpen" title="更多" :items="moreItems" @pick="onMore" @close="moreOpen = false" />
    <MSheet
      :open="!!pendingWikilink"
      :title="`未找到「${pendingWikilink}」`"
      note="标题索引里没有这篇笔记。要在当前笔记所在目录新建吗？"
      :items="pendingWikilinkItems"
      @pick="onPendingWikilink"
      @close="pendingWikilink = ''"
    />
    <MSharePanel
      :open="shareOpen"
      :note-id="id"
      :title="title"
      :content="content"
      @close="shareOpen = false"
    />
    <MConflictSheet
      :open="compareOpen"
      :snapshot="activeConflict"
      :current-title="title"
      :current-content="content"
      :busy="resolving"
      @close="closeCompare"
      @resolve="resolveActive"
    />
    <MImageViewer
      :open="lightboxOpen"
      :images="lightboxImages"
      :index="lightboxIndex"
      :alt="title"
      @update:index="lightboxIndex = $event"
      @close="lightboxOpen = false"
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
  border-radius: var(--r-md, 16px);
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  background: var(--m-card);
  transition:
    transform var(--m-dur-1) var(--m-ease-spring),
    background-color var(--m-dur-1) var(--m-ease-out);
}
.m-reader-bar {
  transition:
    transform var(--m-dur-2) var(--m-ease-out),
    opacity var(--m-dur-2) var(--m-ease-out);
}
.m-reader-bar.is-hidden {
  transform: translateY(110%);
  opacity: 0;
  pointer-events: none;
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
  font-size: calc(27px * var(--reader-font-scale, 1));
  line-height: 1.3;
  font-weight: 700;
  letter-spacing: 0.2px;
  font-family: var(--reader-font-family, inherit);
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
  font-size: calc((var(--doc-font-size, 16px) + 1.5px) * var(--reader-font-scale, 1));
  line-height: var(--reader-line-height, 1.82);
  font-family: var(--reader-font-family, inherit);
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
  border-radius: var(--r-md, 16px);
}

.sheet :deep(.md pre) {
  /* 手机上代码块要能横滑，不能把版心撑破；代码始终等宽字体，不随正文字体变 */
  overflow-x: auto;
  font-size: calc(14px * var(--reader-font-scale, 1));
  font-family: var(--font-mono, ui-monospace, monospace);
}

</style>
