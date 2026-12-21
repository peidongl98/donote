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
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { DavError, decodeId, encodeId, notesApi } from '@/storage/notes';
import { lookupTitle } from '@/utils/note-title';
import { createLatest } from '@/utils/latest';
import { useUiStore } from '@/stores/ui';
import { useSyncStore } from '@/stores/sync';
import { pickImage } from '@/services/pick-image';
import { uploadAttachment } from '@/services/attachments';
import { copyText } from '@/services/share-note';
import {
  getConflict,
  listConflicts,
  type ConflictDetail,
  type ConflictResolveAction,
  type ConflictSnapshot,
} from '@/services/conflicts';
import { resolveConflictDetailed } from './conflict-resolve';
import { mergeNoteContent } from './merge-content';
import NoteEditor from '@/components/editor/NoteEditor.vue';
import { clearBackHandler, goBack, setBackHandler } from './back';
import { haptic } from './haptic';
import { takeEditScroll } from './edit-scroll';
import { nativeIme, syncNativeIme } from './keyboard';
import { readerVars, reloadReaderPrefs } from './reader-prefs';
import {
  addColAfter,
  addRowAfter,
  insertHr,
  insertMath,
  insertTable,
  insertWikilink,
  redo,
  removeCol,
  removeRow,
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
import MSharePanel from './MSharePanel.vue';
import MImageViewer from './MImageViewer.vue';
import MConflictSheet from './MConflictSheet.vue';
import MIcon from './MIcon.vue';
import MOffline from './MOffline.vue';
import { isOfflineError } from './offline';
import { deleteWithUndo, restoreOrigins } from './undo';

const route = useRoute();
const router = useRouter();
const ui = useUiStore();

/**
 * 当前这篇的 id。改名时文件会换路径：先改这里再 replace 路由，
 * 这样路由 watcher 认得出「这是自己改名」，不会当成换了一篇重新读。
 */
const noteId = ref(String(route.params.id ?? ''));
const title = ref('');
const content = ref('');
const mode = ref<'wysiwyg' | 'source'>('wysiwyg');
const titleIndex = ref<Record<string, string>>({});
const status = ref<'idle' | 'saving' | 'saved'>('idle');
const loading = ref(true);
/** 打开失败的原因：offline = 本机没副本且连不上；other = 其他错误 */
const loadError = ref<'' | 'offline' | 'other'>('');
/** 这篇是不是刚从「新建」进来（路由带 ?new=1）：没动过的默认空草稿退出时不保存 */
const freshDraft = ref(route.query.new === '1');

const editorRef = ref<InstanceType<typeof NoteEditor> | null>(null);
const commands = computed(() => editorRef.value?.state);

const ed = (): Editor | null => editorRef.value?.getEditor() ?? null;

const sync = useSyncStore();
const bodyEl = ref<HTMLElement | null>(null);

/* 冲突快照（无感提示 + 对比抽屉） */
const conflicts = ref<ConflictSnapshot[]>([]);
const conflict = computed(() => conflicts.value[0] ?? null);
const compareOpen = ref(false);
const activeConflict = ref<ConflictDetail | null>(null);
const resolving = ref(false);

/* 图片灯箱 */
const lightboxOpen = ref(false);
const lightboxImages = ref<string[]>([]);
const lightboxIndex = ref(0);

/* 阅读页 → 编辑页：首屏位置恢复（编辑器排版异步时等内容就绪；按顶部同一块正文对齐，失败退回像素） */
const restoringScroll = ref(false);
let restoreRaf = 0;
let restoreDeadline = 0;

function stopRestoreScroll(keepY = 0): void {
  if (restoreRaf) {
    cancelAnimationFrame(restoreRaf);
    restoreRaf = 0;
  }
  if (keepY > 0 && bodyEl.value) bodyEl.value.scrollTop = keepY;
  restoringScroll.value = false;
}

function restoreEditScroll(pos: ReturnType<typeof takeEditScroll>): void {
  if (pos.y <= 0) return;
  restoringScroll.value = true;
  restoreDeadline = performance.now() + 3500;
  let stable = 0;
  const tick = (): void => {
    const el = bodyEl.value;
    if (!el) {
      if (performance.now() < restoreDeadline) restoreRaf = requestAnimationFrame(tick);
      else stopRestoreScroll();
      return;
    }
    const bodyRect = el.getBoundingClientRect();
    let target = -1;
    if (pos.anchor) {
      const blocks = el.querySelectorAll('.ProseMirror p, .ProseMirror h1, .ProseMirror h2, .ProseMirror h3, .ProseMirror h4, .ProseMirror li, .ProseMirror blockquote, .ProseMirror pre, .ProseMirror table');
      for (const block of blocks) {
        const text = (block.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        if (text.startsWith(pos.anchor) || (pos.anchor.length >= 12 && text.includes(pos.anchor.slice(0, 12)))) {
          const rect = block.getBoundingClientRect();
          target = Math.max(0, Math.round(el.scrollTop + (rect.top - bodyRect.top) - pos.offset));
          break;
        }
      }
    }
    if (target < 0) target = pos.y;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (max >= Math.min(target, pos.y) - 2) {
      if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target;
      if (Math.abs(el.scrollTop - target) <= 2) stable += 1;
      else stable = 0;
    } else {
      stable = 0;
    }
    if (stable >= 2) {
      stopRestoreScroll();
      return;
    }
    if (performance.now() < restoreDeadline) restoreRaf = requestAnimationFrame(tick);
    else stopRestoreScroll(pos.y);
  };
  restoreRaf = requestAnimationFrame(tick);
}

/* 外部合并 / 重载：编辑器不 watch modelValue，外部换正文时用 key 重建编辑器 */
const editorEpoch = ref(0);
const externalPending = ref(false);
const externalCheckLatest = createLatest();
/** 编辑器当前文本所基于的、已落盘的版本（三路合并的共同基线） */
let baseContent = '';
let baseTitle = '';
/** 最近一次读到的本地副本（后台自动合并后的版本）；保存前用它做三路合并，避免触发额外远端校验 */
let knownStored = { title: '', content: '' };
let lastInputAt = 0;
let mergeHintShown = false;
let externalTimer: ReturnType<typeof setTimeout> | null = null;

/* ------------------------------ 读取 ------------------------------ */

const indexLatest = createLatest();
async function loadIndex(): Promise<void> {
  const token = indexLatest.begin();
  try {
    const index = await notesApi.titleIndex();
    if (indexLatest.isLatest(token)) titleIndex.value = index;
  } catch {
    /* 失败时保留上一次索引，不能把全部链接误判成红色缺失 */
  }
}

const loadLatest = createLatest();
/**
 * @param keepPlaceholder 重试时保留占位（按钮显示「正在重试…」），不要在请求途中闪回空白编辑器
 */
async function load(keepPlaceholder = false): Promise<void> {
  const token = loadLatest.begin();
  if (!keepPlaceholder) loadError.value = '';
  loading.value = true;
  try {
    const res = await notesApi.get(noteId.value);
    // 换篇只认最后一次：旧篇的慢响应不许写进刚打开的新篇（写进去会被当成新篇内容存掉）
    if (!loadLatest.isLatest(token)) return;
    title.value = res.note.title;
    content.value = res.note.content;
    baseContent = res.note.content;
    baseTitle = res.note.title;
    knownStored = { title: res.note.title, content: res.note.content };
    lastInputAt = 0;
    mergeHintShown = false;
    externalPending.value = false;
    if (externalTimer) {
      clearTimeout(externalTimer);
      externalTimer = null;
    }
    loadError.value = '';
  } catch (err) {
    if (!loadLatest.isLatest(token)) return;
    title.value = '';
    content.value = '';
    baseContent = '';
    baseTitle = '';
    knownStored = { title: '', content: '' };
    dirty = false;
    externalPending.value = false;
    loadError.value = isOfflineError(err) ? 'offline' : 'other';
  } finally {
    if (loadLatest.isLatest(token)) {
      // 从阅读页点「编辑」进来：先挂隐藏类再显示正文，等编辑器撑开后恢复位置（避免闪回顶部）
      let restorePos: ReturnType<typeof takeEditScroll> | null = null;
      if (!loadError.value) {
        const pos = takeEditScroll();
        if (pos.y > 0) {
          restoringScroll.value = true;
          restorePos = pos;
        }
      }
      loading.value = false;
      void refreshConflicts();
      if (restorePos) {
        const pos = restorePos;
        void nextTick(() => restoreEditScroll(pos));
      }
    }
  }
  if (!loadError.value) void loadIndex();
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
  const sentTitleInput = title.value;
  const localSnapshot = content.value;
  const localTitle = title.value.trim() || '无标题笔记';
  const baseSnap = baseContent;
  const baseTitleSnap = baseTitle;
  let sendTitle = localTitle;
  let sendContent = localSnapshot;
  let mergedRemote = false;
  try {
    /*
     * 保存前对齐最近一次读到的本地副本（checkExternalEdit 在 dataVersion 变化时更新 knownStored，
     * 后台自动合并进来的对方段落就在里面）：若副本已不是我们编辑所基于的基线，就做一次三路合并。
     * 这里不再调用 notesApi.get —— 那会顺带触发后台指纹校验，恰好撞上尚未处理的远端新版时
     * 会把副本换成远端版并改写 etag，反而让这次整篇 update 误判「云端没变」而盖掉对方段落。
     */
    if (knownStored.title && knownStored.title !== baseTitleSnap && localTitle === baseTitleSnap) {
      sendTitle = knownStored.title;
    }
    if (knownStored.content && knownStored.content !== baseSnap && knownStored.content !== localSnapshot) {
      const merged = mergeNoteContent(baseSnap, localSnapshot, knownStored.content);
      if (merged.clean && merged.text !== localSnapshot) {
        sendContent = merged.text;
        mergedRemote = true;
      }
    }
    const res = await notesApi.update(noteId.value, { title: sendTitle, content: sendContent });
    knownStored = { title: sendTitle, content: sendContent };
    /*
     * 编辑器里显示的仍是 localSnapshot：基线保持它，后续再输入时三路合并以它为共同祖先，
     * 不会把刚合并进来的对方段落当成「本地删掉了」；空闲后由 applyExternalEdit 把合并版载入。
     */
    baseContent = mergedRemote ? localSnapshot : sendContent;
    baseTitle = sendTitle;
    mergeHintShown = false;
    if (res.note) {
      // 文件名非法字符被替换 / 查重补了后缀：输入框显示落盘的最终标题
      if (title.value === sentTitleInput && res.note.title !== title.value) title.value = res.note.title;
      // 改标题会连带改文件名（也就是路由 id），不跟上就会继续往旧路径写
      if (res.note.id !== noteId.value) {
        noteId.value = res.note.id;
        await router.replace(`/m/edit/${res.note.id}`);
      }
      if (res.note.title !== sendTitle) void loadIndex();
    }
    status.value = 'saved';
    externalPending.value = false;
    // 把已合并 / 另一端的新版载入编辑器（若其间又输入了，等下一次空闲或下一次保存再合并）
    scheduleExternalCheck(mergedRemote ? 420 : 280);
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

/* ------------------------------ 外部合并 / 重载（不打断输入） ------------------------------ */

function scheduleExternalCheck(delay = 0): void {
  if (removed || loading.value || loadError.value) return;
  if (externalTimer) clearTimeout(externalTimer);
  externalTimer = setTimeout(() => {
    externalTimer = null;
    void checkExternalEdit();
  }, Math.max(0, delay));
}

/** 空闲时静默载入外部新版：换 key 重建编辑器（NoteEditor 有意不 watch modelValue），不闪骨架 */
async function applyExternalEdit(next: { title: string; content: string }): Promise<void> {
  if (loading.value || loadError.value || saving || pending || dirty || timer !== null) return;
  if (next.title === title.value && next.content === content.value) {
    baseContent = next.content;
    baseTitle = next.title;
    return;
  }
  title.value = next.title;
  content.value = next.content;
  baseContent = next.content;
  baseTitle = next.title;
  knownStored = { title: next.title, content: next.content };
  lastInputAt = 0;
  mergeHintShown = false;
  externalPending.value = false;
  editorEpoch.value += 1;
  status.value = 'saved';
  await nextTick();
  ui.toast('已载入另一端的修改', 2000);
}

async function checkExternalEdit(): Promise<void> {
  if (removed || loading.value || loadError.value) return;
  const token = externalCheckLatest.begin();
  const cur = noteId.value;
  if (!cur) return;
  let latest: { title: string; content: string };
  try {
    const res = await notesApi.get(cur);
    latest = { title: res.note.title, content: res.note.content };
  } catch {
    return;
  }
  if (!externalCheckLatest.isLatest(token) || removed || loading.value || loadError.value || noteId.value !== cur) return;
  // 无论是否要刷新界面，都把最新本地副本记下来供下次保存前三路合并用（合并在进行中时立刻可得）
  knownStored = { title: latest.title, content: latest.content };
  if (latest.title === title.value && latest.content === content.value) {
    baseContent = latest.content;
    baseTitle = latest.title;
    externalPending.value = false;
    return;
  }
  const busyEditing = dirty || saving || pending || timer !== null;
  if (busyEditing) {
    // 正在输入 / 有未保存改动：不打断。提示一次，保存时由 flush 三路合并保留对方段落
    externalPending.value = true;
    if (!mergeHintShown) {
      mergeHintShown = true;
      ui.toast('另一端的修改已合并，保存时会一并保留', 2200);
    }
    return;
  }
  // 刚停下输入的一小段宽限：避免用户马上继续打字时被重建编辑器/挪光标打断
  const idleFor = Date.now() - lastInputAt;
  if (idleFor < 1400) {
    externalPending.value = true;
    scheduleExternalCheck(1400 - idleFor + 60);
    return;
  }
  await applyExternalEdit(latest);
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
  if (!loading.value && !loadError.value) {
    lastInputAt = Date.now();
    if (mergeHintShown) mergeHintShown = false; // 继续输入后允许下一次再提示
    schedule();
  }
}

function editContent(next: string): void {
  content.value = next;
  if (!loading.value && !loadError.value) {
    lastInputAt = Date.now();
    if (mergeHintShown) mergeHintShown = false;
    schedule();
  }
}

/* ------------------------------ 键盘让位 ------------------------------ */

/**
 * 鸿蒙/安卓的软键盘默认盖在页面上而不是压缩视口，底部工具条会被埋掉。
 * 两个键盘高度来源取大者：
 *   - visualViewport 的高度差（鸿蒙 ArkWeb / 浏览器，vv 会缩）；
 *   - 安卓壳原生 IME 高度（Tauri WebView 弹键盘时 vv 不缩，靠 MainActivity 推/拉，见 keyboard.ts）。
 */
const kb = ref(0);

function onViewport(): void {
  const vv = window.visualViewport;
  const vvKb = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
  kb.value = Math.max(vvKb, nativeIme.value);
}

watch(nativeIme, () => onViewport());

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
      const { url } = await uploadAttachment(decodeId(noteId.value), picked.name, picked.data);
      await editorRef.value?.placeImage(url, picked.name.replace(/\.[^.]+$/, '') || '图片');
    } catch {
      ui.toast('图片没插进去');
    }
  })();
}

const more = ref(false);
const shareOpen = ref(false);
const shareTitle = ref('');
const shareContent = ref('');
const moreItems = computed<SheetItem[]>(() => [
  { key: 'newChild', label: '新建子笔记' },
  { key: 'undo', label: '撤销' },
  { key: 'redo', label: '重做' },
  { key: 'hr', label: '分割线' },
  { key: 'code', label: '代码块' },
  { key: 'table', label: '插入表格' },
  { key: 'math', label: '插入公式' },
  { key: 'link', label: '链接到笔记' },
  { key: 'share', label: '分享与导出' },
  { key: mode.value === 'wysiwyg' ? 'source' : 'wysiwyg', label: mode.value === 'wysiwyg' ? '切到源码模式' : '切回所见即所得' },
  { key: 'delete', label: '删除这篇笔记', danger: true },
]);

/** 新建子笔记：先落盘当前笔记；父笔记若升级成页面形态，先同步父路由 id 再进新子笔记 */
async function createChildNote(): Promise<void> {
  await flush();
  try {
    const parentId = noteId.value;
    const res = await notesApi.createChild(parentId);
    if (res.parent.upgraded && res.parent.id !== noteId.value) {
      noteId.value = res.parent.id;
      await router.replace(`/m/edit/${res.parent.id}`);
    }
    await router.push(`/m/edit/${res.note.id}?new=1`);
  } catch (err) {
    ui.toast(err instanceof DavError ? err.message : '新建子笔记失败，稍后再试');
  }
}

async function onMore(key: string): Promise<void> {
  more.value = false;
  const editor = ed();
  if (key === 'newChild') {
    await createChildNote();
  } else if (key === 'undo') undo(editor);
  else if (key === 'redo') redo(editor);
  else if (key === 'hr') insertHr(editor);
  else if (key === 'code') toggleCodeBlock(editor, commands.value?.codeBlock ?? false);
  else if (key === 'table') insertTable(editor);
  else if (key === 'math') insertMath(editor);
  else if (key === 'link') insertWikilink(editor, '');
  else if (key === 'share') {
    await flush();
    shareTitle.value = title.value.trim() || '无标题笔记';
    shareContent.value = content.value;
    shareOpen.value = true;
  }
  else if (key === 'source') mode.value = 'source';
  else if (key === 'wysiwyg') mode.value = 'wysiwyg';
  else if (key === 'delete') {
    removed = true;
    dirty = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const rel = decodeId(noteId.value);
    const targetId = noteId.value;
    void router.replace('/m');
    deleteWithUndo({
      paths: [rel],
      run: () => notesApi.remove(targetId),
      fail: '删除失败，条目已恢复',
      undo: () => restoreOrigins([rel]),
    });
  }
}

/* ------------------------------ 笔记链接 ------------------------------ */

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
    await router.push(`/m/edit/${target}`);
    return;
  }
  let fresh: Record<string, string>;
  try {
    fresh = await notesApi.titleIndex();
    titleIndex.value = fresh;
  } catch {
    ui.toast('无法确认笔记是否存在，请稍后重试', 2400);
    return;
  }
  target = lookupTitle(fresh, name);
  if (target) {
    await router.push(`/m/edit/${target}`);
    return;
  }
  pendingWikilink.value = name;
}

async function onPendingWikilink(key: string): Promise<void> {
  if (key !== 'create') return;
  const name = pendingWikilink.value;
  pendingWikilink.value = '';
  if (!name) return;
  try {
    const dir = siblingDir(decodeId(noteId.value));
    const res = await notesApi.create({ title: name, folder_id: dir ? encodeId(dir) : null });
    titleIndex.value = { ...titleIndex.value, [res.note.title]: res.note.id };
    await router.push(`/m/edit/${res.note.id}`);
  } catch {
    ui.toast('创建失败');
  }
}

async function createNote(name: string): Promise<void> {
  if (lookupTitle(titleIndex.value, name)) return;
  try {
    const fresh = await notesApi.titleIndex();
    titleIndex.value = fresh;
    if (lookupTitle(fresh, name)) return;
    const dir = siblingDir(decodeId(noteId.value));
    const res = await notesApi.create({ title: name, folder_id: dir ? encodeId(dir) : null });
    titleIndex.value = { ...titleIndex.value, [res.note.title]: res.note.id };
  } catch {
    /* 建不出来时正文里的 [[…]] 仍然有效，下次能再点 */
  }
}

/* ------------------------------ 冲突：提示条 + 对比抽屉 ------------------------------ */

const conflictLatest = createLatest();
async function refreshConflicts(): Promise<void> {
  const token = conflictLatest.begin();
  const cur = noteId.value;
  if (!cur) return;
  const list = await listConflicts(cur);
  if (!conflictLatest.isLatest(token)) return;
  conflicts.value = list.filter((c) => !c.note_id || c.note_id === cur);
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
    if (action === 'keep-local') {
      // 保留我的：先把当前编辑落盘，再让数据层按本地为准解决
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await flush();
    } else if (action === 'adopt-remote') {
      // 采用对方：本地还没保存的改动作废，解决后重新读入正文
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      dirty = false;
      status.value = 'idle';
    }
    // 数据层在 adopt-remote 时返回解决后的 note id（对方标题不同会改名换 id）
    const outcome = await resolveConflictDetailed(snap.id, action);
    compareOpen.value = false;
    activeConflict.value = null;
    haptic(8);
    if (action === 'adopt-remote') {
      const nextId = outcome.noteId;
      if (nextId && nextId !== noteId.value) {
        // 先同步 noteId 再 replace：路由 watcher 见 id 相同不会把刚读的新篇当换篇；随后自己 load
        noteId.value = nextId;
        await router.replace(`/m/edit/${nextId}`);
      }
      await load();
      ui.toast('已采用另一端的版本');
    } else if (action === 'keep-local') {
      await load();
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

/* ------------------------------ 图片灯箱 + 懒加载 ------------------------------ */

let imgRaf = 0;
let imgObserver: MutationObserver | null = null;

function decorateEditImages(): void {
  const root = bodyEl.value;
  if (!root) return;
  root.querySelectorAll<HTMLImageElement>('.ProseMirror img').forEach((img) => {
    if (img.loading !== 'lazy') img.loading = 'lazy';
    if (img.decoding !== 'async') img.decoding = 'async';
  });
}

function scheduleDecorate(): void {
  if (imgRaf) return;
  imgRaf = requestAnimationFrame(() => {
    imgRaf = 0;
    decorateEditImages();
  });
}

/** 编辑区里点图片 → 灯箱（capture 阶段拦下，不让 ProseMirror 选中图片节点） */
function onEditClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  const img = target?.closest?.('img') as HTMLImageElement | null;
  if (!img || !img.closest('.ProseMirror') || img.classList.contains('ProseMirror-separator')) return;
  event.preventDefault();
  event.stopPropagation();
  const root = bodyEl.value;
  if (!root) return;
  // ProseMirror 会在图片旁插 1px 的 ProseMirror-separator 占位图，不算正文图片
  const imgs = [...root.querySelectorAll<HTMLImageElement>('.ProseMirror img')].filter(
    (el) => !el.classList.contains('ProseMirror-separator'),
  );
  const srcs = imgs.map((el) => el.currentSrc || el.src).filter(Boolean);
  const at = imgs.indexOf(img);
  if (!srcs.length || at < 0) return;
  lightboxImages.value = srcs;
  lightboxIndex.value = Math.max(0, Math.min(at, srcs.length - 1));
  lightboxOpen.value = true;
  haptic(4);
}

/* ------------------------------ 表格 / 代码块快捷工具条 ------------------------------ */

interface CtxTool {
  key: string;
  label: string;
  run: () => void;
}

async function copyBlockCode(): Promise<void> {
  const el = document.querySelector('.m-edit .ProseMirror');
  if (!el) return;
  let node: Node | null = window.getSelection()?.anchorNode ?? null;
  let pre: HTMLElement | null = null;
  while (node && node !== el) {
    if (node.nodeType === 1 && (node as Element).tagName === 'PRE') {
      pre = node as HTMLElement;
      break;
    }
    node = node.parentNode;
  }
  if (!pre) {
    const anchorEl = node && node.nodeType === 1 ? (node as Element) : (node as Node | null)?.parentElement ?? null;
    pre = (anchorEl?.closest?.('pre') as HTMLElement | null) ?? el.querySelector('pre');
  }
  const code = (pre?.innerText ?? '').replace(/\n$/, '');
  if (!code.trim()) {
    ui.toast('没有可复制的代码');
    return;
  }
  const ok = await copyText(code);
  ui.toast(ok ? '已复制代码' : '复制失败，请检查剪贴板权限', 2000);
  if (ok) haptic(4);
}

function doRemoveRow(): void {
  const res = removeRow(ed());
  if (res === 'header') ui.toast('表头行不能删除');
  else if (res === 'last') ui.toast('至少保留一行正文');
  else if (res === 'none') ui.toast('光标不在表格里');
}

function doRemoveCol(): void {
  const res = removeCol(ed());
  if (res === 'last') ui.toast('至少保留一列');
  else if (res === 'none') ui.toast('光标不在表格里');
}

const ctxTools = computed<CtxTool[]>(() => {
  if (loading.value || loadError.value) return [];
  const snap = commands.value;
  if (!snap) return [];
  if (snap.inTable) {
    return [
      { key: 'addRow', label: '加行', run: () => addRowAfter(ed()) },
      { key: 'addCol', label: '加列', run: () => addColAfter(ed()) },
      { key: 'delRow', label: '删行', run: doRemoveRow },
      { key: 'delCol', label: '删列', run: doRemoveCol },
    ];
  }
  if (snap.codeBlock) {
    return [{ key: 'copyCode', label: '复制代码', run: () => void copyBlockCode() }];
  }
  return [];
});

/* ------------------------------ 生命周期 ------------------------------ */

/** 默认标题（未命名 / 未命名 2 / 无标题笔记）且正文为空：新建后什么都没写 */
function isFreshBlank(): boolean {
  if (!freshDraft.value || loading.value || loadError.value) return false;
  return /^(未命名|无标题笔记)( \d+)?$/.test(title.value.trim()) && !content.value.trim();
}

/** 不保存这次新建：直接从本地与云端丢弃（不进回收站） */
async function discardFresh(): Promise<void> {
  dirty = false;
  status.value = 'idle';
  try {
    await notesApi.discardDraft(noteId.value);
  } catch {
    /* 丢弃失败不拦着退出 */
  }
}

async function back(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (isFreshBlank()) await discardFresh();
  else await flush();
  goBack(router);
}

/** 系统返回 / 边缘侧滑：先关弹层（分享 / 更多），没有弹层才落盘并退出编辑页 */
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
  if (more.value) {
    more.value = false;
    return;
  }
  void back();
}

// 同一路由换参（点了 `[[…]]` 跳到另一篇）组件会被复用，必须自己先落盘旧稿再读新篇
watch(
  () => (route.name === 'm-edit' ? String(route.params.id ?? '') : ''),
  async (next) => {
    if (!next || next === noteId.value) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (isFreshBlank()) await discardFresh();
    else await flush();
    noteId.value = next;
    freshDraft.value = route.query.new === '1';
    dirty = false;
    status.value = 'idle';
    title.value = '';
    content.value = '';
    loadError.value = '';
    conflicts.value = [];
    compareOpen.value = false;
    activeConflict.value = null;
    lightboxOpen.value = false;
    stopRestoreScroll();
    pendingWikilink.value = '';
    externalPending.value = false;
    mergeHintShown = false;
    if (externalTimer) {
      clearTimeout(externalTimer);
      externalTimer = null;
    }
    await load();
  },
);

// 后台数据落地（冲突快照生成 / 远端写入 / 自动合并）时刷新提示条并检查编辑器是否要跟上新版
watch(
  () => sync.dataVersion,
  () => {
    void refreshConflicts();
    // 立即起读：让 knownStored 尽快拿到后台刚合并完的副本（保存前的三路合并依赖它）
    void checkExternalEdit();
  },
);
// 对比抽屉关掉后再对齐一次（打开期间不打断）
watch(compareOpen, (open) => {
  if (!open) void checkExternalEdit();
});

// 正文换入 / 编辑器挂载后给图片补上懒加载；编辑期间新增的图片由 MutationObserver 补
watch(
  () => [loading.value, content.value] as const,
  async () => {
    await nextTick();
    decorateEditImages();
  },
);

onMounted(() => {
  reloadReaderPrefs();
  void load();
  setBackHandler(onSystemBack);
  syncNativeIme();
  onViewport();
  window.visualViewport?.addEventListener('resize', onViewport);
  window.visualViewport?.addEventListener('scroll', onViewport);
  void nextTick(decorateEditImages);
  if (bodyEl.value && typeof MutationObserver !== 'undefined') {
    imgObserver = new MutationObserver(scheduleDecorate);
    imgObserver.observe(bodyEl.value, { childList: true, subtree: true });
  }
});

onBeforeUnmount(() => {
  stopRestoreScroll();
  clearBackHandler(onSystemBack);
  window.visualViewport?.removeEventListener('resize', onViewport);
  window.visualViewport?.removeEventListener('scroll', onViewport);
  imgObserver?.disconnect();
  imgObserver = null;
  if (imgRaf) {
    cancelAnimationFrame(imgRaf);
    imgRaf = 0;
  }
  if (externalTimer) {
    clearTimeout(externalTimer);
    externalTimer = null;
  }
  if (timer) {
    clearTimeout(timer);
    void flush();
  }
});
</script>

<template>
  <div class="m-edit" :style="[{ '--kb': `${kb}px` }, readerVars]">
    <header class="m-bar">
      <button type="button" class="m-back" aria-label="返回" @click="back">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
          <path d="M14.5 5.5 8 12l6.5 6.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <span class="state">
        {{ status === 'saving' ? '保存中…' : status === 'saved' ? '已保存' : '' }}
      </span>
      <button type="button" class="m-action" @click="back">{{ loadError ? '返回' : '完成' }}</button>
    </header>

    <div ref="bodyEl" class="m-body is-flush" :class="{ 'is-restoring-scroll': restoringScroll }" @click.capture="onEditClick">
      <!-- 另一端修改过：细圆角内联提示条（不弹窗、不打断编辑；点「查看」才打开对比抽屉） -->
      <div v-if="conflict && !loading && !loadError" class="m-conflict-bar" role="status" data-conflict-id="">
        <MIcon name="cloud" :size="18" class="m-conflict-ico" />
        <span class="m-conflict-txt">发现另一端的修改</span>
        <button type="button" class="m-conflict-btn m-conflict-view" @click="openCompare">查看</button>
        <button type="button" class="m-conflict-btn is-quiet m-conflict-ignore" @click="ignoreConflict">忽略</button>
      </div>
      <div v-if="loading && !loadError" class="m-skel m-skel-editor" aria-label="正在打开">
        <span class="sk-block m-skel-title lg" style="width: 54%" />
        <span v-for="n in 5" :key="n" class="sk-block m-skel-line" :style="{ width: `${n % 3 === 0 ? 72 : 94}%` }" />
      </div>
      <MOffline
        v-else-if="loadError"
        :title="loadError === 'offline' ? '离线时打不开这篇笔记' : '这篇笔记打不开'"
        :description="
          loadError === 'offline'
            ? '这篇笔记还没有下载到本机，连上网络后点「重试」就能继续编辑。'
            : '可能已被删除或移动，返回列表看看其它笔记。'
        "
        :retrying="loading"
        @retry="load(true)"
        @back="back"
      />
      <template v-else>
        <!-- 另一端改动已自动合并：正在输入时不打断，保存时会一并保留，空闲后自动载入 -->
        <div v-if="externalPending" class="m-merge-bar" role="status">
          <MIcon name="restore" :size="16" />
          <span>另一端的修改已合并，保存时会一并保留</span>
        </div>
        <input :value="title" class="m-title" placeholder="无标题笔记" aria-label="笔记标题" @input="editTitle" />
        <NoteEditor
          ref="editorRef"
          :key="editorEpoch"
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

    <!-- 表格 / 代码块快捷工具条：光标在这些块里才出现，浮在键盘上方工具条之上 -->
    <div v-if="!loadError && ctxTools.length" class="m-ctx-tools" role="toolbar" aria-label="当前块快捷操作">
      <button
        v-for="tool in ctxTools"
        :key="tool.key"
        type="button"
        class="m-ctx-chip"
        :class="{ 'is-danger': tool.key === 'delRow' || tool.key === 'delCol' }"
        :data-ctx="tool.key"
        @click="tool.run()"
      >
        {{ tool.label }}
      </button>
    </div>

    <div v-if="!loadError" class="m-tools">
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
      :note-id="noteId"
      :title="shareTitle"
      :content="shareContent"
      @close="shareOpen = false"
    />
    <MConflictSheet
      :open="compareOpen"
      :snapshot="activeConflict"
      :current-title="title || shareTitle"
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
  animation: m-state-in var(--m-dur-2) var(--m-ease-out);
}
@keyframes m-state-in {
  from {
    opacity: 0;
  }
}

.m-edit .m-body.is-restoring-scroll {
  visibility: hidden;
}

.m-edit .m-body {
  /* 底部工具条是浮在内容上的，正文要留出它的高度，否则最后几行永远被压住 */
  padding-bottom: calc(64px + var(--safe-bottom, 0px));
}

.m-title {
  width: 100%;
  /* 与阅读页标题同一位置/字号：.sheet 顶距 10px + .title 上边距 6px = 16px；27px */
  padding: 16px var(--m-pad) 8px;
  font-size: calc(27px * var(--reader-font-scale, 1));
  font-family: var(--reader-font-family, inherit);
  font-weight: 700;
  line-height: 1.3;
  color: var(--text);
  background: transparent;
  border-radius: var(--r-md, 16px);
}
/* 标题输入框聚焦时不要全局 :focus-visible 的蓝色描边：它贴着正文框上沿，像一道分隔栏压在框上 */
.m-title:focus,
.m-title:focus-visible {
  outline: none;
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
  background: color-mix(in srgb, var(--bg, var(--surface)) 97%, transparent);
  border-top: 1px solid var(--m-card-line);
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
  transition: bottom 120ms ease-out;
}
.m-tools::-webkit-scrollbar {
  display: none;
}

.tool {
  flex: 1 0 44px;
  height: 44px;
  border-radius: var(--r-sm, 12px);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-2);
  transition:
    background-color var(--m-dur-1) var(--m-ease-out),
    color var(--m-dur-1) var(--m-ease-out),
    transform var(--m-dur-1) var(--m-ease-spring);
}

.tool.bold {
  font-size: 18px;
  font-family: var(--font-serif, ui-serif, Georgia, serif);
}

.tool:active {
  background: var(--surface);
  transform: scale(0.96);
}

.tool.on {
  color: var(--accent);
  background: var(--accent-soft);
}

/* 表格 / 代码块快捷条：贴着底部工具条上沿，键盘弹起时一起上移 */
.m-ctx-tools {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(58px + var(--safe-bottom, 0px) + var(--kb, 0px));
  z-index: 8;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 12px;
  overflow-x: auto;
  scrollbar-width: none;
  pointer-events: none;
  transition: bottom 120ms ease-out;
}
.m-ctx-tools::-webkit-scrollbar {
  display: none;
}
.m-ctx-chip {
  pointer-events: auto;
  flex: none;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--r-pill, 999px);
  background: var(--surface);
  border: 1px solid var(--m-card-line);
  box-shadow: var(--shadow-1, 0 2px 8px rgba(0, 0, 0, 0.12));
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  animation: m-ctx-in 200ms var(--m-ease-spring, cubic-bezier(0.34, 1.32, 0.64, 1)) both;
  transition:
    transform var(--m-dur-1, 140ms) var(--m-ease-spring, ease),
    background-color var(--m-dur-1, 140ms) var(--m-ease-out, ease);
}
.m-ctx-chip:active {
  transform: scale(0.95);
  background: var(--surface-2, var(--m-card));
}
.m-ctx-chip.is-danger {
  color: var(--danger, #e5484d);
}
@keyframes m-ctx-in {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .m-ctx-chip {
    animation: none;
  }
}
.m-merge-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px var(--m-pad) 0;
  padding: 6px 12px;
  border-radius: var(--r-md, 16px);
  background: color-mix(in srgb, var(--text) 6%, transparent);
  color: var(--text-2);
  font-size: 12.5px;
  font-weight: 600;
  animation: m-state-in var(--m-dur-2) var(--m-ease-out);
}
</style>
