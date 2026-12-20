<script setup lang="ts">
/**
 * 搜索（移动端独立一个 Tab）。
 *
 * 输入即时出结果，点一条进阅读；长按菜单、左滑删除沿用列表手势。
 * 增强：结果标题/摘要关键词分片高亮（纯文本插值，不拼 HTML）、
 * 全部 / 标题 / 正文 / 标签 筛选 chip、最近 8 条搜索（可单删/清空）。
 */
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { NoteSummaryDTO } from '@donote/shared';
import { decodeId, notesApi } from '@/storage/notes';
import { createLatest } from '@/utils/latest';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { clearBackHandler, setBackHandler } from './back';
import { haptic } from './haptic';
import MNoteRow from './MNoteRow.vue';
import MNoteActions from './MNoteActions.vue';
import MSharePanel from './MSharePanel.vue';
import { hydrateSearchBodiesOnce } from '@/services/sync-status';
import { listConflicts } from '@/services/conflicts';
import { scrollBodyToTop, useTabReselect } from './tab-reselect';
import { deleteWithUndo, messageOf, restoreOrigins } from './undo';

const router = useRouter();
const ui = useUiStore();
const sync = useSyncStore();
const keyword = ref('');
const rows = ref<NoteSummaryDTO[]>([]);
const loading = ref(false);
const searched = ref(false);
const input = ref<HTMLInputElement | null>(null);
const menuNote = ref<NoteSummaryDTO | null>(null);
const shareNote = ref<NoteSummaryDTO | null>(null);

type FilterKey = 'all' | 'title' | 'body' | 'tag';
const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'title', label: '标题' },
  { key: 'body', label: '正文' },
  { key: 'tag', label: '标签' },
];
const filter = ref<FilterKey>('all');

const RECENT_KEY = 'donote.mobile.search.recent';
const recent = ref<string[]>([]);

function readRecent(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') as unknown;
    return Array.isArray(raw)
      ? raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '').slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

function persistRecent(): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent.value));
  } catch {
    /* 无痕模式写不进去，仅本次会话有效 */
  }
}

function rememberQuery(raw: string): void {
  const q = raw.trim();
  if (!q) return;
  const next = [q, ...recent.value.filter((item) => item !== q)].slice(0, 8);
  recent.value = next;
  persistRecent();
}

function removeRecent(q: string): void {
  recent.value = recent.value.filter((item) => item !== q);
  persistRecent();
}

function clearRecent(): void {
  recent.value = [];
  persistRecent();
}

let timer: ReturnType<typeof setTimeout> | null = null;

/* ------------------------------ 搜索语法：tag:xxx / in:xxx ------------------------------ */

interface SearchTokens {
  /** 普通关键词（高亮与正文/标题/标签 chip 用） */
  plain: string;
  /** tag:xxx（小写，任一命中；多个时第一个交给数据层，其余前端再筛） */
  tags: string[];
  /** in:xxx（小写，按所在文件夹路径 / 笔记标题匹配） */
  inScopes: string[];
}

function parseQuery(raw: string): SearchTokens {
  const plainParts: string[] = [];
  const tags: string[] = [];
  const inScopes: string[] = [];
  for (const part of raw.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(tag|in):(.*)$/i.exec(part);
    if (m) {
      const value = m[2].trim();
      if (!value) {
        // 无效 token（只有前缀没有值）当普通词处理
        plainParts.push(part);
        continue;
      }
      if (m[1].toLowerCase() === 'tag') tags.push(value.toLowerCase());
      else inScopes.push(value.toLowerCase());
      continue;
    }
    plainParts.push(part);
  }
  return { plain: plainParts.join(' '), tags, inScopes };
}

const tokens = computed(() => parseQuery(keyword.value));

function filterBySyntax(items: NoteSummaryDTO[], tk: SearchTokens): NoteSummaryDTO[] {
  const extraTags = tk.tags.length > 1 ? tk.tags.slice(1) : [];
  if (!extraTags.length && !tk.inScopes.length) return items;
  return items.filter((note) => {
    if (extraTags.length) {
      const tags = (note.tags ?? []).map((t) => t.toLowerCase());
      if (!extraTags.every((want) => tags.some((t) => t === want || t.includes(want)))) return false;
    }
    if (tk.inScopes.length) {
      const where = `${note.title || ''} ${note.path_label || ''}`.toLowerCase();
      if (!tk.inScopes.some((scope) => where.includes(scope))) return false;
    }
    return true;
  });
}

/* ------------------------------ 冲突徽标 ------------------------------ */

const conflictIds = ref<Set<string>>(new Set());
const conflictLatest = createLatest();
async function refreshConflictFlags(): Promise<void> {
  const token = conflictLatest.begin();
  const list = await listConflicts();
  if (!conflictLatest.isLatest(token)) return;
  conflictIds.value = new Set(list.map((c) => c.note_id).filter((x): x is string => !!x));
}

/* ------------------------------ 冷缓存正文补齐 ------------------------------ */

const hydrating = ref(false);
let hydrateSeq = 0;
/** 每批最多补 20 篇；给个上限防止数据层异常反复返回 >0 时死循环 */
const HYDRATE_MAX_BATCHES = 300;

/**
 * 让当前关键词的搜索真正落到界面一次：补齐 / 通知期间 dataVersion 连续变化，上一次 run 的 token
 * 可能被更新的调用作废（旧 token 直接丢弃结果）——重试直到有一次成为最新并写入 rows。
 */
async function runStable(): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (!keyword.value.trim()) return;
    const applied = await run(true);
    if (applied) return;
    if (!keyword.value.trim()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function hydrateBodies(): Promise<void> {
  const seq = ++hydrateSeq;
  hydrating.value = true;
  try {
    /*
     * hydrateSearchBodies 一次只补一批（≤20 篇），不是「一把补完」：
     * 循环到返回 0 为止；每批后都主动把当前搜索对齐一次（不只依赖 dataVersion watch 是否恰好命中），
     * 避免 45 篇冷正文只补了第一批 20 篇就收起进度、结果停在部分命中。
     */
    for (let batch = 0; batch < HYDRATE_MAX_BATCHES && seq === hydrateSeq; batch += 1) {
      const n = await hydrateSearchBodiesOnce();
      if (seq !== hydrateSeq) return;
      if (n === null) break; // 数据层没有补齐能力
      if (n <= 0) break; // 已全部补齐
      if (keyword.value.trim()) await runStable();
    }
    if (seq === hydrateSeq && keyword.value.trim()) {
      // 收尾：数据层最后一批的 bumpData 可能还在队列里，再对齐到最新稳定结果后才收起进度提示
      await runStable();
    }
  } finally {
    if (seq === hydrateSeq) hydrating.value = false;
  }
}

const searchLatest = createLatest();
async function run(quiet = false): Promise<boolean> {
  const token = searchLatest.begin();
  const raw = keyword.value.trim();
  if (!raw) {
    rows.value = [];
    loading.value = false;
    searched.value = false;
    return false;
  }
  if (!quiet) loading.value = true;
  const tk = parseQuery(raw);
  try {
    // 单 tag 交给数据层过滤；纯语法查询（没有普通词）取足量全量再前端按 in:/多标签筛
    const query: { q?: string; tag?: string; limit?: number } = {};
    if (tk.plain) query.q = tk.plain;
    if (tk.tags.length) query.tag = tk.tags[0];
    if (!tk.plain) query.limit = 500;
    const res = await notesApi.list(query);
    // 连续输入时旧关键词的慢结果直接丢弃，别盖回新关键词的结果
    if (!searchLatest.isLatest(token)) return false;
    rows.value = filterBySyntax(res.items, tk);
    searched.value = true;
    rememberQuery(raw);
    return true;
  } catch (err) {
    if (searchLatest.isLatest(token)) {
      rows.value = [];
      searched.value = true;
      ui.toast(messageOf(err, '搜索失败，稍后再试'));
      return true;
    }
    return false;
  } finally {
    if (searchLatest.isLatest(token)) loading.value = false;
  }
}

watch(keyword, () => {
  if (timer) clearTimeout(timer);
  if (!keyword.value.trim()) {
    rows.value = [];
    loading.value = false;
    searched.value = false;
    return;
  }
  loading.value = true;
  timer = setTimeout(() => void run(), 260);
});

function useRecent(q: string): void {
  keyword.value = q;
  filter.value = 'all';
  if (timer) clearTimeout(timer);
  void run();
  input.value?.focus();
}

const filteredRows = computed<NoteSummaryDTO[]>(() => {
  const q = tokens.value.plain.trim().toLowerCase();
  if (!q || filter.value === 'all') return rows.value;
  return rows.value.filter((note) => {
    const title = (note.title || '').toLowerCase();
    const body = (note.excerpt || '').toLowerCase();
    const tags = (note.tags ?? []).map((tag) => tag.toLowerCase());
    if (filter.value === 'title') return title.includes(q);
    if (filter.value === 'body') return body.includes(q);
    return tags.some((tag) => tag.includes(q));
  });
});

function pickFilter(next: FilterKey): void {
  if (filter.value === next) return;
  filter.value = next;
  haptic(4);
}

function openResult(note: NoteSummaryDTO): void {
  rememberQuery(keyword.value);
  void router.push(`/m/note/${note.id}`);
}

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
  const rel = decodeId(note.id);
  deleteWithUndo({
    paths: [rel],
    run: () => notesApi.remove(note.id),
    undo: () => restoreOrigins([rel]),
  });
}

/** 乐观删除 / 后台结果落地都会让 dataVersion 变一次：重跑当前搜索对齐列表 */
watch(
  () => sync.dataVersion,
  () => {
    if (keyword.value.trim()) void run(true);
    void refreshConflictFlags();
  },
);

// 再点当前「搜索」Tab：回到顶部、重新聚焦输入框，有关键词就再搜一次
useTabReselect(() => {
  scrollBodyToTop(document.querySelector<HTMLElement>('.m-search-page .m-body'));
  haptic(4);
  input.value?.focus();
  if (keyword.value.trim()) void run(true);
});

onMounted(() => {
  recent.value = readRecent();
  void refreshConflictFlags();
  // 打开搜索时后台补齐正文 / 标签索引；补全期间数据层会 bump dataVersion，结果渐进刷新
  void hydrateBodies();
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
      <input
        ref="input"
        v-model="keyword"
        type="search"
        placeholder="搜索笔记，支持 tag: 标签 与 in: 位置"
        enterkeyhint="search"
        @keydown.enter.prevent="run()"
      />
      <button
        v-if="keyword"
        type="button"
        class="clear"
        aria-label="清空关键词"
        @click="keyword = ''"
      >
        ×
      </button>
    </div>

    <!-- 冷缓存正文补齐进度（补齐中数据层会持续 bump，结果渐进刷新） -->
    <p v-if="hydrating" class="m-search-hydrate" role="status">正在补齐正文与标签索引…</p>

    <!-- 已识别的语法范围（tag:xxx / in:xxx） -->
    <div v-if="keyword.trim() && (tokens.tags.length || tokens.inScopes.length)" class="m-search-scope" aria-label="搜索范围">
      <span v-for="t in tokens.tags" :key="'tag-' + t" class="m-scope-pill is-tag">标签：{{ t }}</span>
      <span v-for="scope in tokens.inScopes" :key="'in-' + scope" class="m-scope-pill is-in">位置：{{ scope }}</span>
    </div>

    <!-- 筛选 chip：标题 / 正文 / 标签（只对普通关键词生效） -->
    <div v-if="keyword.trim() && tokens.plain" class="m-filter-row" role="tablist" aria-label="搜索范围">
      <button
        v-for="item in FILTERS"
        :key="item.key"
        type="button"
        class="m-filter-chip"
        :class="{ on: filter === item.key }"
        role="tab"
        :aria-selected="filter === item.key"
        @click="pickFilter(item.key)"
      >
        {{ item.label }}
      </button>
    </div>

    <div class="m-body">
      <!-- 空关键词：最近搜索 chips / 引导 -->
      <template v-if="!keyword.trim()">
        <div v-if="recent.length" class="m-recent">
          <div class="m-recent-head">
            <span>最近搜索</span>
            <button type="button" @click="clearRecent">清空</button>
          </div>
          <div class="m-recent-chips">
            <span v-for="q in recent" :key="q" class="m-recent-chip">
              <button type="button" class="m-recent-hit" @click="useRecent(q)">{{ q }}</button>
              <button
                type="button"
                class="m-recent-del"
                :aria-label="`删除最近搜索 ${q}`"
                @click="removeRecent(q)"
              >
                ×
              </button>
            </span>
          </div>
        </div>
        <div v-else class="m-empty">
          <strong>搜点什么</strong>
          支持标题、正文、标签名。
        </div>
      </template>

      <template v-else>
        <!-- 首次搜索骨架 -->
        <div v-if="loading && !rows.length" class="m-skel" aria-label="搜索中">
          <div class="m-card">
            <div v-for="n in 4" :key="n" class="m-skel-row">
              <div class="m-skel-lines">
                <span class="sk-block m-skel-title" :style="{ width: `${n % 2 ? 48 : 66}%` }" />
                <span class="sk-block m-skel-sub" />
                <span class="sk-block m-skel-meta" style="width: 30%" />
              </div>
            </div>
          </div>
        </div>

        <div v-else-if="!filteredRows.length" class="m-empty">
          <strong>没有匹配</strong>
          <template v-if="filter !== 'all' && rows.length">试试切换到「全部」或换个关键词。</template>
          <template v-else>换个关键词试试。</template>
        </div>

        <TransitionGroup v-else name="m-row-t" tag="div" class="m-card">
          <MNoteRow
            v-for="note in filteredRows"
            :key="note.id"
            :note="note"
            :highlight="tokens.plain"
            :conflict="conflictIds.has(note.id)"
            @open="openResult"
            @menu="menuNote = $event"
            @remove="quickDelete"
          />
        </TransitionGroup>
      </template>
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

/* 清空已由自绘的 .clear 负责：隐藏 WebKit 自带搜索取消按钮，避免输入框右侧并排两个 × */
.m-search input::-webkit-search-cancel-button,
.m-search input::-webkit-search-decoration {
  -webkit-appearance: none;
  appearance: none;
  display: none;
}

.clear {
  width: 24px;
  height: 24px;
  border-radius: var(--r-pill, 999px);
  font-size: 17px;
  color: var(--text-2);
  background: color-mix(in srgb, var(--text-2) 18%, transparent);
  transition: transform var(--m-dur-1) var(--m-ease-spring);
}
.clear:active {
  transform: scale(0.9);
}

.m-filter-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px var(--m-pad) 10px;
  overflow-x: auto;
  scrollbar-width: none;
}
.m-filter-row::-webkit-scrollbar {
  display: none;
}
.m-filter-chip {
  flex: none;
  height: 34px;
  padding: 0 14px;
  border-radius: var(--r-pill, 999px);
  font-size: 14px;
  font-weight: 600;
  color: var(--text-2);
  background: var(--m-card);
  border: 1px solid var(--m-card-line);
  transition:
    background-color var(--m-dur-1) var(--m-ease-out),
    color var(--m-dur-1) var(--m-ease-out),
    transform var(--m-dur-1) var(--m-ease-spring);
}
.m-filter-chip:active {
  transform: scale(0.95);
}
.m-filter-chip.on {
  color: var(--on-accent, #fff);
  background: var(--accent);
  border-color: transparent;
}

.m-recent {
  padding: 10px var(--m-pad) 4px;
}
.m-recent-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 650;
  color: var(--text-2);
}
.m-recent-head button {
  height: 30px;
  padding: 0 10px;
  border-radius: var(--r-pill, 999px);
  font-size: 13px;
  font-weight: 600;
  color: var(--text-2);
}
.m-recent-head button:active {
  background: var(--accent-soft);
  color: var(--accent);
}
.m-recent-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.m-recent-chip {
  display: inline-flex;
  align-items: center;
  height: 34px;
  border-radius: var(--r-pill, 999px);
  background: var(--m-card);
  border: 1px solid var(--m-card-line);
  overflow: hidden;
}
.m-recent-hit {
  height: 100%;
  padding: 0 4px 0 14px;
  font-size: 14px;
  font-weight: 550;
  color: var(--text);
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.m-recent-del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  margin-right: 1px;
  border-radius: var(--r-pill, 999px);
  font-size: 16px;
  color: var(--text-2);
}
.m-recent-del:active {
  background: var(--accent-soft);
  color: var(--accent);
}
.m-search-hydrate {
  margin: 0 var(--m-pad) 8px;
  padding: 6px 10px;
  border-radius: var(--r-sm, 12px);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  font-size: 12.5px;
  color: var(--text-2);
}
.m-search-scope {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 var(--m-pad) 10px;
}
.m-scope-pill {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--r-pill, 999px);
  font-size: 12.5px;
  font-weight: 600;
}
.m-scope-pill.is-tag {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
.m-scope-pill.is-in {
  color: var(--text);
  background: color-mix(in srgb, var(--text) 7%, transparent);
}
</style>
