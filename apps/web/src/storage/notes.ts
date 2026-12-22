/**
 * 笔记数据层：一切读写都落到用户自己的网盘，本地不存数据库。
 *
 * 文件模型
 *   <同步根>/<文件夹…>/<标题>.md   一篇笔记 = 一个 .md 文件
 *   <同步根>/<目录…>/index.md      该目录是一个**页面**（可写正文，也可装子页面）
 *   <同步根>/.trash/<时间>-<随机>-<标题>.md   删除先进回收站，frontmatter 记原路径
 *   文件夹 = 真目录；以 `.` 开头的目录（含 .trash）不参与展示
 *
 * 页面的判定只看一条：目录里有 index.md（大小写不敏感）→ 页面；没有 → 纯文件夹。
 * 因此**零迁移**：现有笔记与文件夹在新模型下行为完全不变，index.md 只在用户主动建子页面时出现。
 * 页面笔记的 id 与普通笔记同一套（路径的 base64url），所以 /notes/:id 直接复用。
 *
 * 网络请求全部交给 services/storage 的适配器，这里只做业务：
 * 路径与命名规则、目录遍历与缓存、DTO 组装、搜索。
 *
 * 对外暴露的 DTO 形状与之前走 HTTP 时完全一致，视图层不用改。
 * 笔记/文件夹的 id = 相对路径的 base64url（路径含 `/`，直接塞进路由会破坏匹配）。
 */

import {
  NOTE_LIMITS,
  type ConflictSnapshotDTO,
  type FolderDTO,
  type NoteDTO,
  type NoteListResult,
  type NoteSummaryDTO,
} from '@donote/shared';
import type { StoredConflictSnapshot } from '@/services/cache/cached-adapter';
import { getStorage, StorageError, type DirEntry, type StorageAdapter } from '@/services/storage';
import {
  assetsDirName,
  getAssetsDirPath,
  isAssetsDir,
  pathExists,
  rewriteAssetRefs,
  uniqueName,
} from '@/services/attachments';
import { excerptOf, newNoteId, parseNote, serializeNote, type NoteMeta } from './frontmatter';
import { isRemoving } from './pending-removal';
import { sanitizeTitle as sanitize } from '@/utils/note-title';
import { relOfNoteId } from '@/utils/note-id';

/** 视图层一直用的是这个名字，这里保持导出，避免无谓的改动面 */
export { StorageError as DavError };
export type { ConflictSnapshotDTO } from '@donote/shared';

/** 同步状态（数据层给 UI 的只读快照；无缓存层/浏览器时全 0） */
export interface SyncStatus {
  /** 待补发的出站结构操作 + 待推正文篇数 */
  pending: number;
  /** 后台是否正在 drain */
  draining: boolean;
  /** 最近一次成功同步时刻（ms，0 = 本次还没成功过） */
  lastSyncedAt: number;
}

interface CacheExtras {
  titleIndexSnapshot?: () => Promise<{ at: number; titles: Record<string, string> }>;
  saveTitleIndexSnapshot?: (titles: Record<string, string>) => Promise<void>;
  noteUuidMap?: () => Record<string, string>;
  noteIdOfPath?: (rel: string) => string | undefined;
  noteRows?: () => Readonly<Record<string, { cached: boolean; idInFile?: boolean; dirty: boolean }>>;
  conflictSnapshots?: (noteRel?: string) => Promise<StoredConflictSnapshot[]>;
  conflictSnapshot?: (id: string) => Promise<StoredConflictSnapshot | null>;
  removeConflictSnapshot?: (id: string) => Promise<boolean>;
  syncStatus?: () => Promise<SyncStatus>;
  retrySync?: () => Promise<void>;
  bumpData?: () => void;
  hasCopy?: (rel: string) => boolean;
}

function cacheExtras(): (StorageAdapter & CacheExtras) | null {
  const storage = getStorage() as StorageAdapter & CacheExtras;
  return typeof storage.conflictSnapshots === 'function' || typeof storage.syncStatus === 'function'
    ? storage
    : null;
}

function snapshotToDTO(snap: StoredConflictSnapshot): ConflictSnapshotDTO {
  const parsed = parseNote(snap.raw, baseName(snap.rel), snap.created_at);
  return {
    id: snap.id,
    note_id: publicId(snap.rel),
    note_title: titleOf(snap.rel),
    created_at: snap.created_at,
    title: parsed.title,
    content: parsed.body,
  };
}

/* ------------------------------ 路径工具 ------------------------------ */

/** 只做 base64url：结果里不含 `/`、`+`、`=`，可以安全地当路由参数 */
export function encodeId(rel: string): string {
  const bytes = new TextEncoder().encode(rel);
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeId(id: string): string {
  // 路由/双链可能是稳定 UUID（缓存索引里有记录）—— 先查映射，再按旧的路径 base64url 兜底
  const hit = relOfNoteId(id);
  if (hit !== null) return hit;
  const b64 = id.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
  const bin = atob(b64 + pad);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** 当前缓存已知的 rel → UUID 映射（meta.json 持久化，读到/写到正文时补齐） */
function knownUuids(): Record<string, string> {
  return (cacheExtras() as CacheExtras | null)?.noteUuidMap?.() ?? {};
}

/** 对外标识：已知 UUID 用稳定 UUID，未知（还没读过正文的旧笔记/文件夹）退回路径 base64url */
function publicId(rel: string, uuids = knownUuids()): string {
  return uuids[rel] ?? encodeId(rel);
}

function parentOf(rel: string): string {
  const at = rel.lastIndexOf('/');
  return at < 0 ? '' : rel.slice(0, at);
}

/** 去掉扩展名后的末段，即默认标题 */
function baseName(rel: string): string {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  return name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name;
}

function stemOf(name: string): string {
  return name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name;
}

/**
 * 是不是「页面文件」——即某个目录下的 `index.md`。
 *
 * ⚠️ 判据必须带目录前缀（`/index.md`）：同步根下的 `index.md`（rel 就是 `index.md`）
 * 只是根目录里一篇普通笔记，根目录本身不是页面。
 */
export function isPageFile(rel: string): boolean {
  return rel.toLowerCase().endsWith('/index.md');
}

/** 页面所在的目录路径；不是页面文件返回 null */
export function pageDirOf(rel: string): string | null {
  return isPageFile(rel) ? parentOf(rel) : null;
}

/**
 * 「这篇笔记的子页面该落在哪」——页面用它自己的目录，普通笔记用它所在的目录。
 *
 * 普通笔记没有属于自己的目录，所以退化到所在目录（子页面与它平级）：可预期，且
 * 不需要挪动用户的任何既有文件。详见 docs/index-md-design.md §2.5。
 */
export function containerDirOf(rel: string): string {
  return pageDirOf(rel) ?? parentOf(rel);
}

/** 显示标题：页面取目录末段名（fs 里那个文件叫 index.md，不能拿它当标题） */
function titleOf(rel: string): string {
  const dir = pageDirOf(rel);
  return dir === null ? baseName(rel) : lastSegment(dir);
}

/** 目录里有没有 index.md —— 建同名笔记时要拿它判「会不会与页面撞车」 */
async function hasIndexFile(dirRel: string): Promise<boolean> {
  if (!dirRel) return false;
  try {
    // 本地索引优先：建笔记/改名的查重不能为了看一眼目录内容去排云端请求
    const entries = await listDir(dirRel);
    return entries.some((entry) => !entry.isDirectory && entry.name.toLowerCase() === 'index.md');
  } catch {
    return false;
  }
}

/** 文件名里不能出现的字符换掉；规则统一放在 utils/note-title.ts（编辑器查表也要用） */

/** 冲突副本标题里的时间戳，本地时区到分钟。不用冒号：Windows 文件名不允许 */
function conflictStamp(now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`;
}

/* ------------------------------ 适配器包装 ------------------------------ */

/**
 * 列目录。适配器返回的 mtime 是可选的，这里补齐成数字，后续不用到处判空。
 * fresh=true 跳过本地缓存 —— 凡是用这份列表决定「叫什么名字 / 会不会覆盖」的地方都要传，
 * 否则缓存里的旧列表会让查重失效（数据层不加缓存时它一直是新鲜的）。
 */
async function listDir(rel: string, fresh = false): Promise<DirEntry[]> {
  const entries = await getStorage().list(rel, fresh ? { fresh: true } : undefined);
  return entries.map((entry) => ({ ...entry, mtime: entry.mtime ?? 0 }));
}

/**
 * 读文本。把「不存在」翻译成 null，其余错误照旧抛出。
 *
 * preferCache 只给「打开来看」用 —— 读改写一律走云端，免得用旧内容覆盖别人的改动。
 * `verify` 默认关：这一路的副本是拿来**补显示**的（列表摘要、回收站标题、原路径），
 * 不需要最新。打开正文那一路（`get`）要传 true，否则可能读到旧内容。
 */
/**
 * 目标路径是否已被占用（恢复前的前置校验）。
 * 带缓存的存储用本地索引即时判断；本地模式（真实文件系统）仍走 stat。
 */
async function targetTaken(path: string): Promise<boolean> {
  const storage = getStorage();
  if (storage.localExists) return storage.localExists(path);
  return pathExists(path);
}

async function readOrNull(
  rel: string,
  preferCache = false,
  verify = false,
): Promise<string | null> {
  try {
    return await getStorage().read(rel, preferCache ? { preferCache: true, verify } : undefined);
  } catch (error) {
    if (error instanceof StorageError && error.code === 'not_found') return null;
    throw error;
  }
}

/* ------------------------------ 目录树 ------------------------------ */

interface Tree {
  notes: DirEntry[];
  dirs: DirEntry[];
  /** 目录路径 → 该目录里的 index.md 条目。**有值即「这个目录是一个页面」** */
  pages: Map<string, DirEntry>;
  /** 页面目录路径 → 其直系子笔记数（普通笔记 + 子页面）；walkTree 末尾一遍算出，零额外请求 */
  childNoteCount: Map<string, number>;
  /** 页面目录路径 → 其直系纯文件夹数 */
  childFolderCount: Map<string, number>;
}

/** 全部「笔记条目」，含页面（页面的条目就是它目录里的 index.md） */
function allEntries(data: Tree): DirEntry[] {
  return [...data.notes, ...data.pages.values()];
}

const MAX_DIRS = 300;
const MAX_DEPTH = 8;

/**
 * 广度优先递归；同层一次提交 4 个目录。
 *
 * ⚠️ 出网其实仍是串行的 —— 全局闸门（storage/gate.ts）把并发压到了 1。
 * 这里的 4 只是同时把 4 个任务排进闸门队列，省掉「等一个、再排下一个」的空转。
 */
async function walkTree(): Promise<Tree> {
  const acc: Tree = {
    notes: [],
    dirs: [],
    pages: new Map(),
    childNoteCount: new Map(),
    childFolderCount: new Map(),
  };
  let frontier: { rel: string; depth: number }[] = [{ rel: '', depth: 0 }];
  let visited = 0;

  while (frontier.length && visited < MAX_DIRS) {
    const group = frontier.splice(0, 4);
    const results = await Promise.all(
      group.map((item) => listDir(item.rel).catch(() => [] as DirEntry[])),
    );
    const next: { rel: string; depth: number }[] = [];

    results.forEach((entries, index) => {
      visited++;
      const { rel, depth } = group[index];

      // 这一层有没有 index.md：有的话**这个目录就是一个页面**，index.md 不再算普通笔记，
      // 它由 pages 单独代表（标题取目录名，而不是「index」）。
      // ⚠️ 同步根不算页面：根目录里的 index.md 只是根下一篇普通笔记。
      const indexEntry = rel
        ? entries.find(
            (entry) =>
              !entry.isDirectory &&
              !entry.name.startsWith('.') &&
              entry.name.toLowerCase() === 'index.md',
          )
        : undefined;
      if (indexEntry) acc.pages.set(rel, indexEntry);

      for (const entry of entries) {
        if (entry === indexEntry) continue;
        // 点开头的是内部目录（.trash 等）；`.assets` 是笔记的附件目录。
        // 两者都不是笔记，也不往下递归 —— .assets 内部约定平铺。
        if (entry.name.startsWith('.') || isAssetsDir(entry.name)) continue;
        if (entry.isDirectory) {
          acc.dirs.push(entry);
          if (depth + 1 < MAX_DEPTH) next.push({ rel: entry.path, depth: depth + 1 });
        } else if (entry.name.toLowerCase().endsWith('.md')) {
          acc.notes.push(entry);
        }
      }
    });

    frontier = frontier.concat(next);
  }

  // 派生每个页面笔记的直系子笔记 / 子文件夹数（仅遍历这棵树，不发请求）
  for (const dir of acc.pages.keys()) {
    acc.childNoteCount.set(dir, 0);
    acc.childFolderCount.set(dir, 0);
  }
  for (const note of acc.notes) {
    const ownerDir = parentOf(note.path);
    if (!acc.pages.has(ownerDir)) continue;
    acc.childNoteCount.set(ownerDir, (acc.childNoteCount.get(ownerDir) ?? 0) + 1);
  }
  for (const dirRel of acc.pages.keys()) {
    if (!dirRel) continue;
    const ownerDir = parentOf(dirRel);
    if (!acc.pages.has(ownerDir)) continue;
    acc.childNoteCount.set(ownerDir, (acc.childNoteCount.get(ownerDir) ?? 0) + 1);
  }
  for (const dir of acc.dirs) {
    if (acc.pages.has(dir.path)) continue;
    const ownerDir = parentOf(dir.path);
    if (!acc.pages.has(ownerDir)) continue;
    acc.childFolderCount.set(ownerDir, (acc.childFolderCount.get(ownerDir) ?? 0) + 1);
  }
  return acc;
}

/**
 * 层级上的直接父笔记 id：
 * 页面笔记取自己目录的上一级；普通笔记 / 文件夹取所在目录；若该目录本身是某页面笔记的目录，
 * 它的主人就是父笔记；否则 null（根或普通文件夹下）。
 */
function parentNoteIdOf(data: Tree, rel: string): string | null {
  const pageDir = pageDirOf(rel);
  const parentDir = pageDir !== null ? parentOf(pageDir) : parentOf(rel);
  if (!parentDir) return null;
  const owner = data.pages.get(parentDir);
  return owner ? publicId(owner.path) : null;
}

/** 一次页面加载会同时要列表和文件夹，这里合并成一次遍历 */
let treeCache: { at: number; data: Tree } | null = null;
/** 正在跑的那次遍历。同时要列表和文件夹时共用它，不重复走一遍目录树 */
let treePending: Promise<Tree> | null = null;
/**
 * 作废代数：每次 invalidateTree +1。
 * 在途的旧遍历发现自己已经不是当代的，就不许把结果写回 treeCache——
 * 否则「删除后重载」会拿到删除前那次遍历的旧快照，条目在界面上复活。
 */
let treeGen = 0;

/**
 * 归一化后的正文，rel → 当时的 mtime 与文本。搜索用，放在这里是因为 invalidateTree 要清它。
 *
 * 搜索框每停 300ms 就重跑一次，每次都把整库正文重新读一遍纯属浪费；mtime 变了说明
 * 这篇改过，重读那一篇即可。invalidateTree()（每次写操作后都会调）会一并清空。
 */
const bodyTexts = new Map<string, { m: number; plain: string; lower: string }>();

/** 缓存层在后台校验出差异时，由 stores/sync 调这个把遍历结果作废 */
export function invalidateTree(): void {
  treeGen += 1;
  treeCache = null;
  // 在途的那次遍历已经作废：后来者要重新走一遍，不能挂在旧结果上
  treePending = null;
  // 写过东西了，搜索用的正文缓存跟着作废
  bodyTexts.clear();
}

async function tree(force = false): Promise<Tree> {
  if (!force && treeCache && Date.now() - treeCache.at < 3000) return treeCache.data;
  if (!treePending) {
    const gen = treeGen;
    const pending = walkTree()
      .then((data) => {
        if (gen === treeGen) treeCache = { at: Date.now(), data };
        return data;
      })
      .finally(() => {
        if (treePending === pending) treePending = null;
      });
    treePending = pending;
  }
  return treePending;
}

/* ------------------------------ 摘要缓存 ------------------------------ */

/**
 * 列表要显示摘要，而 WebDAV 列目录不含正文。
 * 于是把读过的笔记摘要按路径+mtime 缓存在本地：首次打开会慢慢补齐，之后加载几乎零请求。
 */
const CACHE_KEY = 'donote.excerpts.v1';
const HYDRATE_BATCH = 40;

interface CacheRow {
  m: number;
  e: string;
  /** 顺手存下来的标签：补摘要时已经读过整篇，不额外发请求 */
  t?: string[];
  /** 出链（正文里出现的 `[[名字]]`）：同样是顺手，反链索引由它派生 */
  l?: string[];
}

let excerptCache: Record<string, CacheRow> | null = null;

function cache(): Record<string, CacheRow> {
  if (excerptCache) return excerptCache;
  try {
    excerptCache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') as Record<string, CacheRow>;
  } catch {
    excerptCache = {};
  }
  return excerptCache;
}

function persistCache(): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache()));
  } catch {
    // 配额满了就丢掉缓存，不影响主流程
  }
}

function cachedExcerpt(entry: DirEntry): string {
  const row = cache()[entry.path];
  return row && row.m === entry.mtime ? row.e : '';
}

function cachedTags(entry: DirEntry): string[] {
  const row = cache()[entry.path];
  return row && row.m === entry.mtime ? (row.t ?? []) : [];
}

/** 并发受限的 map，避免一次甩出上百个请求被服务端限流 */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    out.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  }
  return out;
}

/**
 * 后台补齐摘要（也是搜索正文缓存的底层）：返回本次真正读回了几篇，供视图决定要不要刷一次列表。
 *
 * 候选三路并集：摘要缓存缺 / mtime 变了 / 有缓存层的笔记正文副本还没下载。
 * 后者让搜索的「冷缓存补齐」不用另写一套下载逻辑：preferCache 未命中时会 GET 并落盘。
 */
/**
 * 同一时刻只跑一批摘要补齐：首页 / 侧栏 tags / 搜索并发触发时共用这次读取结果，
 * 不把同一批冷正文重复 GET 一遍（慢网下会互相排队，所有人一起等很久且都没结果）。
 */
let hydrateInFlight: Promise<number> | null = null;

export async function hydrateExcerpts(limit = HYDRATE_BATCH): Promise<number> {
  if (hydrateInFlight) return hydrateInFlight;
  let tracked!: Promise<number>;
  tracked = hydrateExcerptsNow(limit).finally(() => {
    if (hydrateInFlight === tracked) hydrateInFlight = null;
  });
  hydrateInFlight = tracked;
  return tracked;
}

async function hydrateExcerptsNow(limit: number): Promise<number> {
  // 遍历结果可能已经过期（期间用户删了 / 搬走了笔记）：写完每一项前确认该条目仍是当前有效条目
  // （路径 + mtime 未变），旧快照里的路径不再往摘要缓存 / 搜索正文缓存里写
  const gen = treeGen;
  const data = await tree();
  const filled = cache();
  const storage = getStorage() as StorageAdapter & {
    hasCopy?: (rel: string) => boolean;
    hasEntry?: (rel: string, mtime: number) => boolean;
  };
  const hasCopy =
    typeof storage.hasCopy === 'function' ? (rel: string): boolean => storage.hasCopy!.call(storage, rel) : null;
  const pending = allEntries(data)
    .filter((entry) => {
      const row = filled[entry.path];
      if (!row || row.m !== entry.mtime) return true;
      return hasCopy ? !hasCopy(entry.path) : false;
    })
    .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))
    .slice(0, limit);
  if (!pending.length) return 0;

  /**
   * 代数没变直接放行；变了（例如本批 bumpData 触发的界面刷新只是作废了遍历缓存）时，
   * 优先用缓存层的轻量索引核对这一条是否仍在且 mtime 未变，避免为了校验再走一遍目录树。
   */
  const stillValid = (path: string, m: number): boolean => {
    if (gen === treeGen) return true;
    if (typeof storage.hasEntry === 'function') return storage.hasEntry.call(storage, path, m);
    return false;
  };

  let done = 0;
  await mapLimited(pending, 2, async (entry) => {
    try {
      /*
       * 本地有副本就直接拿副本来算摘要 —— 这一步只是**给列表补显示**，不该为了它
       * 把整库的正文重新 GET 一遍（97 篇就是 97 次请求、几十次排队）。副本过期由
       * 缓存层自己的后台校验负责换新，换完会通知列表重取。
       * 搜索补齐（hydrateSearchBodies）依赖的就是：副本没有时 preferCache 会 GET 一次并落盘。
       */
      const raw = await readOrNull(entry.path, true);
      if (raw === null) return;
      const m = entry.mtime ?? 0;
      if (!stillValid(entry.path, m)) return;
      const parsed = parseNote(raw, entry.name, m);
      filled[entry.path] = {
        m,
        e: excerptOf(parsed.body),
        t: parsed.tags,
        l: wikilinksIn(parsed.body),
      };
      // 搜索正文缓存顺手填好，本轮后续搜索不用再回头读缓存
      const plain = searchText(raw);
      bodyTexts.set(entry.path, { m, plain, lower: plain.toLowerCase() });
      done++;
    } catch {
      // 单篇读失败不该拖垮整次补齐
    }
  });
  if (done) persistCache();
  return done;
}

/* ------------------------------ 组装 DTO ------------------------------ */

/**
 * `[[笔记名]]`。
 *
 * 🔴 开头那对方括号要**容忍反斜杠**：Markdown 序列化器怕 `[` 被当成链接起头，
 * 落盘时会把它转义成 `\[\[名字]]`（实测见 `.workbuddy/tmp/probe-wikilink.cjs` 的输出）。
 * 编辑器里读回来仍然是 `[[名字]]`（解析时会还原），所以链接本身不受影响；
 * 但**正文级的扫描器**（出链、改名改写、摘要）看的是磁盘原文，认不出转义形式就等于
 * 反链永远为空、改名永远不同步。两种写法都认，用户手写哪一种都行。
 */
const WIKILINK_RE = /(?:\\?\[){2}([^[\]\n]+)(?:\\?\]){2}/g;

/**
 * 取出正文里所有的 `[[笔记名]]`（去重、保序）。
 *
 * 落盘存的就是原文 `[[名字]]`，**不存路径** —— 笔记改名或搬家后引用不会失效，
 * 解析时按名字反查（`notesApi.titleIndex`）。索引由摘要缓存派生，可随时重建。
 */
export function wikilinksIn(body: string): string[] {
  const out: string[] = [];
  for (const hit of body.matchAll(WIKILINK_RE)) {
    const name = hit[1].trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * 把正文里指向 `from` 的 `[[…]]` 换成 `to`。一个都没命中时返回 null（调用方据此跳过写盘）。
 *
 * 逐段走与 `wikilinksIn` 同一个正则、比的是 trim 过的名字 ——
 * 不用带正则元字符的字符串拼接去 replace，名字里有 `.` `(` 也不会误伤。
 * 换出来的统一是**没转义**的 `[[名字]]`，对用户最直观。
 */
/** 正文里写的名字是否指向标题 `title`：精确匹配，或旧链接按文件名规则归一后匹配 */
function sameTitle(raw: string, title: string): boolean {
  const name = raw.trim();
  return name === title || sanitize(name) === title;
}

function replaceWikilink(body: string, from: string, to: string): string | null {
  let hit = false;
  const out = body.replace(WIKILINK_RE, (whole, name: string) => {
    if (!sameTitle(name, from)) return whole;
    hit = true;
    return `[[${to}]]`;
  });
  return hit ? out : null;
}

/**
 * 改名之后，把别的笔记里指向**旧名字**的 `[[…]]` 一起改成新名字。
 *
 * 链接落盘存的是名字不是路径，所以「改名」这一步必须补上，否则引用会挂掉。
 * 只动摘要缓存里**确实记过提到过旧名字**的那几篇（那份清单本来就是反链要用的，零额外遍历）——
 * 不扫全仓、不读没提到过它的正文。
 *
 * 每篇走的是与 `notesApi.update` 完全相同的「读 → parseNote → serializeNote → 写回」，
 * 不新增任何序列化路径。**单篇失败只让那一条链接留在旧名字上**（渲染成红色），
 * 绝不抛出去影响调用方 —— 改名本身已经落盘了，不能被这里的失败连累。
 *
 * 缓存没补齐时可能有漏网的引用（那些链接会显示成红色，点一下能重建）。
 */
async function propagateRename(from: string, to: string): Promise<number> {
  if (!from || from === to) return 0;
  const rows = entryTitles(await tree()).filter((row) =>
    cache()[row.rel]?.l?.some((name) => sameTitle(name, from)),
  );
  let done = 0;

  for (const row of rows) {
    try {
      const raw = await readOrNull(row.rel, true);
      if (raw === null) continue;
      const parsed = parseNote(raw, row.title, Date.now());
      const body = replaceWikilink(parsed.body, from, to);
      if (body === null) continue;
      const meta: NoteMeta = {
        id: parsed.id ?? newNoteId(),
        title: titleOf(row.rel),
        created: parsed.created,
        updated: parsed.updated,
        tags: parsed.tags,
        deleted_from: parsed.deleted_from,
        deleted_at: parsed.deleted_at,
      };
      await getStorage().write(row.rel, serializeNote(meta, body));
      delete cache()[row.rel];
      done++;
    } catch {
      // 这一篇没改成：那条链接留在旧名字上，用户看得见（红色），其它篇继续
    }
  }

  if (done) {
    persistCache();
    invalidateTree();
  }
  return done;
}

/** 目录路径 → 给人看的层级串（`a/b` → `a / b`） */
function folderLabel(dir: string): string {
  return dir ? dir.split('/').join(' / ') : '';
}

function summaryOf(entry: DirEntry, data: Tree): NoteSummaryDTO {
  const folder = parentOf(entry.path);
  return {
    id: publicId(entry.path),
    folder_id: folder ? encodeId(folder) : null,
    title: baseName(entry.path),
    excerpt: cachedExcerpt(entry),
    created_at: entry.mtime ?? 0,
    updated_at: entry.mtime ?? 0,
    deleted_at: null,
    tags: cachedTags(entry),
    path_label: folderLabel(folder),
    parent_note_id: parentNoteIdOf(data, entry.path),
    child_note_count: 0,
    child_folder_count: 0,
  };
}

/**
 * 页面的列表项。标题取**目录末段名**（fs 里那个文件叫 `index.md`，不能拿它当标题），
 * id 与普通笔记同一套（路径 base64url），folder_id 是页面的**父目录** ——
 * 于是页面在侧栏里与同级条目并列，`/notes/:id` 也不用新增路由。
 */
function pageSummaryOf(dirRel: string, entry: DirEntry, data: Tree): NoteSummaryDTO {
  const parent = parentOf(dirRel);
  return {
    id: publicId(entry.path),
    folder_id: parent ? encodeId(parent) : null,
    title: lastSegment(dirRel),
    excerpt: cachedExcerpt(entry),
    created_at: entry.mtime ?? 0,
    updated_at: entry.mtime ?? 0,
    deleted_at: null,
    tags: cachedTags(entry),
    path_label: folderLabel(parent),
    parent_note_id: parentNoteIdOf(data, entry.path),
    child_note_count: data.childNoteCount.get(dirRel) ?? 0,
    child_folder_count: data.childFolderCount.get(dirRel) ?? 0,
  };
}

function noteOf(rel: string, meta: NoteMeta, body: string): NoteDTO {
  const folder = parentOf(rel);
  return {
    id: publicId(rel),
    note_id: meta.id,
    folder_id: folder ? encodeId(folder) : null,
    title: meta.title,
    content: body,
    created_at: meta.created,
    updated_at: meta.updated,
    deleted_at: meta.deleted_at ?? null,
    version: 1,
    tags: meta.tags,
  };
}

/**
 * 目标目录下挑一个没被占用的文件名。
 *
 * `avoidMdFile` 只给**建页面 / 改页面标题**用（`ext === ''`）：页面名要避让同名的 `X.md`，
 * 否则「页面 X」与「笔记 X」会并列出现（设计 §2.2）。纯文件夹命名不传它 ——
 * 目录与同名 .md 共存是既有行为，不动。
 */
async function uniqueRel(
  dir: string,
  stem: string,
  ext: string,
  exclude?: string,
  avoidMdFile = false,
): Promise<string> {
  const entries = await listDir(dir);
  const taken = new Set(
    entries.filter((entry) => entry.path !== exclude).map((entry) => entry.name),
  );

  /**
   * 建**笔记**（`ext === '.md'`）时还要避让「同名目录是个页面」：
   * `X/` 里有 index.md 时，`X.md` 与它同名不同物，并列摆着必然让用户困惑（设计 §2.2）。
   * 只在真的撞上同名目录时才多查一次，平时零额外请求。
   * 反方向（建页面时避让已有 `X.md`）在 createPage 里挡。
   */
  const clashesPage = async (name: string): Promise<boolean> => {
    if (ext !== '.md') return false;
    const same = stemOf(name);
    if (!taken.has(same)) return false;
    return hasIndexFile(dir ? `${dir}/${same}` : same);
  };

  let candidate = `${stem}${ext}`;
  let n = 2;
  while (
    taken.has(candidate) ||
    (await clashesPage(candidate)) ||
    (avoidMdFile && ext === '' && taken.has(`${candidate}.md`))
  ) {
    candidate = `${stem} ${n}${ext}`;
    n++;
  }
  return dir ? `${dir}/${candidate}` : candidate;
}

/* ------------------------------ 附件联动 ------------------------------ */

/**
 * 回收站里的条目名是 `${时间戳}-${随机}-${原名}.md`，
 * 附件目录沿用同一前缀 —— 配对靠这个前缀，不靠 frontmatter。
 */
function trashAssetsPath(trashRel: string): string {
  return `${trashRel.replace(/\.md$/i, '')}.assets`;
}

/**
 * 把附件目录搬到新位置。
 * 目标已存在就不覆盖：把源目录里的文件逐个挪过去，重名加后缀，最后删掉空壳。
 */
async function moveAssets(fromDir: string, toDir: string): Promise<void> {
  /*
   * 直接让存储层搬（带缓存层时是本地先改、云端走 outbox 补发，不判存在性不发请求）。
   * 源目录不存在（这篇本来就没有附件）时忽略 —— 缓存层在云端补发时跳过 404，
   * 本地模式由 local.rs 的 local_move 回「不在了」，经 local.ts 的 mapError 同样归为 not_found。
   */
  try {
    await getStorage().move(fromDir, toDir);
    return;
  } catch (error) {
    if (error instanceof StorageError && (error.code === 'not_found' || error.status === 404)) return;
    if (!(error instanceof StorageError) || error.code !== 'conflict') throw error;
  }

  // 目标与来源都取新鲜的列表：这里要拿名字去避让，用旧列表会把同名附件覆盖掉
  const taken = new Set((await listDir(toDir, true)).map((entry) => entry.name));
  for (const entry of await listDir(fromDir, true)) {
    const name = uniqueName(entry.name, taken);
    taken.add(name);
    await getStorage().move(entry.path, `${toDir}/${name}`);
  }
  await getStorage().delete(fromDir);
}

/** 全部笔记条目（含页面）的「相对路径 + 显示名」 */
function entryTitles(data: Tree): Array<{ rel: string; title: string }> {
  return [
    ...data.notes.map((entry) => ({ rel: entry.path, title: baseName(entry.path) })),
    ...[...data.pages].map(([dirRel, entry]) => ({ rel: entry.path, title: lastSegment(dirRel) })),
  ];
}

/* ------------------------------ 全文搜索 ------------------------------ */

/**
 * 搜索用的正文文本：剥掉 frontmatter、去掉行首的 Markdown 记号与链接语法，压掉空白。
 *
 * 与列表摘要用的 `cleanExcerpt` 刻意不同，两处原因：
 * 1. **frontmatter 必须剥掉**。否则 `title: "…" created: 1796164759885` 这行元数据会
 *    被当成正文命中，「搜标题里的词」切出来的摘要就成了一行时间戳 —— 看不出这篇讲什么。
 * 2. **行内连字符要留着**。`cleanExcerpt` 把 `-` 换成空格，`SU-OLEP` 变成 `SU OLEP`，
 *    于是搜 `SU-OLEP` 搜不到自己的正文。
 *
 * 匹配用 `.toLowerCase()` 的副本，切片用这一份，两者长度一致，命中位置可直接对齐。
 */
function searchText(raw: string): string {
  return parseNote(raw, '', 0)
    .body.replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 命中处的上下文片段。
 *
 * 卡片只显示 90 个字（见 NoteCard 的 `slice(0, 90)`），所以总长压到 78 ——
 * 超了就会把命中点裁在外面，用户看到一段和自己搜的词无关的句子。
 *
 * `lower` 只用来定位（关键字统一按小写比），`plain` 才是切出来的文字 ——
 * 在小写副本上直接切会把整段摘要变成小写。
 */
function snippetAt(plain: string, lower: string, keyword: string): string {
  const at = lower.indexOf(keyword);
  if (at < 0) return '';
  const from = Math.max(0, at - 12);
  const cut = plain.slice(from, from + 76);
  return `${from > 0 ? '…' : ''}${cut}${from + 76 < plain.length ? '…' : ''}`;
}

/**
 * 全文搜索的命中判据，三条取并：
 * 1. 标题含关键字；
 * 2. **正文**含关键字 —— 这是本次改造的目的，用的是本机副本，不发网络请求；
 * 3. 摘要含关键字 —— 只对「本机还没有副本」的笔记起作用，维持改造前的行为，
 *    免得首次连上或断网时搜出来一篇都没有。
 *
 * 正文命中时把摘要换成命中处那一小段：列表上要能看出「它凭什么被搜出来」。
 */
async function searchRows(rows: NoteSummaryDTO[], keyword: string): Promise<NoteSummaryDTO[]> {
  // rel 是一次 base64 解码来的，先算好，后面别再重复算
  const relOf = new Map(rows.map((row) => [row, decodeId(row.id)]));

  // 只补读 mtime 变过或还没读过的，已经读过且没改的直接用
  const stale = rows
    .filter((row) => {
      const hit = bodyTexts.get(relOf.get(row) ?? '');
      return !hit || hit.m !== row.updated_at;
    })
    .map((row) => relOf.get(row) as string);

  if (stale.length) {
    const fetched = await getStorage().cachedBodies(stale);
    const mtimeOf = new Map(rows.map((row) => [relOf.get(row), row.updated_at]));
    for (const [rel, raw] of fetched) {
      const plain = searchText(raw);
      bodyTexts.set(rel, { m: mtimeOf.get(rel) ?? 0, plain, lower: plain.toLowerCase() });
    }
  }

  const out: NoteSummaryDTO[] = [];
  for (const row of rows) {
    const text = bodyTexts.get(relOf.get(row) ?? '');
    const inTitle = row.title.toLowerCase().includes(keyword);
    const inBody = text ? text.lower.includes(keyword) : false;
    const inExcerpt = row.excerpt.toLowerCase().includes(keyword);
    const inTags = row.tags.some((tag) => tag.toLowerCase().includes(keyword));
    if (!inTitle && !inBody && !inExcerpt && !inTags) continue;
    out.push(
      inBody && text ? { ...row, excerpt: snippetAt(text.plain, text.lower, keyword) || row.excerpt } : row,
    );
  }
  return out;
}

/* ------------------------------ 笔记 API ------------------------------ */

export interface NoteListQuery {
  /** 省略 = 全部；'root' 或空 = 未归类；其它 = 文件夹 id（含其子文件夹） */
  folder_id?: string;
  q?: string;
  /** 只看带这个标签的（侧栏点标签进来） */
  tag?: string;
  trash?: boolean;
  limit?: number;
  offset?: number;
}

const TRASH_DIR = '.trash';
/**
 * 回收站首屏最多列几条。
 * 曾经是 60：副本 miss 时每篇都要 GET 一次正文，60 条就是 60 次请求，
 * 而回收站首屏（且按 mtime 倒序）根本用不到 60 条 —— 20 条足够翻。
 */
const MAX_TRASH = 20;

/** 笔记详情页正文下方「子项」列表的一行 */
export interface PageChild {
  /** page = 子目录里有 index.md；folder = 纯文件夹；note = 普通笔记 */
  kind: 'page' | 'folder' | 'note';
  id: string;
  title: string;
  updated_at: number;
  excerpt: string;
}

async function listTrash(): Promise<NoteSummaryDTO[]> {
  const entries = (await listDir(TRASH_DIR))
    .filter((entry) => !entry.isDirectory && entry.name.toLowerCase().endsWith('.md'))
    .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))
    .slice(0, MAX_TRASH);

  const rows = await mapLimited(entries, 4, async (entry): Promise<NoteSummaryDTO | null> => {
    try {
      // 回收站的正文在软删那一刻就落过本地副本，优先用副本 —— 打开回收站不再逐篇 GET
      const raw = await readOrNull(entry.path, true);
      if (raw === null) return null;
      const parsed = parseNote(raw, baseName(entry.path), entry.mtime ?? 0);
      const deletedAt = parsed.deleted_at ?? entry.mtime ?? 0;
      return {
        id: encodeId(entry.path),
        folder_id: null,
        title: parsed.title,
        excerpt: excerptOf(parsed.body),
        tags: parsed.tags,
        created_at: parsed.created,
        updated_at: deletedAt,
        deleted_at: deletedAt,
        path_label: '',
      };
    } catch {
      return null;
    }
  });
  return rows.filter((row): row is NoteSummaryDTO => row !== null);
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof StorageError && (error.code === 'not_found' || error.status === 404);
}

/**
 * 普通笔记首次获得子项前的「旁侧同名目录」预检。
 * 保守策略：`dir/X/` 已存在（无论纯文件夹还是已是页面目录）都不合并、不覆盖，直接报可读错误。
 * 在线时问一次云端确认（本地索引可能还没列过那一层）；离线时只看本地已知，冲突由后续升级 op 兜底。
 */
async function noteContainerTaken(dir: string): Promise<boolean> {
  const storage = getStorage();
  const localExists = (storage as StorageAdapter & { localExists?: (p: string) => boolean }).localExists;
  if (dir && typeof localExists === 'function') {
    if (localExists.call(storage, dir)) return true;
    const isOffline = (storage as StorageAdapter & { isOffline?: () => boolean }).isOffline;
    if (typeof isOffline === 'function' && isOffline.call(storage)) return false;
  }
  try {
    await storage.stat(dir);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    if (
      error instanceof StorageError &&
      (error.code === 'unreachable' ||
        error.code === 'rate_limited' ||
        error.status === 0 ||
        error.status === 503 ||
        error.status === 429)
    ) {
      return false;
    }
    throw error;
  }
}

/** 摘要缓存按 rel 建键：升级后把旧键的摘要 / 标签 / 出链挪到新键，列表不闪空行 */
function migrateExcerptKey(fromRel: string, toRel: string): void {
  const all = cache();
  if (!(fromRel in all)) return;
  if (!(toRel in all)) all[toRel] = all[fromRel];
  delete all[fromRel];
  persistCache();
}

/** 删除 / 搬走后清掉旧路径及其子树的摘要缓存，避免旧键残留或被延迟补齐写回 */
function dropExcerptPrefix(prefix: string): void {
  if (!prefix) return;
  const all = cache();
  const head = `${prefix}/`;
  let changed = false;
  for (const key of Object.keys(all)) {
    if (key === prefix || key.startsWith(head)) {
      delete all[key];
      changed = true;
    }
  }
  if (changed) persistCache();
}

interface EnsureContainerResult {
  /** 升级后的页面文件相对路径（dir/X/index.md） */
  pageRel: string;
  /** 页面所在目录（dir/X） */
  pageDir: string;
  /** 页面笔记 id（路径 base64url） */
  id: string;
  upgraded: boolean;
}

/**
 * 直连存储（本地目录模式 / 裸 WebDAV）的同步升级：多步执行，失败尽量逆序回滚。
 * 保持原始字节直到最后一步改写正文，任何一步抛错都不留半升级状态。
 */
async function upgradeNoteDirect(
  storage: StorageAdapter,
  rel: string,
  pageRel: string,
  assetsFrom: string,
  assetsTo: string,
  rewrittenBody: string | undefined,
): Promise<void> {
  const dir = parentOf(pageRel);
  let noteMoved = false;
  let assetsMoved = false;
  try {
    if (dir) await storage.ensureDir(dir);
    await storage.move(rel, pageRel);
    noteMoved = true;
    if (assetsFrom !== assetsTo) {
      try {
        await storage.move(assetsFrom, assetsTo);
        assetsMoved = true;
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }
    if (rewrittenBody !== undefined) await storage.write(pageRel, rewrittenBody);
  } catch (error) {
    if (assetsMoved) {
      try {
        await storage.move(assetsTo, assetsFrom);
      } catch {
        /* 回滚尽力而为，不掩盖原始错误 */
      }
    }
    if (noteMoved) {
      try {
        await storage.move(pageRel, rel);
      } catch {
        /* 同上 */
      }
    }
    // 新建的空容器目录不主动删：并发下无法确认它是本次建出来的，留空壳无害，误删会伤人
    throw error;
  }
}

/**
 * 方案 A：任意笔记都可以有子项。普通单文件笔记首次需要挂子项时，静默升级为
 * 现有页面形态 `dir/X/index.md`（附件 `dir/X.assets → dir/X/index.assets`；
 * 正文只在真的引用了附件目录时改写相对路径）；已是页面形态则直接复用。
 *
 * 冲突策略保守：`dir/X/` 已存在（纯文件夹或已有页面）→ 抛可读 conflict，原状零改动。
 */
async function ensureNoteContainer(noteId: string): Promise<EnsureContainerResult> {
  const rel = decodeId(noteId);
  const existingDir = pageDirOf(rel);
  if (existingDir !== null) {
    return { pageRel: rel, pageDir: existingDir, id: encodeId(rel), upgraded: false };
  }
  if (!rel.toLowerCase().endsWith('.md')) {
    throw new StorageError('other', '这篇笔记暂时不能嵌套子项', 400);
  }

  const parent = parentOf(rel);
  const stem = baseName(rel);
  if (!stem) throw new StorageError('other', '笔记路径不合法', 400);
  const pageDir = parent ? `${parent}/${stem}` : stem;
  const pageRel = `${pageDir}/index.md`;

  if (await noteContainerTaken(pageDir)) {
    throw new StorageError(
      'conflict',
      '旁边已有同名文件夹或同名页面，先把其中一个改名再试',
      409,
    );
  }

  const storage = getStorage();
  const raw = await readOrNull(rel, true);
  if (raw === null) throw new StorageError('not_found', '笔记不存在', 404);
  const parsed = parseNote(raw, stem, Date.now());

  // 只有正文确实引用了旧附件目录时才需要改写并写回；没有任何附件引用时保持正文与字节原样
  const oldAssetsName = assetsDirName(rel);
  const newAssetsName = assetsDirName(pageRel);
  const rewrittenBody = rewriteAssetRefs(parsed.body, oldAssetsName, newAssetsName);
  const needRewrite = rewrittenBody !== parsed.body;
  let rewrittenRaw: string | undefined;
  if (needRewrite) {
    const meta: NoteMeta = {
      id: parsed.id,
      title: parsed.title,
      created: parsed.created,
      updated: parsed.updated,
      tags: parsed.tags,
      deleted_from: parsed.deleted_from,
      deleted_at: parsed.deleted_at,
    };
    rewrittenRaw = serializeNote(meta, rewrittenBody);
  }

  const assetsFrom = getAssetsDirPath(rel);
  const assetsTo = getAssetsDirPath(pageRel);
  const upgrader = storage as StorageAdapter & {
    upgradeNote?: (plan: {
      from: string;
      to: string;
      assetsFrom: string;
      assetsTo: string;
      body?: string;
    }) => Promise<void>;
  };
  if (typeof upgrader.upgradeNote === 'function') {
    await upgrader.upgradeNote({
      from: rel,
      to: pageRel,
      assetsFrom,
      assetsTo,
      body: rewrittenRaw,
    });
  } else {
    await upgradeNoteDirect(storage, rel, pageRel, assetsFrom, assetsTo, rewrittenRaw);
  }

  migrateExcerptKey(rel, pageRel);
  invalidateTree();
  return { pageRel, pageDir, id: encodeId(pageRel), upgraded: true };
}

export interface ChildParentResult {
  id: string;
  upgraded: boolean;
}

export interface CreateChildResult {
  note: NoteDTO;
  parent: ChildParentResult;
}

export interface CreateChildFolderResult {
  folder: FolderDTO;
  parent: ChildParentResult;
}

export interface NoteChildrenResult {
  folders: FolderDTO[];
  notes: NoteSummaryDTO[];
}

export interface MoveIntoNoteResult {
  parent: ChildParentResult;
  /** 移动后源笔记的新 id（幂等 no-op 时与原 id 相同） */
  noteId: string;
}

export interface MoveFolderIntoNoteResult {
  parent: ChildParentResult;
  /** 移动后的文件夹 DTO（id 反映新路径） */
  folder: FolderDTO;
}

/** 某个路径是否存在（本地索引优先；离线未知时向存储确认；not_found → false，其它错误照抛） */
async function entityExists(rel: string): Promise<boolean> {
  const storage = getStorage();
  const localExists = (storage as StorageAdapter & { localExists?: (p: string) => boolean }).localExists;
  if (typeof localExists === 'function' && localExists.call(storage, rel)) return true;
  try {
    await storage.stat(rel);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

/** 目录整体搬移后，把摘要缓存里该目录下所有笔记的键从旧前缀迁到新前缀 */
function migrateExcerptPrefix(fromDir: string, toDir: string): void {
  if (!fromDir || fromDir === toDir) return;
  const all = cache();
  const prefix = `${fromDir}/`;
  let moved = false;
  for (const rel of Object.keys(all)) {
    if (rel !== fromDir && !rel.startsWith(prefix)) continue;
    const next = toDir + rel.slice(fromDir.length);
    if (!(next in all)) all[next] = all[rel];
    delete all[rel];
    moved = true;
  }
  if (moved) persistCache();
}

/** 存储是否带本地先改 + 复合升级出站（CachedStorage）；直连（本地目录 / 裸 WebDAV）才做同步回滚 */
function hasDeferredUpgrade(storage: StorageAdapter): boolean {
  return typeof (storage as StorageAdapter & { upgradeNote?: unknown }).upgradeNote === 'function';
}

/**
 * 直连存储下：moveIntoNote 先把目标普通笔记升级成了页面，随后源移动失败时把目标回滚回原单文件形态。
 * 尽力而为；仅当源已留在原位时调用，避免源已在目标目录里时把目标拆成两位。
 */
async function rollbackDirectUpgrade(originalNoteId: string, pageRel: string): Promise<void> {
  const storage = getStorage();
  const originalRel = decodeId(originalNoteId);
  try {
    const raw = await readOrNull(pageRel, true);
    await storage.move(pageRel, originalRel);
    const assetsTo = getAssetsDirPath(pageRel);
    const assetsFrom = getAssetsDirPath(originalRel);
    if (assetsTo !== assetsFrom) {
      try {
        await storage.move(assetsTo, assetsFrom);
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }
    if (raw !== null) {
      const parsed = parseNote(raw, baseName(originalRel), Date.now());
      const restoredBody = rewriteAssetRefs(parsed.body, assetsDirName(pageRel), assetsDirName(originalRel));
      if (restoredBody !== parsed.body) {
        const meta: NoteMeta = {
          id: parsed.id,
          title: parsed.title,
          created: parsed.created,
          updated: parsed.updated,
          tags: parsed.tags,
          deleted_from: parsed.deleted_from,
          deleted_at: parsed.deleted_at,
        };
        await storage.write(originalRel, serializeNote(meta, restoredBody));
      }
    }
    migrateExcerptKey(pageRel, originalRel);
    // 恢复到单文件后，新建的容器目录若已空就顺手删掉，避免下次再移入时被「已有同名目录」拦住
    const pageDir = parentOf(pageRel);
    if (pageDir) {
      try {
        const leftover = await storage.list(pageDir);
        if (leftover.length === 0) await storage.delete(pageDir);
      } catch {
        /* 尽力而为 */
      }
    }
    invalidateTree();
  } catch {
    // 回滚尽力而为，不掩盖原始错误
  }
}

/** 从当前目录树给单个目录拼 FolderDTO（移动/幂等返回用，字段口径与 foldersApi.list 一致） */
function folderDtoOfPath(data: Tree, dirPath: string): FolderDTO {
  const entry = data.dirs.find((dir) => dir.path === dirPath);
  let noteCount = 0;
  for (const note of data.notes) {
    if (parentOf(note.path) === dirPath) noteCount += 1;
  }
  const parent = parentOf(dirPath);
  const page = data.pages.get(dirPath);
  const mtime = entry?.mtime || Date.now();
  return {
    id: encodeId(dirPath),
    parent_id: parent ? encodeId(parent) : null,
    name: lastSegment(dirPath),
    created_at: mtime,
    updated_at: mtime,
    note_count: noteCount,
    page_id: page ? publicId(page.path) : null,
    parent_note_id: parentNoteIdOf(data, dirPath),
  };
}

/** 某目录下直系笔记数（普通笔记 + 作为页面的子目录），与统一后的「子笔记」口径一致 */
function childNoteCountOf(data: Tree, dir: string): number {
  let count = 0;
  for (const note of data.notes) {
    if (parentOf(note.path) === dir) count += 1;
  }
  for (const dirRel of data.pages.keys()) {
    if (dirRel && parentOf(dirRel) === dir) count += 1;
  }
  return count;
}

/**
 * 解析搜索框里的筛法：`tag:xxx`（可多个，全部满足）、`in:xxx`（文件夹名/路径片段，可多个）。
 * 其余文字仍按原来的整串关键词交给标题 / 正文 / 摘要匹配（保持旧行为）。
 */
function parseSearchQuery(raw: string | undefined): { keyword: string; tags: string[]; inTerms: string[] } {
  const tags: string[] = [];
  const inTerms: string[] = [];
  if (!raw) return { keyword: '', tags, inTerms };
  let text = raw;
  text = text.replace(/(^|\s)tag:(?:"([^"]*)"|(\S+))/gi, (_m, lead: string, quoted?: string, bare?: string) => {
    const value = (quoted ?? bare ?? '').trim();
    if (value) tags.push(value);
    return lead;
  });
  text = text.replace(/(^|\s)in:(?:"([^"]*)"|(\S+))/gi, (_m, lead: string, quoted?: string, bare?: string) => {
    const value = (quoted ?? bare ?? '').trim();
    if (value) inTerms.push(value);
    return lead;
  });
  const keyword = text.trim().replace(/\s+/g, ' ').toLowerCase();
  return { keyword, tags, inTerms };
}

function matchesIn(term: string, row: NoteSummaryDTO): boolean {
  const raw = term.trim().toLowerCase();
  if (!raw) return true;
  if (raw === 'root' || raw === '未归类' || raw === '/') return row.folder_id === null;
  const rel = row.folder_id ? decodeId(row.folder_id).toLowerCase() : '';
  const norm = raw.replace(/\s*\/\s*/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm) return true;
  if (rel === norm || rel.startsWith(`${norm}/`)) return true;
  if (rel.split('/').includes(norm)) return true;
  if (row.path_label.toLowerCase().replace(/\s*\/\s*/g, '/').includes(norm)) return true;
  return false;
}

export const notesApi = {
  async list(query: NoteListQuery = {}): Promise<NoteListResult> {
    const limit = query.limit ?? NOTE_LIMITS.defaultPageSize;
    const offset = query.offset ?? 0;

    let rows: NoteSummaryDTO[];
    if (query.trash) {
      rows = await listTrash();
    } else {
      const data = await tree();
      // 页面（有 index.md 的目录）本身就是一篇笔记，跟普通笔记进同一个列表 ——
      // 列表页、搜索、文件夹详情都要能看到它
      rows = [
        ...data.notes.map((entry) => summaryOf(entry, data)),
        ...[...data.pages].map(([dirRel, entry]) => pageSummaryOf(dirRel, entry, data)),
      ];

      if (query.folder_id) {
        // 只算直系子级：与 FolderDTO.note_count 一个口径。
        // 含后代会让「这个文件夹有几篇」和「点进去看到几篇」对不上，
        // 批次 4 的 index.md 模型下递归更是错的。
        const folder = query.folder_id === 'root' ? '' : decodeId(query.folder_id);
        rows = rows.filter((row) => (row.folder_id ? decodeId(row.folder_id) : '') === folder);
      }
    }

    // 乐观删除：已经点了删除、后台还在处理的条目先不露面
    rows = rows.filter((row) => !isRemoving(decodeId(row.id)));

    const parsedQuery = parseSearchQuery(query.q);
    const tagTerms = [...parsedQuery.tags];
    const explicitTag = query.tag?.trim();
    if (explicitTag) tagTerms.push(explicitTag);
    for (const tag of tagTerms) rows = rows.filter((row) => row.tags.includes(tag));
    for (const term of parsedQuery.inTerms) rows = rows.filter((row) => matchesIn(term, row));

    if (parsedQuery.keyword) rows = await searchRows(rows, parsedQuery.keyword);

    rows.sort((a, b) => b.updated_at - a.updated_at);

    return {
      items: rows.slice(offset, offset + limit),
      total: rows.length,
      limit,
      offset,
    };
  },

  async create(input: { title?: string; content?: string; folder_id?: string | null }, options?: { deferTree?: boolean }) {
    const dir = input.folder_id ? decodeId(input.folder_id) : '';
    if (dir) await getStorage().ensureDir(dir);

    const title = input.title?.trim() || '未命名';
    const rel = await uniqueRel(dir, sanitize(title), '.md');
    const now = Date.now();
    // 标题以**落盘名字**为准：查重会补「 2」、非法字符会被替换，
    // 若 frontmatter 还写原名，列表、标题索引、打开的笔记会各说各话
    const meta: NoteMeta = { id: newNoteId(), title: titleOf(rel), created: now, updated: now, tags: [] };
    const body = input.content ?? '';

    await getStorage().write(rel, serializeNote(meta, body));
    // 批量导入传 deferTree：整批结束再统一失效一次，避免每篇都重建树/索引
    if (!options?.deferTree) invalidateTree();
    return { note: noteOf(rel, meta, body) };
  },

  /**
   * 新建子笔记（方案 A）：父笔记是普通单文件时先静默升级为页面形态，
   * 子笔记落到父笔记自己的页面目录下（不会再建到父笔记同级的兄弟位置）。
   * 返回 parent.id 可能已变化（upgraded=true），调用方需要同步当前打开的父笔记路由/状态。
   */
  async createChild(
    noteId: string,
    input: { title?: string; content?: string } = {},
  ): Promise<CreateChildResult> {
    const parent = await ensureNoteContainer(noteId);
    const title = input.title?.trim() || '未命名';
    const rel = await uniqueRel(parent.pageDir, sanitize(title), '.md');
    const now = Date.now();
    const meta: NoteMeta = { id: newNoteId(), title: titleOf(rel), created: now, updated: now, tags: [] };
    const body = input.content ?? '';
    await getStorage().write(rel, serializeNote(meta, body));
    invalidateTree();
    return {
      note: noteOf(rel, meta, body),
      parent: { id: parent.id, upgraded: parent.upgraded },
    };
  },

  /** 在笔记下新建子文件夹（必要时先静默升级父笔记为页面形态） */
  async createChildFolder(
    noteId: string,
    input: { name: string },
  ): Promise<CreateChildFolderResult> {
    const parent = await ensureNoteContainer(noteId);
    const rel = await uniqueRel(parent.pageDir, sanitize(input.name), '');
    await getStorage().mkdir(rel);
    invalidateTree();
    const now = Date.now();
    const folder: FolderDTO = {
      id: encodeId(rel),
      parent_id: encodeId(parent.pageDir),
      name: lastSegment(rel),
      created_at: now,
      updated_at: now,
      note_count: 0,
      page_id: null,
      parent_note_id: parent.id,
    };
    return { folder, parent: { id: parent.id, upgraded: parent.upgraded } };
  },

  /**
   * 列某篇笔记的直系子项：页面形态笔记 → 其页面目录下的子文件夹 + 子笔记（含子页面）；
   * 普通单文件笔记没有自己的容器 → 空表（不再把同级兄弟误当子项）。
   * 不返回该笔记自己的 index.md。
   */
  async listChildren(noteId: string): Promise<NoteChildrenResult> {
    const rel = decodeId(noteId);
    const pageDir = pageDirOf(rel);
    if (pageDir === null) return { folders: [], notes: [] };
    const data = await tree();
    const folders: FolderDTO[] = [];
    const notes: NoteSummaryDTO[] = [];

    for (const dir of data.dirs) {
      if (parentOf(dir.path) !== pageDir || data.pages.has(dir.path) || isRemoving(dir.path)) continue;
      folders.push({
        id: encodeId(dir.path),
        parent_id: encodeId(pageDir),
        name: dir.name,
        created_at: dir.mtime ?? 0,
        updated_at: dir.mtime ?? 0,
        note_count: childNoteCountOf(data, dir.path),
        page_id: null,
        parent_note_id: publicId(rel),
      });
    }
    for (const entry of data.notes) {
      if (parentOf(entry.path) !== pageDir || isRemoving(entry.path)) continue;
      notes.push(summaryOf(entry, data));
    }
    for (const [dirRel, entry] of data.pages) {
      if (dirRel === pageDir || parentOf(dirRel) !== pageDir || isRemoving(entry.path)) continue;
      notes.push(pageSummaryOf(dirRel, entry, data));
    }

    folders.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    notes.sort((a, b) => b.updated_at - a.updated_at);
    return { folders, notes };
  },

  /**
   * 把已有笔记移入另一篇笔记下（方案 A）。
   *
   * - 目标笔记是普通单文件时先静默升级为页面形态（`parent.id` 会变，`parent.upgraded=true`）；
   * - 源是普通 `.md`：连同附件目录移入目标页面目录；源是旧页面 `X/index.md`：整目录一起搬
   *   （index.md / 子笔记 / 子文件夹 / index.assets）；
   * - 重名走 `uniqueRel` 自动补后缀；标题未变时不重写正文/不改 created/updated；
   * - 禁止移入自己或自己的子孙：在升级目标之前先校验，失败零改动；
   * - 已在目标页面目录下（同一位置）按幂等 no-op 返回原 noteId。
   */
  async moveIntoNote(noteId: string, targetNoteId: string): Promise<MoveIntoNoteResult> {
    const sourceRel = decodeId(noteId);
    const targetRel = decodeId(targetNoteId);
    if (!sourceRel || !sourceRel.toLowerCase().endsWith('.md')) {
      throw new StorageError('other', '要移动的不是笔记', 400);
    }
    if (!targetRel || !targetRel.toLowerCase().endsWith('.md')) {
      throw new StorageError('other', '目标不是笔记', 400);
    }
    const sourceDir = pageDirOf(sourceRel);
    if (sourceRel === targetRel || (sourceDir !== null && targetRel.startsWith(`${sourceDir}/`))) {
      throw new StorageError('other', '不能把笔记移入它自己或它的子笔记', 400);
    }

    const storage = getStorage();
    const deferred = hasDeferredUpgrade(storage);
    if (!(await entityExists(sourceRel))) throw new StorageError('not_found', '笔记不存在', 404);
    if (!(await entityExists(targetRel))) throw new StorageError('not_found', '目标笔记不存在', 404);

    const parent = await ensureNoteContainer(targetNoteId);

    // 幂等：源已经直系挂在目标笔记的页面目录下（普通笔记或页面笔记）
    const currentContainer = sourceDir !== null ? parentOf(sourceDir) : parentOf(sourceRel);
    if (currentContainer === parent.pageDir) {
      return { parent: { id: parent.id, upgraded: parent.upgraded }, noteId };
    }

    let newRel: string;
    let targetDir = '';
    let oldTitle: string;
    let newTitle: string;
    if (sourceDir !== null) {
      oldTitle = lastSegment(sourceDir);
      const wantedDir = await uniqueRel(parent.pageDir, sanitize(oldTitle), '', undefined, true);
      newRel = `${wantedDir}/index.md`;
      targetDir = wantedDir;
      newTitle = lastSegment(wantedDir);
    } else {
      oldTitle = baseName(sourceRel);
      newRel = await uniqueRel(parent.pageDir, sanitize(oldTitle), '.md');
      newTitle = baseName(newRel);
    }
    const titleChanged = newTitle !== oldTitle;
    const rawBefore = titleChanged ? await readOrNull(sourceRel, true) : null;

    let noteMoved = false;
    let assetsMoved = false;
    try {
      if (sourceDir !== null) {
        // 页面笔记：整目录 MOVE（子笔记、子文件夹、index.assets 一起走）
        await storage.move(sourceDir, targetDir);
        noteMoved = true;
        if (titleChanged && rawBefore !== null) {
          const parsed = parseNote(rawBefore, oldTitle, Date.now());
          const meta: NoteMeta = {
            id: parsed.id,
            title: newTitle,
            created: parsed.created,
            updated: parsed.updated,
            tags: parsed.tags,
            deleted_from: parsed.deleted_from,
            deleted_at: parsed.deleted_at,
          };
          await storage.write(newRel, serializeNote(meta, parsed.body));
        }
      } else {
        await storage.move(sourceRel, newRel);
        noteMoved = true;
        const fromAssets = getAssetsDirPath(sourceRel);
        const toAssets = getAssetsDirPath(newRel);
        if (fromAssets !== toAssets) {
          await moveAssets(fromAssets, toAssets);
          assetsMoved = true;
        }
        if (titleChanged && rawBefore !== null) {
          const parsed = parseNote(rawBefore, oldTitle, Date.now());
          const body = rewriteAssetRefs(parsed.body, assetsDirName(sourceRel), assetsDirName(newRel));
          const meta: NoteMeta = {
            id: parsed.id,
            title: newTitle,
            created: parsed.created,
            updated: parsed.updated,
            tags: parsed.tags,
            deleted_from: parsed.deleted_from,
            deleted_at: parsed.deleted_at,
          };
          await storage.write(newRel, serializeNote(meta, body));
        }
      }
    } catch (error) {
      if (!deferred) {
        // 本地目录 / 裸 WebDAV 同步链路：尽力把源搬回原位，并回滚本次对目标的升级
        if (noteMoved) {
          try {
            if (sourceDir !== null) {
              await storage.move(targetDir, sourceDir);
            } else {
              if (assetsMoved) {
                try {
                  await moveAssets(getAssetsDirPath(newRel), getAssetsDirPath(sourceRel));
                } catch {
                  /* 回滚尽力而为 */
                }
              }
              await storage.move(newRel, sourceRel);
            }
          } catch {
            /* 同上 */
          }
        }
        if (parent.upgraded && (await entityExists(sourceRel).catch(() => false))) {
          await rollbackDirectUpgrade(targetNoteId, parent.pageRel);
        }
      }
      throw error;
    }

    if (sourceDir !== null) migrateExcerptPrefix(sourceDir, targetDir);
    else migrateExcerptKey(sourceRel, newRel);
    invalidateTree();
    if (titleChanged) void propagateRename(oldTitle, newTitle);

    return {
      parent: { id: parent.id, upgraded: parent.upgraded },
      noteId: encodeId(newRel),
    };
  },

  /**
   * 把本地这一版另存为一篇「冲突副本」，就放在原篇同一个目录。
   *
   * 策略与 Nextcloud / Dropbox / Syncthing 一致：不打断用户、不丢任何一版。
   * 原文随后由调用方拉云端那版覆盖，本地这版以带时间戳的新笔记留在列表里，
   * 想合并时两篇都打开看。
   *
   * 标题长度卡在 36 字：`sanitize` 会把整串截到 60，标题一长就会把「（冲突副本 …）」
   * 这段标记截掉，用户就分不出哪篇是副本了。
   */
  async forkConflictCopy(rel: string, raw: string): Promise<{ rel: string; title: string }> {
    const parsed = parseNote(raw, stemOf(rel), Date.now());
    const base = (titleOf(rel) || parsed.title || stemOf(rel)).trim().slice(0, 36);
    // 时间戳只到分钟，且不用冒号：冒号在 Windows 上是非法文件名字符，sanitize 会换成 -
    const title = `${base}（冲突副本 ${conflictStamp()}）`;
    const next = await uniqueRel(parentOf(rel), sanitize(title), '.md');

    const meta: NoteMeta = {
      // 副本是一篇独立笔记，给新的 id；沿用原 id 等于两篇笔记共用一个身份
      id: newNoteId(),
      title: titleOf(next),
      created: parsed.created || Date.now(),
      updated: Date.now(),
      tags: parsed.tags ?? [],
    };
    await getStorage().write(next, serializeNote(meta, parsed.body));
    invalidateTree();
    return { rel: next, title: meta.title };
  },

  /**
   * 新建一个**页面**：`<父目录>/<名字>/index.md`。
   *
   * 页面 = 目录 + index.md，所以是两步：建目录、写正文（WebDAV 没有多步原子操作）。
   */
  async createPage(input: { parent_dir?: string; title?: string; content?: string }) {
    const parent = input.parent_dir ?? '';
    if (parent) await getStorage().ensureDir(parent);

    const wanted = input.title?.trim() || '未命名';
    // avoidMdFile：页面名要避让同名的 X.md，不然「页面 X」与「笔记 X」并列摆着
    const dir = await uniqueRel(parent, sanitize(wanted), '', undefined, true);
    await getStorage().mkdir(dir);

    const now = Date.now();
    // 标题以**落盘的目录名**为准（查重可能补过后缀）
    const meta: NoteMeta = { id: newNoteId(), title: lastSegment(dir), created: now, updated: now, tags: [] };
    const body = input.content ?? '';
    const rel = `${dir}/index.md`;
    await getStorage().write(rel, serializeNote(meta, body));
    invalidateTree();
    return { note: noteOf(rel, meta, body) };
  },

  /**
   * 丢弃刚新建、用户还没动过的草稿（默认标题 + 空正文）退出时用：
   * 不保存、不进回收站，直接从本地与云端删掉。新建页面整目录删（只有 index.md）。
   */
  async discardDraft(id: string): Promise<void> {
    const rel = decodeId(id);
    const pageDir = pageDirOf(rel);
    await getStorage().delete(pageDir !== null ? pageDir : rel);
    invalidateTree();
  },

  /**
   * 笔记详情页正文下方要列的子项：**这篇笔记所在目录**里的直系条目。
   * 页面 → 它自己的目录；普通笔记 → 它所在的目录（子页面与它平级）。
   * 页面自己（那个 index.md）不出现在结果里。
   */
  async childrenOf(id: string): Promise<PageChild[]> {
    const rel = decodeId(id);
    const dir = containerDirOf(rel);
    const entries = await listDir(dir);
    const out: PageChild[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.') || isAssetsDir(entry.name) || isRemoving(entry.path)) continue;
      if (entry.isDirectory) {
        const isPage = await hasIndexFile(entry.path);
        out.push({
          kind: isPage ? 'page' : 'folder',
          id: isPage ? encodeId(`${entry.path}/index.md`) : encodeId(entry.path),
          title: entry.name,
          updated_at: entry.mtime ?? 0,
          excerpt: '',
        });
      } else if (
        entry.name.toLowerCase().endsWith('.md') &&
        // 别把「这篇」自己列成它自己的子项（普通笔记的落点就是它所在的目录）
        entry.path !== rel &&
        !isPageFile(entry.path)
      ) {
        out.push({
          kind: 'note',
          id: encodeId(entry.path),
          title: baseName(entry.path),
          updated_at: entry.mtime ?? 0,
          excerpt: cachedExcerpt(entry),
        });
      }
    }

    // 先页面 / 文件夹（按名），后笔记（新的在前）—— 与列表页、侧栏同一个口味
    out.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'note' ? 1 : -1;
      return a.kind === 'note'
        ? b.updated_at - a.updated_at
        : a.title.localeCompare(b.title, 'zh');
    });
    return out;
  },

  /**
   * 搜索冷缓存渐进补齐：循环分批补齐所有尚未落盘正文的笔记，返回本次共补了几篇；
   * 全部缓存好返回 0。每批都 bump 一次数据版本，界面可随批刷新并在最后一批后收敛到全集。
   */
  async hydrateSearchBodies(): Promise<number> {
    const extras = getStorage() as StorageAdapter & CacheExtras;
    let total = 0;
    for (let round = 0; round < 200; round += 1) {
      const done = await hydrateExcerpts(20);
      if (done <= 0) break;
      total += done;
      extras?.bumpData?.();
    }
    return total;
  },

  /**
   * 当前笔记（或其全部）未处理的冲突快照。没有缓存层的模式（本地目录 / 裸 WebDAV）
   * 不会产生快照，恒返回空表。
   */
  async conflicts(noteId?: string): Promise<ConflictSnapshotDTO[]> {
    const extras = cacheExtras();
    if (!extras?.conflictSnapshots) return [];
    const noteRel = noteId ? decodeId(noteId) : undefined;
    const snaps = await extras.conflictSnapshots(noteRel);
    return snaps.map(snapshotToDTO);
  },

  async getConflict(id: string): Promise<ConflictSnapshotDTO> {
    const extras = cacheExtras();
    const snap = extras?.conflictSnapshot ? await extras.conflictSnapshot(id) : null;
    if (!snap) throw new StorageError('not_found', '冲突快照不存在或已处理', 404);
    return snapshotToDTO(snap);
  },

  /**
   * 处理一条冲突快照：
   *   - adopt-remote：用快照（对方那版）的 title/content 覆盖当前笔记（正常 update/push），再删快照；
   *     返回更新后的笔记 id（对方标题与本地不同时会改名换 id，调用方据此刷新路由）；
   *   - keep-local / dismiss：删快照，当前本地版本保持不动（之前已覆盖云端为主版本），返回 undefined。
   */
  async resolveConflict(
    id: string,
    action: 'adopt-remote' | 'keep-local' | 'dismiss',
  ): Promise<string | undefined> {
    const extras = cacheExtras();
    const snap = extras?.conflictSnapshot ? await extras.conflictSnapshot(id) : null;
    if (!snap) throw new StorageError('not_found', '冲突快照不存在或已处理', 404);
    let nextNoteId: string | undefined;
    if (action === 'adopt-remote') {
      const parsed = parseNote(snap.raw, baseName(snap.rel), snap.created_at);
      const res = await notesApi.update(encodeId(snap.rel), { title: parsed.title, content: parsed.body });
      nextNoteId = res.note.id;
    }
    await extras?.removeConflictSnapshot?.(id);
    invalidateTree();
    extras?.bumpData?.();
    return nextNoteId;
  },

  /** 后台同步状态（待补发数量 / 是否在 drain / 最近成功同步时间） */
  async syncStatus(): Promise<SyncStatus> {
    const extras = getStorage() as StorageAdapter & CacheExtras;
    if (typeof extras.syncStatus === 'function') return extras.syncStatus.call(extras);
    return { pending: 0, draining: false, lastSyncedAt: 0 };
  },

  /** 手动重试同步：结束退避、探离线态并立刻补发 outbox + dirty 正文 */
  async retrySync(): Promise<void> {
    const extras = getStorage() as StorageAdapter & CacheExtras;
    if (typeof extras.retrySync === 'function') await extras.retrySync.call(extras);
  },

  /**
   * 笔记名 → 笔记 id。`[[wiki]]` 链接的补全与解析都用它。
   * 从同一次目录遍历里算，不额外发请求；同名多篇时取**路径最浅**的那一篇（最靠外的）。
   */
  /**
   * 空闲回填一篇旧笔记的稳定 UUID 到文件：
   * 优先挑还没落盘缓存正文的笔记（文件里是否已有 id 未知）；读到后若缺 id，get() 会把索引里的
   * noteId 写进 frontmatter。每轮只做 1 篇，受后台余票保护。
   */
  async backfillOneNoteId(): Promise<boolean> {
    const extras = cacheExtras() as CacheExtras | null;
    const rows = extras?.noteRows?.();
    if (!rows) return false;
    const hit = Object.entries(rows).find(
      ([rel, row]) =>
        rel.toLowerCase().endsWith('.md') &&
        !rel.startsWith('.') &&
        !rel.startsWith('\\') &&
        !row.cached &&
        !row.dirty,
    );
    if (!hit) return false;
    try {
      await notesApi.get(publicId(hit[0]));
      return true;
    } catch {
      return false;
    }
  },

  async titleIndex(): Promise<Record<string, string>> {
    const extras = cacheExtras() as CacheExtras | null;
    const uuids = knownUuids();
    const TTL = 5 * 60_000;
    // 独立持久化的标题索引：5 分钟内直接复用，不必重启后重走全树；写/改名/搬家会把它作废
    const snap = await extras?.titleIndexSnapshot?.();
    if (snap && snap.at && Date.now() - snap.at < TTL && Object.keys(snap.titles).length) {
      const out: Record<string, string> = {};
      for (const [title, rel] of Object.entries(snap.titles)) out[title] = publicId(rel, uuids);
      return out;
    }
    const rows = entryTitles(await tree())
      .filter((row) => !isRemoving(row.rel))
      .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
    const out: Record<string, string> = {};
    const titles: Record<string, string> = {};
    for (const row of rows) {
      if (row.title in titles) continue;
      titles[row.title] = row.rel;
      out[row.title] = publicId(row.rel, uuids);
    }
    void extras?.saveTitleIndexSnapshot?.(titles);
    return out;
  },

  /**
   * 反向链接：谁的正文里提到了 `title`。
   *
   * 出链是在补摘要时顺手记进摘要缓存的（`CacheRow.l`），所以这里先确保缓存补齐、
   * 再从缓存派生 —— 不额外读任何一篇正文，也不落第二个索引文件（可随时重建）。
   *
   * 🔴 只补**一轮**（40 篇），不循环到补完为止：坚果云免费版限 600 请求 / 30 分钟，
   * 一循环就会在每次打开笔记时把整个仓库重读一遍，额度烧光之后同步直接 503
   * （表现出来是「笔记打不开」，不像限流）。缓存热的时候这一轮返回 0，一次请求都不发；
   * 冷缓存下反链是**逐步收敛**的 —— 列表页本来就在后台补摘要，多来几次就齐了。
   */
  async backlinks(title: string): Promise<Array<{ id: string; title: string }>> {
    await hydrateExcerpts();
    const out: Array<{ id: string; title: string }> = [];
    for (const row of entryTitles(await tree())) {
      if (row.title === title) continue;
      const link = cache()[row.rel]?.l;
      if (link?.some((name) => sameTitle(name, title))) out.push({ id: encodeId(row.rel), title: row.title });
    }
    return out.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
  },

  async get(id: string) {
    const rel = decodeId(id);
    // 打开笔记：有本地副本就先给副本，秒开；后台再对一次指纹（verify 这个必须开）
    const raw = await readOrNull(rel, true, true);
    if (raw === null) throw new StorageError('not_found', '笔记不存在', 404);
    const inTrash = rel.startsWith(`${TRASH_DIR}/`);
    /*
     * 标题 = 落盘名字（页面的名字是它所在的目录名）：与列表 / 标题索引 / `[[…]]` 同一口径。
     * 回收站里的文件名为「时间戳-随机-原标题.md」，原标题只存在 frontmatter 里，单独取回。
     */
    const parsed = parseNote(raw, inTrash ? baseName(rel) : titleOf(rel), Date.now());
    const title = inTrash ? parsed.title : titleOf(rel);
    const noteId = parsed.id ?? (cacheExtras() as CacheExtras | null)?.noteIdOfPath?.(rel) ?? newNoteId();
    /*
     * 旧笔记没有隐藏 id：打开时补一个写回去（只补一次，保留原有 created / updated）。
     * 写不回去（断网 / 只读）也不影响这次阅读，下次打开再补。
     */
    if (!parsed.id && !inTrash) {
      try {
        const stamped: NoteMeta = {
          id: noteId,
          title,
          created: parsed.created,
          updated: parsed.updated,
          tags: parsed.tags,
          deleted_from: parsed.deleted_from,
          deleted_at: parsed.deleted_at,
        };
        await getStorage().write(rel, serializeNote(stamped, parsed.body));
      } catch {
        // 补 id 失败不影响读
      }
    }
    const meta: NoteMeta = {
      id: noteId,
      title,
      created: parsed.created,
      updated: parsed.updated,
      tags: parsed.tags,
      deleted_from: parsed.deleted_from,
      deleted_at: parsed.deleted_at,
    };
    return { note: noteOf(rel, meta, parsed.body) };
  },

  /**
   * 保存。标题即文件名：标题变了就顺带移动文件（自动补重名后缀），
   * 因此返回的 note.id 可能和传入的 id 不同，调用方需要跟上。
   */
  /** 出现过哪些标签（侧栏用）。先补一次摘要缓存 —— 标签就是从那份缓存里来的，不额外发请求 */
  async tags(): Promise<Array<{ name: string; count: number }>> {
    // 把还没补过的补上：一次读回来的正文顺带解析出 tags，与列表摘要同一份缓存
    for (let round = 0; round < 20; round += 1) {
      if ((await hydrateExcerpts()) === 0) break;
    }
    const count = new Map<string, number>();
    for (const entry of allEntries(await tree())) {
      for (const tag of cachedTags(entry)) count.set(tag, (count.get(tag) ?? 0) + 1);
    }
    return [...count.entries()]
      .map(([name, n]) => ({ name, count: n }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  },

  async update(
    id: string,
    patch: { title?: string; content?: string; folder_id?: string | null; tags?: string[] },
  ) {
    const rel = decodeId(id);
    const raw = await readOrNull(rel, true);
    if (raw === null) throw new StorageError('not_found', '笔记不存在', 404);

    // 页面（…/index.md）在文件系统里是**一个目录**：改标题 = 重命名目录、换目录 = 移动目录。
    // folder_id 的语义两边一致 —— 都是「这篇笔记挂在哪个目录下」。
    const pageDir = pageDirOf(rel);
    const folderNow = pageDir === null ? parentOf(rel) : parentOf(pageDir);
    const parsed = parseNote(raw, titleOf(rel), Date.now());
    const oldTitle = titleOf(rel);

    const title = patch.title !== undefined ? patch.title.trim() || '无标题笔记' : oldTitle;
    let body = patch.content !== undefined ? patch.content : parsed.body;
    const folderNext =
      patch.folder_id !== undefined ? (patch.folder_id ? decodeId(patch.folder_id) : '') : folderNow;

    let target = rel;
    const stem = sanitize(title);
    const currentStem = pageDir === null ? stemOf(lastSegment(rel)) : lastSegment(pageDir);
    if (folderNext !== folderNow || stem !== currentStem) {
      if (folderNext !== folderNow && folderNext) await getStorage().ensureDir(folderNext);
      if (pageDir !== null) {
        // 一次 MOVE 带走整棵子树：子笔记、子页面、附件全在目录里
        const targetDir = await uniqueRel(folderNext, stem, '', pageDir, true);
        if (targetDir !== pageDir) {
          await getStorage().move(pageDir, targetDir);
          target = `${targetDir}/index.md`;
          invalidateTree();
        }
      } else {
        target = await uniqueRel(folderNext, stem, '.md', rel);
        if (target !== rel) {
          await getStorage().move(rel, target);
          // 附件目录与笔记同级，跟着一起走；标题变了，正文里指向它的引用也要改
          const fromDir = getAssetsDirPath(rel);
          const toDir = getAssetsDirPath(target);
          if (fromDir !== toDir) {
            await moveAssets(fromDir, toDir);
            const fromName = assetsDirName(rel);
            const toName = assetsDirName(target);
            if (fromName !== toName) body = rewriteAssetRefs(body, fromName, toName);
          }
          invalidateTree();
        }
      }
    }

    /*
     * 标题以**落盘名字**为准：查重会补「 N」后缀、非法字符会被替换。
     * frontmatter 若继续写用户输入的原名，下一次按标题索引就找不到这篇（`[[原名]]` 变红）。
     */
    const finalTitle = titleOf(target);
    const meta: NoteMeta = {
      id: parsed.id ?? newNoteId(),
      title: finalTitle,
      created: parsed.created,
      updated: Date.now(),
      tags: patch.tags ?? parsed.tags,
    };
    const written = await getStorage().write(target, serializeNote(meta, body));

    /*
     * 摘要 / 标签 / 出链顺手按新路径记好 —— 正文就在手上。
     * 只删不写的话，改名或搬家后列表那一行会空着摘要，直到下一轮后台补齐才回来。
     */
    const later = cache();
    delete later[rel];
    later[target] = {
      m: written.mtime ?? Date.now(),
      e: excerptOf(body),
      t: meta.tags,
      l: wikilinksIn(body),
    };
    persistCache();

    // 改名：把别的笔记里指向旧名字的 `[[…]]` 一起改成新名字。
    // 放在**改名已经落盘之后**，所以这里失败也不会让笔记处于半改状态。
    // 不阻塞当前操作：引用改写在后台逐篇补，用户看到的列表/标题已经更新了
    if (finalTitle !== oldTitle) void propagateRename(oldTitle, finalTitle);

    return { note: noteOf(target, meta, body) };
  },

  /** hard=true 为彻底删除；已经在回收站里的再删一次也等于彻底删除 */
  async remove(id: string, hard = false) {
    const rel = decodeId(id);
    const inTrash = rel.startsWith(`${TRASH_DIR}/`);

    if (hard || inTrash) {
      await getStorage().delete(rel);
      // 回收站里的附件目录按同一时间戳前缀配对，一起清掉
      await getStorage().delete(trashAssetsPath(rel));
      dropExcerptPrefix(rel);
      invalidateTree();
      return { hard: true };
    }

    // 页面：删一篇 = 删它**整个目录**（子笔记、子页面、附件都在里面），整棵进回收站
    const pageDir = pageDirOf(rel);
    if (pageDir !== null) {
      await foldersApi.trash(encodeId(pageDir));
      return { hard: false };
    }

    const raw = await readOrNull(rel, true);
    if (raw === null) return { hard: false };

    await getStorage().ensureDir(TRASH_DIR);
    const parsed = parseNote(raw, baseName(rel), Date.now());
    const now = Date.now();
    const oldTitle = titleOf(rel);
    const name = `${now}-${Math.random().toString(36).slice(2, 6)}-${baseName(rel)}.md`;
    const trashRel = `${TRASH_DIR}/${name}`;
    const meta: NoteMeta = {
      id: parsed.id ?? newNoteId(),
      title: oldTitle,
      created: parsed.created,
      updated: now,
      tags: parsed.tags,
      deleted_from: rel,
      deleted_at: now,
    };
    const trashText = serializeNote(meta, parsed.body);
    // 原文非空时回收站副本必须是完整内容：空壳 / 丢正文一律判失败，原文不动
    if (!trashText || (raw.trim().length > 0 && trashText.trim().length === 0)) {
      throw new StorageError('other', '删除失败：回收站副本内容为空，原文已保留', 500);
    }
    if (parsed.body.length > 0 && (trashText.length < parsed.body.length || !trashText.includes(parsed.body))) {
      throw new StorageError('other', '删除失败：回收站副本不完整，原文已保留', 500);
    }
    await getStorage().write(trashRel, trashText);
    // 写完读回核对：本地模式若出现「文件在但 0 字节 / 截断」，必须在此拦住，不能继续删原文
    let savedTrash: string | null = null;
    try {
      savedTrash = await readOrNull(trashRel, true);
    } catch {
      savedTrash = null;
    }
    if (savedTrash !== trashText) {
      try {
        await getStorage().delete(trashRel);
      } catch {
        /* 清理失败不掩盖原因 */
      }
      throw new StorageError('other', '删除失败：回收站副本写入不完整，原文已保留', 500);
    }

    /*
     * 顺序：回收站副本 → 附件搬家 → 删原文。
     * 原文留到最后删：前面任何一步失败，原文都还在，界面报「删除失败，条目已恢复」
     * 与磁盘状态一致；反过来（先删原文再搬附件）一旦搬附件抛错，就成了
     * 「原文没了却报了失败」的半截状态。
     */
    const fromAssets = getAssetsDirPath(rel);
    const toAssets = trashAssetsPath(trashRel);
    try {
      // 附件目录跟着进回收站，结构保持，恢复时再一起回来
      await moveAssets(fromAssets, toAssets);
    } catch (error) {
      // 附件没搬成：把刚写的回收站副本清掉（best-effort），原文原封不动留在原处
      try {
        await getStorage().delete(trashRel);
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
      throw error;
    }
    try {
      await getStorage().delete(rel);
    } catch (error) {
      // 原文没删掉：把附件与回收站副本尽量撤回，回到删除前的状态
      try {
        await moveAssets(toAssets, fromAssets);
        await getStorage().delete(trashRel);
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
      throw error;
    }
    dropExcerptPrefix(rel);
    invalidateTree();
    return { hard: false };
  },

  /**
   * 恢复。原位置已被占用就放弃 —— 不再自动改名，免得「恢复出来的东西悄悄换了名字」。
   * WebDAV 没有多步原子操作，附件失败时按 best-effort 回滚。
   */
  async restore(id: string) {
    return restoreNoteFile(decodeId(id));
  },
};

/* ------------------------------ 文件夹 API ------------------------------ */

export const foldersApi = {
  async list() {
    const data = await tree();
    const { notes, dirs, pages } = data;

    const countByDir = new Map<string, number>();
    for (const note of notes) {
      const dir = parentOf(note.path);
      countByDir.set(dir, (countByDir.get(dir) ?? 0) + 1);
    }

    const items: FolderDTO[] = dirs
      .filter((dir) => !isRemoving(dir.path))
      .map((dir) => {
        const parent = parentOf(dir.path);
        const page = pages.get(dir.path);
        return {
          id: encodeId(dir.path),
          parent_id: parent ? encodeId(parent) : null,
          name: dir.name,
          created_at: dir.mtime ?? 0,
          updated_at: dir.mtime ?? 0,
          // 直系 .md 数；页面自己的 index.md 不算（它代表这个目录本身）
          note_count: countByDir.get(dir.path) ?? 0,
          // 目录里有 index.md → 这个目录是一个**页面**，给出那篇笔记的 id
          page_id: page ? publicId(page.path) : null,
          parent_note_id: parentNoteIdOf(data, dir.path),
        };
      });
    items.sort((a, b) => a.name.localeCompare(b.name, 'zh'));

    return { items };
  },

  async create(input: { name: string; parent_id?: string | null }) {
    const parent = input.parent_id ? decodeId(input.parent_id) : '';
    // 与 rename 同一套查重：撞名自动补「 2」后缀，不再静默复用既有目录
    // （mkdir 把 405 当成功，原来撞名会悄悄指向已有目录）
    const rel = await uniqueRel(parent, sanitize(input.name), '');
    await getStorage().mkdir(rel);
    invalidateTree();
    const parentFull = parentOf(rel);
    return {
      folder: {
        id: encodeId(rel),
        parent_id: parentFull ? encodeId(parentFull) : null,
        // 真实落盘的末段名（查重可能补过后缀），不能拿用户输入的原名糊弄调用方
        name: rel.slice(rel.lastIndexOf('/') + 1),
        created_at: Date.now(),
        updated_at: Date.now(),
        note_count: 0,
        // 刚建的目录一定是空的，不可能是页面
        page_id: null,
      } satisfies FolderDTO,
    };
  },

  async rename(id: string, name: string) {
    const rel = decodeId(id);
    const parent = parentOf(rel);
    const oldName = lastSegment(rel);
    // 必须把自己排除掉，否则「改成同名」会被当成重名冲突，多出一个「名字 2」
    const target = await uniqueRel(parent, sanitize(name), '', rel);
    if (target !== rel) await getStorage().move(rel, target);
    invalidateTree();
    const finalName = lastSegment(target);
    const isPage = await hasIndexFile(target);
    /*
     * 页面（目录里有 index.md）改名：页面就是一篇笔记，标题跟目录名走。
     * 把 frontmatter 的 title 同步成新目录名，并把别处指向旧页面名的 `[[…]]` 一起改掉 ——
     * 否则改名后所有 `[[旧页面名]]` 立刻变红。
     */
    if (isPage && finalName !== oldName) {
      try {
        const pageRel = `${target}/index.md`;
        const raw = await readOrNull(pageRel, true);
        if (raw !== null) {
          const parsed = parseNote(raw, finalName, Date.now());
          const meta: NoteMeta = {
            id: parsed.id ?? newNoteId(),
            title: finalName,
            created: parsed.created,
            updated: parsed.updated,
            tags: parsed.tags,
            deleted_from: parsed.deleted_from,
            deleted_at: parsed.deleted_at,
          };
          await getStorage().write(pageRel, serializeNote(meta, parsed.body));
        }
      } catch {
        // 页面 frontmatter 没写上也不影响目录已经改好；标题读出来仍按目录名
      }
      void propagateRename(oldName, finalName);
    }
    return {
      folder: {
        id: encodeId(target),
        parent_id: parent ? encodeId(parent) : null,
        // 真实落盘的末段名（查重可能补过后缀），不能拿 sanitize(name) 糊弄调用方
        name: finalName,
        created_at: Date.now(),
        updated_at: Date.now(),
        note_count: 0,
        page_id: isPage ? publicId(`${target}/index.md`) : null,
      } satisfies FolderDTO,
    };
  },

  /**
   * 把整个目录搬到另一个父目录下 —— 子目录、笔记、`.assets` 都跟着走。
   *
   * 与 rename 是同一段逻辑，只差目标父目录。搬家用 WebDAV 的 MOVE，**一个请求搬完整棵子树**
   * （服务器侧是集合的递归移动），所以不像 remove() 那样要逐个子项搬；
   * 本地索引由缓存层的 repath() 整体换前缀，笔记行的 folder、目录集合都会跟着改。
   *
   * 目标父目录必然已存在（要么是根、要么是列表里选中的文件夹），所以不 ensureDir。
   */
  async move(id: string, parentId: string | null) {
    const from = decodeId(id);
    if (!from) throw new StorageError('other', '根目录不能移动', 400);

    const to = parentId ? decodeId(parentId) : '';
    if (to === from) throw new StorageError('other', '不能移动到它自己里面', 400);
    // 防环：目标落在自己的子树里，搬过去等于把自己连根摘掉。
    // 这条必须在数据层挡（UI 里不列出子目录只是顺手，不能当唯一防线）。
    if (to.startsWith(`${from}/`)) {
      throw new StorageError('other', '不能移动到它自己的子目录里', 400);
    }

    const stem = from.slice(from.lastIndexOf('/') + 1);
    // exclude 传自己：目标就是当前父目录时，自己不该被算成「重名」
    const target = await uniqueRel(to, stem, '', from);
    if (target !== from) await getStorage().move(from, target);
    invalidateTree();

    const parent = parentOf(target);
    return {
      newPath: target,
      newFolderId: encodeId(target),
      folder: {
        id: encodeId(target),
        parent_id: parent ? encodeId(parent) : null,
        // 落盘的才是真名：撞名时查重会补「 2」后缀，不能拿原名糊弄调用方
        name: target.slice(target.lastIndexOf('/') + 1),
        created_at: Date.now(),
        updated_at: Date.now(),
        note_count: 0,
        page_id: (await hasIndexFile(target)) ? publicId(`${target}/index.md`) : null,
      } satisfies FolderDTO,
    };
  },

  /**
   * 把已有纯文件夹整体移入某篇笔记下（方案 A）。
   * - 目标普通笔记先静默升级为页面形态（父 id 可能变化）；
   * - 文件夹整棵 MOVE（子文件夹/子笔记/页面/附件随行），重名自动补后缀；
   * - 页面目录（含 index.md 的旧页面）不是纯文件夹，应走 notesApi.moveIntoNote；
   * - 禁止移入自己/自己的子孙：升级目标之前先校验，失败零改动；已在目标下按幂等返回。
   */
  async moveIntoNote(folderId: string, targetNoteId: string): Promise<MoveFolderIntoNoteResult> {
    const folderRel = decodeId(folderId);
    const targetRel = decodeId(targetNoteId);
    if (!folderRel) throw new StorageError('other', '根目录不能移动', 400);
    if (folderRel.toLowerCase().endsWith('.md')) {
      throw new StorageError('other', '这是一篇笔记，不是纯文件夹，请用笔记移动', 400);
    }
    if (!targetRel || !targetRel.toLowerCase().endsWith('.md')) {
      throw new StorageError('other', '目标不是笔记', 400);
    }
    if (targetRel === folderRel || targetRel.startsWith(`${folderRel}/`)) {
      throw new StorageError('other', '不能把文件夹移入它自己或它的子笔记', 400);
    }

    const storage = getStorage();
    const deferred = hasDeferredUpgrade(storage);
    if (!(await entityExists(folderRel))) throw new StorageError('not_found', '文件夹不存在', 404);
    if (await hasIndexFile(folderRel)) {
      throw new StorageError('other', '这是一个页面笔记，不是纯文件夹，请用笔记移动', 400);
    }
    if (!(await entityExists(targetRel))) throw new StorageError('not_found', '目标笔记不存在', 404);

    const parent = await ensureNoteContainer(targetNoteId);
    if (parentOf(folderRel) === parent.pageDir) {
      const data = await tree();
      return {
        parent: { id: parent.id, upgraded: parent.upgraded },
        folder: folderDtoOfPath(data, folderRel),
      };
    }

    const oldName = lastSegment(folderRel);
    const newRel = await uniqueRel(parent.pageDir, sanitize(oldName), '', undefined);
    try {
      await storage.move(folderRel, newRel);
    } catch (error) {
      if (
        !deferred &&
        parent.upgraded &&
        (await entityExists(folderRel).catch(() => false))
      ) {
        await rollbackDirectUpgrade(targetNoteId, parent.pageRel);
      }
      throw error;
    }

    migrateExcerptPrefix(folderRel, newRel);
    invalidateTree();
    let folder: FolderDTO;
    try {
      const data = await tree();
      folder = folderDtoOfPath(data, newRel);
    } catch {
      const parentDir = parentOf(newRel);
      folder = {
        id: encodeId(newRel),
        parent_id: parentDir ? encodeId(parentDir) : null,
        name: lastSegment(newRel),
        created_at: Date.now(),
        updated_at: Date.now(),
        note_count: 0,
        page_id: null,
        parent_note_id: parent.id,
      };
    }
    return { parent: { id: parent.id, upgraded: parent.upgraded }, folder };
  },

  /** 只解散文件夹：里面内容逐个上移到父级，再删掉这个空目录 */
  async remove(id: string) {
    const rel = decodeId(id);
    const parent = parentOf(rel);
    const children = (await listDir(rel)).filter((entry) => !entry.name.startsWith('.'));

    await mapLimited(children, 3, async (child) => {
      const ext = child.isDirectory ? '' : '.md';
      const target = await uniqueRel(parent, stemOf(child.name), ext);
      await getStorage().move(child.path, target);
    });

    await getStorage().delete(rel);
    invalidateTree();
    return { moved_to: parent ? encodeId(parent) : null };
  },

  /**
   * 删除文件夹：**整棵子树作为一个整体**进 `.trash`。
   *
   * 一次 WebDAV MOVE 搬完整棵（服务端递归移动集合），所以不像解散那样要逐个子项搬。
   * 落点叫 `YYYYMMDD-HHMMSS_原名`：时间戳既是给人看的，也是回收站排序 / 30 天计时用的。
   * 原路径写进条目里的 `.donote-origin` —— 恢复时靠它回原位（目录名本身只有一个末段名，
   * 光看名字不知道它原来挂在谁下面）。
   */
  async trash(id: string) {
    const rel = decodeId(id);
    if (!rel) throw new StorageError('other', '根目录不能删除', 400);

    await getStorage().ensureDir(TRASH_DIR);
    const entry = await uniqueTrashEntry(`${stampName()}_${rel.slice(rel.lastIndexOf('/') + 1)}`);
    const at = `${TRASH_DIR}/${entry}`;

    await getStorage().move(rel, at);
    await getStorage().write(`${at}/${ORIGIN_FILE}`, rel);
    dropExcerptPrefix(rel);
    invalidateTree();
    return { entry, path: at };
  },
};

/* ------------------------------ 单篇恢复（笔记 / 文件夹条目共用） ------------------------------ */

/** 把 `.trash` 下的一个 .md 恢复回 frontmatter 记的原路径 */
async function restoreNoteFile(rel: string): Promise<{ note: NoteDTO }> {
  const raw = await readOrNull(rel, true);
  if (raw === null) throw new StorageError('not_found', '笔记不存在', 404);

  const parsed = parseNote(raw, baseName(rel), Date.now());
  const target = parsed.deleted_from;
  if (!target) throw new StorageError('other', '这个文件不在回收站里', 400);

  // 前置校验：原路径上不能已经有东西，否则什么都不动（本地索引判断，不等网络）
  if (await targetTaken(target)) {
    throw new StorageError('conflict', '原位置已有同名文件，恢复已放弃', 409);
  }

  const dir = parentOf(target);
  if (dir) await getStorage().ensureDir(dir);

  const meta: NoteMeta = {
    id: parsed.id ?? newNoteId(),
    title: titleOf(target),
    created: parsed.created,
    updated: Date.now(),
    tags: parsed.tags,
  };
  const written = await getStorage().write(target, serializeNote(meta, parsed.body));

  // 附件目录跟着回来；失败就把刚恢复的笔记撤回去，不留半截状态
  try {
    await moveAssets(trashAssetsPath(rel), getAssetsDirPath(target));
  } catch (error) {
    await getStorage().delete(target);
    const reason = error instanceof Error ? error.message : String(error);
    throw new StorageError('other', `附件恢复失败，已回滚：${reason}`, 0);
  }

  await getStorage().delete(rel);
  // 摘要 / 标签 / 出链按恢复后的路径记好：恢复出来那一条在列表里不至于摘要空着
  const later = cache();
  delete later[rel];
  later[target] = {
    m: written.mtime ?? Date.now(),
    e: excerptOf(parsed.body),
    t: meta.tags,
    l: wikilinksIn(parsed.body),
  };
  persistCache();
  invalidateTree();
  return { note: noteOf(target, meta, parsed.body) };
}

/* ------------------------------ 回收站：顶层条目 + 树 ------------------------------ */

/**
 * 回收站里的东西按**顶层条目**组织：一次删除动作产生一个条目。
 *
 *   删一篇笔记 → `.trash/1791950000000-ab12-标题.md`        （既有方案，时间在 frontmatter）
 *   删一个文件夹 → `.trash/20261014-143022_框架笔记/`        （整棵子树，时间在条目名里）
 *                   框架笔记.md / 子笔记A.assets/ / 子笔记B/子笔记B.md
 *
 * 时间只有顶层条目有，下面的子项全都继承它 —— 30 天到期是**整条一起清**。
 * 单独恢复 / 单独彻底删除一个子项之后，剩下的子项仍然按原来的时间算（不重新计时）。
 */
const ORIGIN_FILE = '.donote-origin';

export type TrashKind = 'note' | 'folder';

export interface TrashChild {
  /** 相对所属顶层条目的路径，例如 `子笔记B/子笔记B.md` */
  rel: string;
  /** 相对同步根的路径，例如 `.trash/20261014-143022_框架/子笔记B/子笔记B.md` */
  path: string;
  kind: TrashKind;
  title: string;
  children: TrashChild[];
}

export interface TrashEntry {
  /** `.trash` 下的名字 */
  entry: string;
  /** 相对同步根的路径，即 `.trash/<entry>` */
  path: string;
  kind: TrashKind;
  /**
   * 物理形态：'file' = 单文件笔记；'dir' = 目录条目（含旧页面 / 升级后的带子项笔记 / 文件夹）。
   * 语义 kind 与形态 form 分开：带 index.md 的目录语义上是笔记，但物理上仍是目录。
   */
  form?: 'file' | 'dir';
  title: string;
  /** 顶层条目的删除时间 */
  deletedAt: number;
  /** 恢复后回到哪（相对同步根） */
  origin: string;
  children: TrashChild[];
}

/** `YYYYMMDD-HHMMSS`，本地时间。给用户看的，也是文件夹条目的时间来源 */
function stampName(date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** 从文件夹条目名里读回时间。认不出来（老条目 / 手改名）就用目录自身的 mtime */
function parseStamp(name: string): number | null {
  const hit = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_/.exec(name);
  if (!hit) return null;
  const at = new Date(
    Number(hit[1]),
    Number(hit[2]) - 1,
    Number(hit[3]),
    Number(hit[4]),
    Number(hit[5]),
    Number(hit[6]),
  ).getTime();
  return Number.isFinite(at) ? at : null;
}

/**
 * 删除时间统一成毫秒；认不出来 / 非正数一律返回 0（未知）。
 *
 * 0 的含义是「不知道多久以前删的」，自动清理绝不能把它当成已过期：
 * 宁可留着让用户手动删，也不能因为读不到时间就把最近删的东西清掉。
 * < 1e12 的值按秒级 Unix 时间戳兼容（×1000）—— 旧数据 / 外部工具可能写秒。
 */
function normalizeDeletedAt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value < 1e12 ? Math.round(value * 1000) : value;
}

/**
 * 从回收站条目名里读删除时间。
 * 笔记：`<13 位毫秒 / 10 位秒>-<随机>-标题.md`；文件夹：`YYYYMMDD-HHMMSS_名字`。
 * 正文 / frontmatter 读不到时这是最可靠的兜底。
 */
function stampFromTrashName(name: string): number {
  const numeric = /^(\d{10,13})-/.exec(name);
  if (numeric) {
    const at = normalizeDeletedAt(Number(numeric[1]));
    if (at) return at;
  }
  return normalizeDeletedAt(parseStamp(name));
}

/** 同一秒删两个同名文件夹时不覆盖：补 ` 2`、` 3`… */
async function uniqueTrashEntry(base: string): Promise<string> {
  // 走本地索引：这一刻刚写进 `.trash` 的副本已经在索引里，等云端列目录会白排 3 秒队
  const taken = new Set((await listDir(TRASH_DIR)).map((entry) => entry.name));
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${base} ${n}`;
    n += 1;
  }
  return candidate;
}

function lastSegment(rel: string): string {
  return rel.slice(rel.lastIndexOf('/') + 1);
}

/** 读子项（跳过点开头的与 .assets —— 附件跟着它那篇笔记走，不单独成节点） */
async function readTrashChildren(dir: string, prefix = '', depth = 0): Promise<TrashChild[]> {
  if (depth > 6) return [];
  const entries = (await listDir(dir)).filter(
    (entry) => !entry.name.startsWith('.') && !isRemoving(entry.path),
  );
  const out: TrashChild[] = [];

  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      if (isAssetsDir(entry.name)) continue;
      out.push({
        rel,
        path: entry.path,
        kind: 'folder',
        title: entry.name,
        children: await readTrashChildren(entry.path, rel, depth + 1),
      });
    } else if (entry.name.toLowerCase().endsWith('.md')) {
      out.push({ rel, path: entry.path, kind: 'note', title: stemOf(entry.name), children: [] });
    }
  }

  out.sort((a, b) =>
    a.kind === b.kind ? a.title.localeCompare(b.title, 'zh') : a.kind === 'folder' ? -1 : 1,
  );
  return out;
}

/**
 * 列回收站顶层条目（新的在前）。笔记条目的标题 / 时间取自 frontmatter ——
 * 与既有的 `list({trash:true})` 同一口径，两个视图不会各说各话。
 */
/**
 * 回收站副本读不到正文时的标题兜底：
 * 去掉 `.trash/<毫秒时间戳>-<4位随机>-` 前缀，只留原标题（曾出现标题带前缀的观感问题）。
 */
function stripTrashStamp(stem: string): string {
  return stem.replace(/^\d{10,}-[a-z0-9]{4}-/i, '') || stem;
}

export async function listTrashEntries(): Promise<TrashEntry[]> {
  let entries: DirEntry[];
  try {
    entries = await listDir(TRASH_DIR);
  } catch {
    return [];
  }

  const rows = await mapLimited(entries, 4, async (entry): Promise<TrashEntry | null> => {
    if (entry.name.startsWith('.') || isRemoving(entry.path)) return null;

    if (entry.isDirectory) {
      // 笔记的附件目录也躺在 .trash 里（`<前缀>.assets`），它不是独立条目
      if (isAssetsDir(entry.name)) return null;
      // preferCache：软删那一刻就写过一份副本，这里不必再 GET 一次（回收站条目多时省下的很明显）
      const origin = (await readOrNull(`${entry.path}/${ORIGIN_FILE}`, true))?.trim();
      const title = entry.name.replace(/^\d{8}-\d{6}_/, '') || entry.name;
      return {
        entry: entry.name,
        path: entry.path,
        kind: 'folder',
        form: 'dir',
        title,
        deletedAt: stampFromTrashName(entry.name) || normalizeDeletedAt(entry.mtime),
        origin: origin || title,
        children: await readTrashChildren(entry.path),
      };
    }

    if (!entry.name.toLowerCase().endsWith('.md')) return null;
    const raw = await readOrNull(entry.path, true);
    const parsed = raw ? parseNote(raw, baseName(entry.path), entry.mtime ?? 0) : null;
    return {
      entry: entry.name,
      path: entry.path,
      kind: 'note',
      form: 'file',
      title: parsed?.title ?? stripTrashStamp(baseName(entry.path)),
      // frontmatter 没写 / 读不到正文时：退回文件名里的删除时间戳，再退回目录项 mtime；都没有就是 0（未知）
      deletedAt:
        normalizeDeletedAt(parsed?.deleted_at) ||
        stampFromTrashName(entry.name) ||
        normalizeDeletedAt(entry.mtime),
      origin: parsed?.deleted_from ?? stripTrashStamp(baseName(entry.path)),
      children: [],
    };
  });

  return rows.filter((row): row is TrashEntry => row !== null).sort((a, b) => b.deletedAt - a.deletedAt);
}

/**
 * 一篇被删的笔记是否带着有内容的附件目录。
 *
 * 单独恢复这样的笔记要**先问一句**：用户不一定知道附件会跟着回去。
 * 只看「目录在不在、里面有没有东西」，不判断附件有没有被正文引用 —— 那要读正文，
 * 而「.assets 里躺着一张图」本身就是「这一篇带附件」最直接的证据。
 */
export async function trashNoteHasAssets(entryPath: string): Promise<boolean> {
  const dir = trashAssetsPath(entryPath);
  try {
    return (await listDir(dir)).length > 0;
  } catch {
    return false;
  }
}

async function restoreFolderEntry(entry: TrashEntry): Promise<void> {
  const target = entry.origin;
  // 与单篇恢复一个口径：原位置被占了就放弃，不自动改名也不落到别处
  if (await targetTaken(target)) {
    throw new StorageError('conflict', `「${lastSegment(target)}」已存在，恢复已放弃`, 409);
  }
  const parent = parentOf(target);
  if (parent) await getStorage().ensureDir(parent);

  await getStorage().move(entry.path, target);
  // 条目里的记账文件不该留在用户目录里；删不掉也不影响内容
  try {
    await getStorage().delete(`${target}/${ORIGIN_FILE}`);
  } catch {
    /* 点开头的文件不进任何列表，留着也无害 */
  }
  invalidateTree();
}

/** 恢复整条（笔记 → 回 frontmatter 记的原路径；文件夹 → 整棵回原位） */
export async function restoreTrashEntry(entry: TrashEntry): Promise<void> {
  if (entry.kind === 'note') {
    await restoreNoteFile(entry.path);
    return;
  }
  await restoreFolderEntry(entry);
}

/**
 * 恢复顶层条目里的**单个子项**。
 *
 * 原父目录还在就回原处，不在（多半是它所属的文件夹还在回收站里）就落到根 —— 这是任务书
 * 定的规则，不自动造父目录。笔记带着同名 `.assets` 一起走。
 * 恢复出去的这一项离开回收站，时间约束随之解除。
 */
export async function restoreTrashChild(entry: TrashEntry, child: TrashChild): Promise<void> {
  const from = child.path;
  const wanted = `${entry.origin}/${child.rel}`;
  const parent = parentOf(wanted);
  const target = parent && (await targetTaken(parent)) ? wanted : lastSegment(wanted);

  if (await targetTaken(target)) {
    throw new StorageError('conflict', `「${lastSegment(target)}」已存在，恢复已放弃`, 409);
  }
  const targetDir = parentOf(target);
  if (targetDir) await getStorage().ensureDir(targetDir);

  await getStorage().move(from, target);

  if (child.kind === 'note') {
    try {
      await moveAssets(getAssetsDirPath(from), getAssetsDirPath(target));
    } catch (error) {
      await getStorage().delete(target);
      const reason = error instanceof Error ? error.message : String(error);
      throw new StorageError('other', `附件恢复失败，已回滚：${reason}`, 0);
    }
  }
  invalidateTree();
}

/** 彻底删除整条（文件夹条目连同整棵子树） */
export async function purgeTrashEntry(entry: TrashEntry): Promise<void> {
  await getStorage().delete(entry.path);
  if (entry.kind === 'note') await getStorage().delete(trashAssetsPath(entry.path));
  invalidateTree();
}

/** 彻底删除顶层条目里的单个子项 */
export async function purgeTrashChild(child: TrashChild): Promise<void> {
  await getStorage().delete(child.path);
  if (child.kind === 'note') await getStorage().delete(trashAssetsPath(child.path));
  invalidateTree();
}

/**
 * 按顶层条目的 deletedAt 清掉到期的东西（设置页的「回收站自动清理」）。
 *
 * 静默：能删几条删几条，被限流（503）就停下 —— 下一次触发时接着清，不当成错误报给用户。
 * 一次清多项之间留间隔，别把免费版的 600 请求 / 30 分钟撞满。
 *
 * `known` = 调用方**手上已经有一份**回收站列表（回收站页刚列完）。
 * 传进来就别再列一遍：列一次每条约 1 个请求，接口是 3.2 秒一个，白花半分钟。
 */
export async function purgeExpiredTrash(days: number, known?: TrashEntry[]): Promise<number> {
  if (!(days > 0)) return 0;
  const deadline = Date.now() - days * 24 * 60 * 60 * 1000;
  // 只清「明确过期」的：deletedAt 为 0（时间未知）或非法值的一律跳过，绝不把未知当过期
  const expired = (known ?? (await listTrashEntries())).filter((entry) => {
    const at = normalizeDeletedAt(entry.deletedAt);
    return at > 0 && at <= deadline;
  });

  let done = 0;
  for (const entry of expired) {
    try {
      await purgeTrashEntry(entry);
      done += 1;
    } catch (error) {
      // 限流（503 BlockedTemporarily）停下等下次；其它错误也不打断后续条目
      if (error instanceof StorageError && error.status === 503) break;
    }
    if (done) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return done;
}
