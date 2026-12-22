/**
 * 带本地缓存的存储装饰器。
 *
 * 主存储仍然是用户自己的网盘 —— 这一层只做三件事：
 *   1. 读：列表和正文都先给本地（秒开），后台再校验；网断了直接用本地，不往上抛错。
 *   2. 写：写云端成功就顺手更新副本；网断了写副本并标 dirty，等恢复联网再推。
 *   3. 列目录：本地已有这一层就直接返回，同时后台发一次 PROPFIND 对账。
 *
 * 「本地优先 + 后台校验」的判据：
 *   - 列表 / 打开笔记：有副本就先给副本，请求全部挪到后台，界面不等网络。
 *   - 校验用文件的 etag（坚果云给文件发真 etag，且内容变就变）；
 *     集合（目录）没有 etag，退回 getlastmodified，按秒比较。
 *   - 同一目录在 LIST_TTL_MS 内不重复校验 —— 坚果云 30 分钟只有 600 次配额。
 *   - 校验真的发现差异才 notifyData()，界面据此重取一次数据；没差异就静默。
 *
 * 刻意不做的事：
 *   - 不接管 move / delete / mkdir 的云端语义。这些是结构变更，半成功比失败更难收拾，
 *     断网时直接抛错，交给界面提示。本地索引跟着一起改，但那只是索引，不是事实来源。
 *   - 不承诺完全离线。只有「本机读过的」才在缓存里。
 *   - 不做写队列。「先写本地再后台推」是另一个量级的改动，本批次不碰。
 */
import { canUseBackgroundToken } from '@/storage/gate';
import { registerNoteIds } from '@/utils/note-id';
import { newNoteId } from '@/storage/frontmatter';
import type {
  BatchOperation,
  BatchResult,
  ConnectResult,
  DirEntry,
  FileStat,
  ListOptions,
  ReadOptions,
  StorageAdapter,
  StorageConfig,
  StorageKind,
  WriteContent,
  WriteResult,
} from '@/services/storage';
import { StorageError } from '@/services/storage';
import { expireBackoff, inBackoff } from '@/storage/backoff';
import { merge3 } from '@/utils/merge3';
import type { CacheStore } from './store';
import type { OutboxOp, OutboxUpgrade } from './outbox';
import {
  baseFile,
  binaryFile,
  emptyMeta,
  loadFolders,
  loadMeta,
  noteFile,
  saveFolders,
  saveMeta,
  type AttachmentRow,
  type CacheMeta,
  type NoteRow,
} from './meta';

function parentOf(rel: string): string {
  const at = rel.lastIndexOf('/');
  return at < 0 ? '' : rel.slice(0, at);
}

/** 去掉 .md 后缀的末段 */
function stemOf(name: string): string {
  return name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name;
}

/**
 * 目录里的 index.md —— 它代表**那个目录**（一个页面），标题要取目录名而不是「index」。
 * ⚠️ 同步根下的 `index.md` 不算（rel 里必须带目录前缀），与数据层的 isPageFile 同一口径。
 */
function isPageIndex(entry: DirEntry): boolean {
  return entry.name.toLowerCase() === 'index.md' && entry.path.includes('/');
}

function lastSegment(rel: string): string {
  return rel.slice(rel.lastIndexOf('/') + 1);
}

/** 请求根本没发出去 = 离线。只有这一类错误才有资格走缓存兜底 */
function isOffline(error: unknown): boolean {
  return error instanceof StorageError && error.code === 'unreachable';
}

/**
 * 这次写入失败要不要排进补传队列（离线 / 限流 / 服务端暂时不可用）。
 * 401 / 403 / 4xx 这类「再试也不会成」的错误不排队，照实抛给界面。
 */
function isQueueable(error: unknown): boolean {
  if (inBackoff()) return true;
  if (!(error instanceof StorageError)) return false;
  if (error.code === 'unreachable' || error.code === 'rate_limited') return true;
  return error.status === 0 || error.status === 429 || error.status >= 500;
}

/** 普通笔记升级为页面形态（dir/X.md → dir/X/index.md）的本地先改计划 */
export interface UpgradeNotePlan {
  from: string;
  to: string;
  assetsFrom: string;
  assetsTo: string;
  /** 附件引用改写过的新正文；未提供表示正文不变（只搬文件/目录） */
  body?: string;
}

/** 冲突快照（云端那一版，原样保存；展示 / 解决在 notes.ts 组装 DTO） */
export interface StoredConflictSnapshot {
  id: string;
  /** 冲突笔记当时的相对路径 */
  rel: string;
  created_at: number;
  /** 云端那一版的完整落盘文本（frontmatter + 正文） */
  raw: string;
}

function isNotFound(error: unknown): boolean {
  return error instanceof StorageError && (error.code === 'not_found' || error.status === 404);
}

/** 同一目录多久不重复校验。太短会把限流额度烧在反复切页上；跨进程保留，重开应用也算数 */
/* 被动列目录的校验 TTL：60 秒改成 3 分钟 —— 一次全库树遍历就有几十个目录，
   每 60 秒把每个目录都再 PROPFIND 一遍会把 600/30min 的额度吃光，用户点开未缓存笔记只能排长队。
   手动「立即重试 / 网络恢复」仍会 invalidateChecks() 立刻重新对账。 */
const LIST_TTL_MS = 180_000;
/** 后台校验的并行度。出网已被全局闸门压成串行，这里的 2 只是不让队列一条条空等 */
const CHECK_CONCURRENCY = 2;
/** 两次后台校验之间的最小间隔 */
const CHECK_GAP_MS = 150;
/**
 * 本地已删 / 已搬走的旧路径记多久墓碑。
 * 要覆盖「出站指令还在队列 / 刚补发完」的窗口：期间旧遍历或延迟到达的读取
 * 可能从云端拿回旧副本，绝不能让它们把旧路径重新写回索引。
 */
const TOMBSTONE_MS = 30_000;
/**
 * revalidate 把云端新版换进缓存后，旧缓存正文保留多久作为「打开中的编辑器可能仍以它为底」的合并基线。
 * 覆盖「后台换新 → 编辑器还没刷新 → 自动保存写出旧正文+新输入」的窗口（UI 静默期 3s + 防抖）。
 */
const SWAPPED_BASE_MS = 5_000;

/** 服务端 mtime 只到秒，本地写入给的是毫秒，比较前一律压到秒 */
function sameSecond(a: number, b: number): boolean {
  return a !== 0 && b !== 0 && Math.floor(a / 1000) === Math.floor(b / 1000);
}

export class CachedStorage implements StorageAdapter {
  get kind(): StorageKind {
    return this.inner.kind;
  }

  private meta: CacheMeta = emptyMeta('');
  private folders = new Set<string>();
  /** 已经成功列过的目录。只有列过，才敢拿它的结果删本地多出来的条目 */
  private listed = new Set<string>();
  private ready: Promise<void>;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dataTimer: ReturnType<typeof setTimeout> | null = null;
  private offline = false;
  private inflight = new Set<string>();
  /** 每个目录上次校验完成的时刻 */
  private checkedAt = new Map<string, number>();
  /** 后台校验队列（去重 + 限并发） */
  /** 独立标题索引快照：title → rel；落盘到缓存根 title-index.json */
  private titleSnapshotAt = 0;
  private titleSnapshot: Record<string, string> = {};
  private queue: string[] = [];
  private queued = new Set<string>();
  private checking = 0;
  private netHandler: (() => void) | null = null;
  private lifeHandler: (() => void) | null = null;
  /** 结构变更出站队列：本地已改、云端待补发。按 seq 先进先出 */
  private outbox: OutboxOp[] = [];
  private outboxSeq = 0;
  private outboxDraining: Promise<boolean> | null = null;
  /** 每篇笔记一条写入串行链：同一篇同时只允许一个 pushWrite 在途，后到的排队合并 */
  private writeQueues = new Map<string, Promise<void>>();
  /**
   * 同一路径的「缓存正文 / 索引行 / 基线 / 指纹」修改串行锁。
   * 只包本地状态提交（不包网络等待），保证任何时刻缓存正文、etag、base 成对一致，
   * 且 revalidate / write / acceptRemote / keepLocal / 结构操作不会互相穿插。
   */
  private pathLocks = new Map<string, Promise<void>>();
  /** 冲突快照：云端那一版，按笔记 rel 归类，持久化到 conflicts.json */
  private conflicts: StoredConflictSnapshot[] = [];
  /** 本地刚删除 / 搬走的旧路径根 → 记录时刻（见 TOMBSTONE_MS） */
  private tombstones = new Map<string, number>();
  /** 后台 revalidate 换掉缓存正文时留下的旧正文（短时间内作编辑器保存的三路合并基线） */
  private swappedBodies = new Map<string, { text: string; at: number }>();
  /** 后台有人等活了就敲一下（BackgroundWork 挂的），不用等 5 秒心跳 */
  private wake: (() => void) | null = null;

  constructor(
    private inner: StorageAdapter,
    private store: CacheStore,
    private root: string,
  ) {
    this.meta = emptyMeta(root);
    this.ready = this.hydrate().then(() => {
      // 每篇笔记默认都要有稳定 noteId：旧缓存里没有的先在本地索引分配，等空闲回填写入文件
      let assigned = false;
      for (const row of Object.values(this.meta.notes)) {
        if (!row.noteId) {
          row.noteId = newNoteId();
          assigned = true;
        }
      }
      if (assigned) this.scheduleSave();
      this.refreshNoteIdMap();
      this.watchNetwork();
      this.watchLifecycle();
      if (this.outbox.length) this.wake?.();
    });
  }

  setWake(fn: () => void): void {
    this.wake = fn;
  }

  private async hydrate(): Promise<void> {
    this.meta = await loadMeta(this.store, this.root);
    const folders = await loadFolders(this.store);
    for (const folder of folders.items) this.folders.add(folder);
    for (const folder of folders.listed) this.listed.add(folder);
    for (const [dir, at] of Object.entries(folders.checked)) this.checkedAt.set(dir, at);
    try {
      const raw = await this.store.read('outbox.json');
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      if (Array.isArray(parsed)) {
        this.outbox = parsed.filter((op): op is OutboxOp => {
          if (!op || typeof op !== 'object') return false;
          const kind = (op as OutboxOp).kind;
          if (typeof (op as OutboxOp).seq !== 'number') return false;
          if (!['move', 'delete', 'mkdir', 'put', 'upgrade'].includes(kind)) return false;
          if (kind === 'upgrade') {
            const up = op as unknown as Partial<OutboxUpgrade>;
            return (
              typeof up.from === 'string' &&
              typeof up.to === 'string' &&
              typeof up.assetsFrom === 'string' &&
              typeof up.assetsTo === 'string' &&
              typeof up.pushBody === 'boolean'
            );
          }
          return true;
        });
        this.outboxSeq = this.outbox.reduce((max, op) => Math.max(max, op.seq), 0);
      }
    } catch {
      this.outbox = [];
    }
    try {
      const raw = await this.store.read('conflicts.json');
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      this.conflicts = Array.isArray(parsed)
        ? parsed.filter(
            (item): item is StoredConflictSnapshot =>
              !!item &&
              typeof item === 'object' &&
              typeof (item as StoredConflictSnapshot).id === 'string' &&
              typeof (item as StoredConflictSnapshot).rel === 'string' &&
              typeof (item as StoredConflictSnapshot).created_at === 'number' &&
              typeof (item as StoredConflictSnapshot).raw === 'string',
          )
        : [];
    } catch {
      this.conflicts = [];
    }
  }

  private async persistConflicts(): Promise<void> {
    try {
      await this.store.write('conflicts.json', JSON.stringify(this.conflicts));
    } catch {
      // 快照落盘失败不影响本地主版本（内存里仍保留）
    }
  }

  private async persistOutbox(): Promise<void> {
    try {
      await this.store.write('outbox.json', JSON.stringify(this.outbox));
    } catch {
      // 出站队列写不进去不影响当前操作；页面退出前 flush 会再试
    }
  }

  private enqueueOp(
    op:
      | { kind: 'move'; from: string; to: string; sourceKnown?: boolean }
      | { kind: 'delete'; path: string }
      | { kind: 'mkdir'; path: string }
      | { kind: 'put'; path: string }
      | {
          kind: 'upgrade';
          from: string;
          to: string;
          assetsFrom: string;
          assetsTo: string;
          pushBody: boolean;
        },
  ): void {
    const full = { ...op, seq: ++this.outboxSeq, at: Date.now() } as OutboxOp;
    this.outbox.push(full);
    void this.persistOutbox();
    this.scheduleSave();
    this.wake?.();
  }

  outboxCount(): number {
    return this.outbox.length;
  }

  /** 本地索引里有没有这个路径（不碰网络） */
  localExists(path: string): boolean {
    if (this.meta.notes[path] || this.folders.has(path) || this.meta.attachments[path]) return true;
    const prefix = path ? `${path}/` : '';
    if (!prefix) return true;
    return (
      Object.keys(this.meta.notes).some((rel) => rel.startsWith(prefix)) ||
      [...this.folders].some((dir) => dir.startsWith(prefix)) ||
      Object.keys(this.meta.attachments).some((rel) => rel.startsWith(prefix))
    );
  }

  /** 附件（二进制）的本地索引行；没有就建一个 */
  private attachment(path: string): AttachmentRow {
    let row = this.meta.attachments[path];
    if (!row) {
      row = { mtime: 0 };
      this.meta.attachments[path] = row;
    }
    return row;
  }

  /** 把父目录链补进索引：新目录下的第一个附件写进来时，列目录也看得到它 */
  private ensureParents(folder: string): void {
    let acc = '';
    for (const seg of folder.split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      if (!this.folders.has(acc)) this.folders.add(acc);
    }
  }

  private async removeBinary(rel: string): Promise<void> {
    try {
      await this.store.removeBytes(binaryFile(rel));
    } catch {
      // 二进制缓存删不掉不影响主流程
    }
  }

  /* ------------------------------ 元数据维护 ------------------------------ */

  private row(rel: string): NoteRow {
    let row = this.meta.notes[rel];
    if (!row) {
      row = { title: '', folder: parentOf(rel), mtime: 0, etag: '', cached: false, dirty: false };
      this.meta.notes[rel] = row;
    }
    return row;
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.persist();
    }, 500);
  }

  /**
   * 页面要走（跳转 / 关闭）时，把还压在防抖里的索引落下去。
   *
   * `scheduleSave()` 排的是 500ms 后的写入，定时器随页面一起销毁 —— 这一笔就丢了。
   * 丢的后果不小：刚写完的笔记已经进了内存索引，但没落盘；下一页读到的是**旧索引**，
   * 而目录级 60 秒 TTL 又拦住了重新校验，于是列表里看不到那篇笔记。
   * （实测：创建笔记后立刻重载，不修这一笔就稳定复现空列表。）
   */
  private flushIndex(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    void this.persist();
  }

  /** 立刻落盘（退出前或关键节点用） */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dataTimer) {
      clearTimeout(this.dataTimer);
      this.dataTimer = null;
    }
    this.queue = [];
    this.queued.clear();
    await this.persist();
    await this.persistOutbox();
  }

  private async persist(): Promise<void> {
    this.refreshNoteIdMap();
    await saveMeta(this.store, this.meta);
    await saveFolders(this.store, [...this.folders], [...this.listed], this.checkedAt);
  }

  /** 「立即同步」用：把校验时间全部作废，下一轮把整棵树重新对一遍账 */
  invalidateChecks(): void {
    this.checkedAt.clear();
    this.queue = [];
    this.queued.clear();
  }

  private async readCache(rel: string): Promise<string | null> {
    try {
      return await this.store.read(noteFile(rel));
    } catch {
      return null;
    }
  }

  /** 从正文 frontmatter 取稳定 UUID（不引解析器，只认 id: 一行；取不到返回空串） */
  private static noteIdOf(text: string): string {
    if (!text.startsWith('---')) return '';
    const end = text.indexOf('\n---', 3);
    const head = end < 0 ? text.slice(0, 2000) : text.slice(0, end);
    const m = /(?:^|\n)id:[ \t]*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s\n]+))/.exec(head);
    return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  }

  private async writeCache(rel: string, text: string): Promise<boolean> {
    // 已删 / 已搬走的旧路径不许被延迟到达的读取重新写回索引
    if (!this.meta.notes[rel] && this.isTombstoned(rel)) return false;
    try {
      await this.store.write(noteFile(rel), text);
      const row = this.row(rel);
      const first = !row.cached;
      const uuid = CachedStorage.noteIdOf(text);
      if (uuid) {
        row.noteId = uuid;
        row.idInFile = true;
        this.refreshNoteIdMap();
      } else {
        row.idInFile = false;
      }
      row.cached = true;
      this.invalidateTitleSnapshot();
      this.scheduleSave();
      // 只在「从没缓存变成有缓存」时通知，列表里那篇要从浅灰变回正常色
      if (first) this.notify();
      return true;
    } catch {
      // 缓存写不进去不影响正常读写
      return false;
    }
  }

  /* ------------------------------ 连接状态 ------------------------------ */

  /** 只在状态真的翻转时通知，免得每次读都抖一下界面 */
  private markOnline(): void {
    if (!this.offline) return;
    this.offline = false;
    this.notify();
  }

  private markOffline(): void {
    if (this.offline) return;
    this.offline = true;
    this.notify();
  }

  isOffline(): boolean {
    return this.offline;
  }

  /**
   * 探一次连接，成功就清掉离线态。
   *
   * 离线标记只由「一次成功的请求」清掉，而断网恢复没有可靠的事件可依赖
   * （部分 WebView 不派发 online）。后台循环一读到离线就空转，网络回来了它也不推 ——
   * 所以给后台一个便宜的一次性探测：一次 PROPFIND，有网就自己接上。
   */
  async probe(): Promise<boolean> {
    try {
      await this.inner.list('');
      this.markOnline();
      return true;
    } catch (error) {
      if (isOffline(error)) this.markOffline();
      return false;
    }
  }

  /** 有本地改动还没推上云的笔记数 */
  dirtyCount(): number {
    return Object.values(this.meta.notes).filter((row) => row.dirty).length;
  }

  /** 某篇是否已有本地副本（列表里用来决定要不要画成浅灰） */
  hasCopy(rel: string): boolean {
    return this.meta.notes[rel]?.cached === true;
  }

  /**
   * 轻量核对：某条遍历快照里的条目是否仍是本地索引里的当前条目（路径未被删/搬走，mtime 未变）。
   * 摘要补齐在遍历代数变化（例如界面刷新）后用它逐条放行/拒绝，不为了校验再走一遍目录树。
   */
  hasEntry(rel: string, mtime: number): boolean {
    if (this.isTombstoned(rel)) return false;
    const row = this.meta.notes[rel];
    if (!row) return false;
    return !mtime || row.mtime === mtime;
  }

  /** 直接读本地副本，不碰网络。冲突处理要看本地版本时用 */
  localCopy(rel: string): Promise<string | null> {
    return this.readCache(rel);
  }

  /* ------------------------------ 冲突基线 / 快照 / 同步状态 ------------------------------ */

  private async readBase(rel: string): Promise<string | null> {
    try {
      return await this.store.read(baseFile(rel));
    } catch {
      return null;
    }
  }

  private async writeBase(rel: string, text: string): Promise<void> {
    try {
      await this.store.write(baseFile(rel), text);
    } catch {
      // 基线写不进去：下次冲突走保守路径（保留本地 + 存远端快照）
    }
  }

  private async removeBase(rel: string): Promise<void> {
    try {
      await this.store.remove(baseFile(rel));
    } catch {
      // 清不掉旧基线不影响正文
    }
  }

  private markSynced(): void {
    this.meta.lastSyncedAt = Date.now();
    this.scheduleSave();
  }

  async syncStatus(): Promise<{ pending: number; draining: boolean; lastSyncedAt: number }> {
    await this.ready;
    return {
      pending: this.outbox.length + this.dirtyCount(),
      draining: this.outboxDraining !== null || this.writeQueues.size > 0,
      lastSyncedAt: this.meta.lastSyncedAt ?? 0,
    };
  }

  /** 手动重试：立刻结束退避、探一次离线态，然后把出站队列与 dirty 正文都补一轮 */
  async retrySync(): Promise<void> {
    await this.ready;
    expireBackoff();
    if (this.offline) {
      const ok = await this.probe();
      if (!ok) return;
    }
    await this.drainOutbox();
    for (const path of Object.keys(this.meta.notes)) {
      if (inBackoff()) break;
      if (!this.meta.notes[path]?.dirty) continue;
      try {
        await this.pushWrite(path);
      } catch (error) {
        if (isOffline(error) || inBackoff()) break;
      }
    }
    this.scheduleSave();
    this.notify();
    this.wake?.();
  }

  /** 落一条云端版本的冲突快照；相同 rel + raw 去重（PUT 失败重试不会堆重复快照） */
  private async addConflictSnapshot(rel: string, raw: string): Promise<StoredConflictSnapshot> {
    const existing = this.conflicts.find((item) => item.rel === rel && item.raw === raw);
    if (existing) return existing;
    let id = '';
    do {
      id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    } while (this.conflicts.some((item) => item.id === id));
    const snapshot: StoredConflictSnapshot = { id, rel, created_at: Date.now(), raw };
    this.conflicts.push(snapshot);
    await this.persistConflicts();
    this.notifyData();
    return snapshot;
  }

  async conflictSnapshots(noteRel?: string): Promise<StoredConflictSnapshot[]> {
    await this.ready;
    return this.conflicts
      .filter((item) => noteRel === undefined || item.rel === noteRel)
      .map((item) => ({ ...item }))
      .sort((a, b) => b.created_at - a.created_at);
  }

  async conflictSnapshot(id: string): Promise<StoredConflictSnapshot | null> {
    await this.ready;
    const hit = this.conflicts.find((item) => item.id === id);
    return hit ? { ...hit } : null;
  }

  async removeConflictSnapshot(id: string): Promise<boolean> {
    await this.ready;
    const before = this.conflicts.length;
    this.conflicts = this.conflicts.filter((item) => item.id !== id);
    if (this.conflicts.length === before) return false;
    await this.persistConflicts();
    this.notifyData();
    return true;
  }

  /** 内部：按路径谓词批量丢快照（删除 / 改名 / 移动 / 进回收站时清掉） */
  private async dropConflictSnapshots(match: (rel: string) => boolean): Promise<void> {
    if (!this.conflicts.length) return;
    const kept = this.conflicts.filter((item) => !match(item.rel));
    if (kept.length === this.conflicts.length) return;
    this.conflicts = kept;
    await this.persistConflicts();
    this.notifyData();
  }

  /**
   * 浏览器给的断网信号。有它，顶栏能在**不花一次请求**的前提下立刻转灰 ——
   * 否则「刚断网但目录还在 TTL 内」这段窗口里，界面只能一直显示已连接。
   * 网络回来时只作废校验时刻，不动状态点：绿色仍然只表示「请求真的成功过」。
   */
  private watchNetwork(): void {
    if (typeof window === 'undefined' || this.netHandler) return;
    this.netHandler = (): void => {
      if (navigator.onLine) {
        this.invalidateChecks();
        // 网络回来立刻踢一下后台：探一次连接，通了就马上补发出站队列（含离线插图的补传）
        this.wake?.();
      } else {
        this.markOffline();
      }
    };
    window.addEventListener('online', this.netHandler);
    window.addEventListener('offline', this.netHandler);
    if (!navigator.onLine) this.markOffline();
  }

  private watchLifecycle(): void {
    if (typeof window === 'undefined' || this.lifeHandler) return;
    this.lifeHandler = (): void => this.flushIndex();
    window.addEventListener('pagehide', this.lifeHandler);
  }
  /** 冲突时选「用云端」：把云端正文覆盖到副本上，清掉 dirty */
  async acceptRemote(rel: string): Promise<void> {
    await this.withPathLock(rel, async () => {
      const text = await this.inner.read(rel);
      const wrote = await this.writeCache(rel, text);
      if (!wrote) throw new StorageError('other', '云端版本没能写入本地缓存', 500);
      const stat = await this.inner.stat(rel);
      const row = this.row(rel);
      row.mtime = stat.mtime;
      row.etag = stat.etag;
      row.remoteMtime = stat.mtime;
      row.dirty = false;
      row.baseEtag = undefined;
      row.baseMtime = undefined;
      await this.removeBase(rel);
      this.markSynced();
      this.scheduleSave();
      this.notify();
    });
  }

  /** 冲突时选「保留本地」：把副本直接推上去，覆盖云端 */
  async keepLocal(rel: string): Promise<void> {
    await this.withPathLock(rel, async () => {
      const body = await this.readCache(rel);
      if (body === null) return;
      const result = await this.inner.write(rel, body);
      const row = this.row(rel);
      row.dirty = false;
      row.baseEtag = undefined;
      row.baseMtime = undefined;
      row.etag = result.etag || '';
      row.remoteMtime = Date.now();
      await this.removeBase(rel);
      // 推上去的就是本地这份内容：保留本地时间戳，别让列表排序 / 摘要缓存键跟着推送时刻跳
      this.markOnline();
      this.markSynced();
      this.scheduleSave();
      this.notify();
    });
  }

  /** 某路径当前在索引里的 noteId（可能只是本地预分配、尚未写进文件） */
  noteIdOfPath(rel: string): string | undefined {
    return this.meta.notes[rel]?.noteId;
  }

  /** 读取独立持久化的标题索引快照（title → rel） */
  async titleIndexSnapshot(): Promise<{ at: number; titles: Record<string, string> }> {
    if (this.titleSnapshotAt) return { at: this.titleSnapshotAt, titles: { ...this.titleSnapshot } };
    try {
      const raw = await this.store.read('title-index.json');
      if (raw) {
        const parsed = JSON.parse(raw) as { version?: number; root?: string; at?: number; titles?: Record<string, string> };
        if (parsed.version === 1 && parsed.root === this.root && parsed.at && parsed.titles) {
          this.titleSnapshotAt = parsed.at;
          this.titleSnapshot = parsed.titles;
          return { at: parsed.at, titles: { ...parsed.titles } };
        }
      }
    } catch {
      /* 没有快照或损坏：当作不可用 */
    }
    return { at: 0, titles: {} };
  }

  async saveTitleIndexSnapshot(titles: Record<string, string>): Promise<void> {
    this.titleSnapshotAt = Date.now();
    this.titleSnapshot = { ...titles };
    try {
      await this.store.write(
        'title-index.json',
        JSON.stringify({ version: 1, root: this.root, at: this.titleSnapshotAt, titles }),
      );
    } catch {
      /* 落盘失败不影响内存索引 */
    }
  }

  private invalidateTitleSnapshot(): void {
    this.titleSnapshotAt = 0;
    this.titleSnapshot = {};
  }

  /** 路径 → 稳定 UUID（已经读到/写过正文并拿到 frontmatter id 的笔记） */
  noteUuidMap(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [rel, row] of Object.entries(this.meta.notes)) {
      if (row.noteId) out[rel] = row.noteId;
    }
    return out;
  }

  /** 已缓存正文的笔记数 */
  cachedCount(): number {
    return Object.values(this.meta.notes).filter((row) => row.cached).length;
  }

  noteRows(): Readonly<Record<string, NoteRow>> {
    return this.meta.notes;
  }

  /* ------------------------------ 变更通知 ------------------------------ */

  private listeners = new Set<() => void>();
  private dataListeners = new Set<() => void>();

  /** 订阅「离线态 / dirty 数」变化，给状态点用。返回退订函数 */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    this.refreshNoteIdMap();
    for (const fn of this.listeners) fn();
  }

  /** 把 meta 里的稳定 UUID → 路径映射同步给全局反查表（路由/双链的 UUID 解析靠它） */
  private refreshNoteIdMap(): void {
    const map: Record<string, string> = {};
    for (const [rel, row] of Object.entries(this.meta.notes)) {
      if (row.noteId) map[row.noteId] = rel;
    }
    registerNoteIds(map);
  }

  /**
   * 订阅「云端数据变了」。只有后台校验真的对出差异时才发 ——
   * 状态点的翻转不走这条，否则视图会被每次读操作引起的状态抖动带着刷。
   */
  subscribeData(fn: () => void): () => void {
    this.dataListeners.add(fn);
    return () => this.dataListeners.delete(fn);
  }

  /**
   * 一次遍历会给好几个目录对账，每个目录都可能报「变了」。
   * 合并成一次通知：界面只需要知道「现在该重取一次数据」，不需要知道变了几处。
   */
  private notifyData(): void {
    if (this.dataTimer) return;
    this.dataTimer = setTimeout(() => {
      this.dataTimer = null;
      for (const fn of this.dataListeners) fn();
    }, 200);
  }

  /** 数据层（搜索补齐 / 冲突解决）主动请求界面重取一次数据 */
  bumpData(): void {
    this.notifyData();
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  async connect(config: StorageConfig): Promise<ConnectResult> {
    const result = await this.inner.connect(config);
    this.markOnline();
    return result;
  }

  adopt(config: StorageConfig): void {
    this.inner.adopt(config);
  }

  async disconnect(): Promise<void> {
    await this.flush();
    if (this.netHandler && typeof window !== 'undefined') {
      window.removeEventListener('online', this.netHandler);
      window.removeEventListener('offline', this.netHandler);
      this.netHandler = null;
    }
    await this.inner.disconnect();
  }

  async testConnection(): Promise<boolean> {
    const ok = await this.inner.testConnection();
    if (ok) this.markOnline();
    else this.markOffline();
    return ok;
  }

  /* ------------------------------ 读 ------------------------------ */

  /**
   * 读原始字节（附件 / 图片）：优先本地缓存副本（离线可读），没有就去云端取并顺手缓存。
   */
  async readBytes(path: string): Promise<ArrayBuffer> {
    await this.ready;
    if (!this.meta.attachments[path] && this.isTombstoned(path)) {
      throw new StorageError('not_found', '条目不存在', 404);
    }
    let cached: ArrayBuffer | null = null;
    try {
      cached = await this.store.readBytes(binaryFile(path));
    } catch {
      cached = null;
    }
    if (cached !== null) return cached;
    try {
      const bytes = await this.inner.readBytes(path);
      // 读取期间附件可能刚被删 / 搬走：不把旧路径的索引与字节缓存写回来
      if (!this.meta.attachments[path] && this.isTombstoned(path)) {
        throw new StorageError('not_found', '条目不存在', 404);
      }
      try {
        await this.store.writeBytes(binaryFile(path), bytes);
        this.attachment(path).mtime = Date.now();
        this.scheduleSave();
      } catch {
        // 缓存写不进去不影响这次读取
      }
      this.markOnline();
      return bytes;
    } catch (error) {
      if (isOffline(error)) this.markOffline();
      throw error;
    }
  }

  /**
   * 搜索用的批量取正文：只读本地副本，一条网络请求都不发。
   * 没有副本的笔记（还没被打开或预拉取过的）不出现在结果里，交由调用方退回标题匹配。
   */
  async cachedBodies(paths: string[]): Promise<Map<string, string>> {
    await this.ready;
    const out = new Map<string, string>();
    for (const rel of paths) {
      const text = await this.readCache(rel);
      if (text !== null) out.set(rel, text);
    }
    return out;
  }

  async read(path: string, options?: ReadOptions): Promise<string> {
    await this.ready;

    // 本地有未推送的修改：副本就是最新版，直接给（离线/在线都一样）
    if (this.meta.notes[path]?.dirty) {
      const local = await this.readCache(path);
      if (local !== null) return local;
    }

    // 本地刚删 / 刚搬走、云端指令还没执行完的旧路径：按不存在处理，
    // 不能把云上旧副本重新写回索引（旧遍历 / 延迟的摘要补齐会拿到这种路径）
    if (!this.meta.notes[path] && this.isTombstoned(path)) {
      throw new StorageError('not_found', '条目不存在', 404);
    }

    if (options?.preferCache) {
      const cached = await this.readCache(path);
      if (cached !== null) {
        /*
         * 只有调用方明确要"最新"时才在后台对指纹（见 ReadOptions.verify）。
         * 列表补齐这类批量读别校验：每条一次 stat，几十条就把限流额度排满，
         * 而它们要的只是标题 / 时间，旧一点无所谓。
         */
        if (options.verify) void this.revalidate(path);
        return cached;
      }
    }

    try {
      const text = await this.inner.read(path);
      if (!this.meta.notes[path] && this.isTombstoned(path)) {
        throw new StorageError('not_found', '条目不存在', 404);
      }
      await this.writeCache(path, text);
      this.markOnline();
      return text;
    } catch (error) {
      const cached = await this.readCache(path);
      if (cached !== null && isOffline(error)) {
        this.markOffline();
        return cached;
      }
      throw error;
    }
  }

  /**
   * 后台校验一篇笔记：指纹不一致就重拉全文覆盖副本，并把「数据变了」发给界面。
   * 指纹优先用 etag（坚果云给文件发真 etag，内容变就变）；没有 etag 时退回 mtime，
   * 按秒比较 —— 本地刚写完的 mtime 是 Date.now() 毫秒值，只有压到秒才对得上服务端。
   */
  private async revalidate(path: string): Promise<void> {
    if (this.inflight.has(path)) return;
    this.inflight.add(path);
    try {
      // 本地有未推的改动：副本就是最新版，别拿云端旧版来覆盖它
      const existing = this.meta.notes[path];
      if (existing?.dirty) return;
      // 本地刚删 / 搬走的旧路径：云端指令可能还没执行完，不能把旧行重建回来
      if (!existing && this.isTombstoned(path)) return;
      const stamp = this.rowStamp(existing);
      const stillSame = (): boolean =>
        this.meta.notes[path] === existing && this.rowStamp(existing) === stamp;
      const stat = await this.inner.stat(path);
      // stat 返回后：期间本地写过 / 搬走 / 接受远端 / 同步提交过 → 整轮作废
      if (!stillSame()) return;
      if (!existing && this.isTombstoned(path)) return;
      this.markOnline();
      const same =
        existing && existing.etag && stat.etag
          ? existing.etag === stat.etag
          : sameSecond(existing?.mtime ?? 0, stat.mtime);
      if (same) {
        if (!existing) return;
        await this.withPathLock(path, async () => {
          if (!stillSame() || existing.dirty) return;
          /*
           * 内容没变：只补指纹，mtime 保留本地时间。
           * 服务端的 mtime 是「云端文件的最后写入时刻」，本地这份是「用户改它的时刻」——
           * 两者只差几秒，但摘要缓存按 mtime 认版本，把本地时间换成服务端时间会让
           * 刚改完的笔记在列表里摘要变空，更新时间也跟着跳。
           */
          if (!existing.etag) existing.etag = stat.etag;
          existing.remoteMtime = stat.mtime;
          this.scheduleSave();
        });
        return;
      }
      /*
       * 对方换过版本：先把正文完整拉回来，再确认期间本地/云端都没再变。
       * 在此之前**绝不**改 row.etag / mtime 或删基线 —— 否则会留下
       * 「etag 已属新版、缓存正文还是旧版」的中间态，本地保存会拿错基线丢改动。
       */
      const text = await this.inner.read(path);
      if (!stillSame()) return;
      if (!existing && this.isTombstoned(path)) return;
      let again: FileStat | null = null;
      try {
        again = await this.inner.stat(path);
      } catch {
        return;
      }
      if (stat.etag && again.etag && again.etag !== stat.etag) return;
      if (!stillSame()) return;
      if (!existing && this.isTombstoned(path)) return;
      await this.withPathLock(path, async () => {
        if (!stillSame() || existing?.dirty) return;
        if (!existing && this.isTombstoned(path)) return;
        const row = existing ?? this.row(path);
        const before = existing ? await this.readCache(path) : null;
        const wrote = await this.writeCache(path, text);
        if (!wrote) {
          if (!existing && this.meta.notes[path] === row) delete this.meta.notes[path];
          return;
        }
        if (before !== null && before !== text) {
          this.swappedBodies.set(path, { text: before, at: Date.now() });
        }
        // 缓存正文已换成与 stat 对应的这一版，此刻才一次性对齐指纹与基线
        await this.removeBase(path);
        row.mtime = stat.mtime;
        row.etag = stat.etag ?? '';
        row.remoteMtime = stat.mtime;
        row.dirty = false;
        row.baseEtag = undefined;
        row.baseMtime = undefined;
        this.markSynced();
        this.scheduleSave();
        this.notifyData();
      });
    } catch (error) {
      if (isOffline(error)) this.markOffline();
      // 限流（503 / 429）不在这里处理：退避档位记在出网层，下一轮 enqueue 会读到
    } finally {
      this.inflight.delete(path);
    }
  }

  /* ------------------------------ 写 ------------------------------ */

  /**
   * 写正文：本地副本与索引先到位、立刻返回，云端由后台按 dirty 队列补推。
   *
   * 只有在「没网」时才标 dirty 是旧模型；现在在线也走同一条路 —— 界面不用为一个 PUT
   * 排 3.2 秒的队，冲突检测仍用改动前抓下的云端指纹（baseEtag / baseMtime）。
   * 二进制（图片）不缓存，仍走云端直写。
   */
  async write(path: string, content: WriteContent, etag?: string): Promise<WriteResult> {
    await this.ready;
    // 旧路径被重新写入：之前的删除 / 搬走墓碑作废
    this.clearTombstone(path);
    if (typeof content !== 'string') {
      return this.writeBinary(path, content, etag);
    }
    // 与 revalidate / 远端接受 / 结构搬运互斥：取基线时缓存正文与 etag 必成对
    return this.withPathLock(path, async () => {
      const row = this.row(path);
      const wasDirty = row.dirty;
      // 首次本地改动：把改动前那份（云端基线 = 当前本地副本）存作三路合并的 base。
      // 若后台 revalidate 刚把缓存换成新版，打开中的编辑器可能仍基于旧正文 —— 短窗口内用旧正文作基线，
      // 让下一轮推送能把「本地新输入」与「云端新版」三路合并，而不是把云端改动当成用户删掉。
      const previous = wasDirty ? null : await this.readCache(path);
      const swapped = this.swappedBodies.get(path);
      this.swappedBodies.delete(path);
      const baseText =
        !wasDirty && swapped && Date.now() - swapped.at <= SWAPPED_BASE_MS ? swapped.text : previous;
      const wrote = await this.writeCache(path, content);
      if (!wrote) throw new StorageError('other', '本地缓存写入失败，请稍后重试', 500);
      if (!wasDirty) {
        row.baseEtag = row.etag || '';
        // 基线取「云端那一版」的时间，不取本地内容时刻：推送排队可能让服务端 mtime 晚好几秒
        row.baseMtime = row.remoteMtime ?? row.mtime ?? 0;
        if (baseText !== null) await this.writeBase(path, baseText);
        else await this.removeBase(path);
      }
      row.dirty = true;
      row.etag = '';
      row.mtime = Date.now();
      row.folder = parentOf(path);
      if (path.toLowerCase().endsWith('.md')) {
        const name = lastSegment(path);
        const isPage = name.toLowerCase() === 'index.md' && path.includes('/');
        row.title = isPage ? lastSegment(row.folder) : stemOf(name);
      }
      // 父目录链补进索引：新目录下的第一篇直接写进来时，列目录也看得到它
      let acc = '';
      for (const seg of row.folder.split('/').filter(Boolean)) {
        acc = acc ? `${acc}/${seg}` : seg;
        if (!this.folders.has(acc)) this.folders.add(acc);
      }
      this.scheduleSave();
      this.notify();
      this.wake?.();
      return { etag: '', mtime: row.mtime };
    });
  }

  /**
   * 写附件（二进制）。
   *
   * 先把字节落到本地缓存（浏览器 IndexedDB / 端上缓存目录）并记进附件索引，
   * 这样离线 / 弱网时插图不再失败：云端写不进去（离线、限流、5xx）就把这次写入
   * 排进 outbox 的 `put`，由后台补传。在线能写成时仍直接写云端，行为与原来一致。
   */
  private async writeBinary(path: string, content: Blob | ArrayBuffer, etag?: string): Promise<WriteResult> {
    const buffer = content instanceof Blob ? await content.arrayBuffer() : content;
    const now = Date.now();
    let cached = true;
    try {
      await this.store.writeBytes(binaryFile(path), buffer);
    } catch {
      cached = false;
    }
    if (cached) {
      this.attachment(path).mtime = now;
      this.ensureParents(parentOf(path));
      this.scheduleSave();
      this.notify();
    }

    const enqueue = (): WriteResult => {
      if (!cached) {
        throw new StorageError('other', '附件没能存进本地缓存，稍后再试');
      }
      this.enqueueOp({ kind: 'put', path });
      return { etag: '', mtime: now };
    };

    if (this.offline || inBackoff()) return enqueue();

    try {
      // 先把前面排着的本地结构变更（建目录 / 改名）补到云端，否则往云端还没建出来的目录里写会 409
      await this.drainOutbox();
      if (this.offline) return enqueue();
      await this.inner.ensureDir(parentOf(path));
      const result = await this.inner.write(path, buffer, etag);
      this.markOnline();
      this.markSynced();
      return result;
    } catch (error) {
      if (!cached || !isQueueable(error)) {
        if (cached) {
          // 没排上队（例如账号失效）：把刚记的本地附件撤掉，别留下一条传不上去的幽灵
          delete this.meta.attachments[path];
          await this.removeBinary(path);
          this.scheduleSave();
          this.notify();
        }
        throw error;
      }
      if (isOffline(error)) this.markOffline();
      return enqueue();
    }
  }

  /* ------------------------------ 列目录 / 状态 ------------------------------ */

  /**
   * 列目录：本地已经有这一层的快照就直接返回，同时把校验排进后台队列。
   * 只有「从没列过这一层」才等网络 —— 那种情况下本地确实不知道有什么。
   *
   * `fresh` 跳过缓存直接问云端：调用方要拿这份列表决定名字或是否覆盖时（重名检查、搬运避让），
   * 用旧列表等于没查。
   */
  async list(path: string, options?: ListOptions): Promise<DirEntry[]> {
    await this.ready;
    if (options?.fresh) return this.fetchDir(path);
    const cached = this.cachedEntries(path);
    if (cached.length || this.listed.has(path)) {
      if (!this.offline) this.enqueue(path);
      return cached;
    }
    // 离线时，本地索引里认识这个目录（建过 / 列过父级）就直接给本地视图，
    // 不为列一层目录把「离线插图」之类的写操作卡死
    if (this.offline && this.folders.has(path)) return cached;
    try {
      return await this.fetchDir(path);
    } catch (error) {
      if (isOffline(error)) {
        this.markOffline();
        if (this.folders.has(path)) return cached;
      }
      throw error;
    }
  }

  /** 真去云端列一次并写进索引 */
  private async fetchDir(path: string, background = false): Promise<DirEntry[]> {
    const entries = await this.inner.list(path, background ? { background: true } : undefined);
    const changed = this.reconcile(path, entries);
    this.checkedAt.set(path, Date.now());
    this.markOnline();
    if (changed) this.notifyData();
    return entries;
  }

  /* ---------- 后台校验队列：限并发 + 冷却，别把限流额度撞穿 ---------- */

  private enqueue(path: string): void {
    if (this.queued.has(path)) return;
    // 正在退避（撞过 503 / 429）就一个都别发 —— 退避档位是所有请求源共用的
    if (inBackoff()) return;
    // 后台目录校验只用保底之外的票，交互请求始终有余额可用
    if (!canUseBackgroundToken()) return;
    const last = this.checkedAt.get(path) ?? 0;
    if (Date.now() - last < LIST_TTL_MS) return;
    this.queued.add(path);
    this.queue.push(path);
    void this.drain();
  }

  private async drain(): Promise<void> {
    while (this.checking < CHECK_CONCURRENCY && this.queue.length) {
      if (!canUseBackgroundToken()) {
        // 票不够就整批放回，不占着队列；下次列目录/交互后再排队
        for (const p of this.queue) this.queued.delete(p);
        this.queue = [];
        break;
      }
      const path = this.queue.shift() as string;
      this.checking++;
      try {
        await this.fetchDir(path, true);
      } catch (error) {
        if (isOffline(error)) this.markOffline();
        // 被限流就把手上的队列清掉，别跟服务端对着干（退避档位由出网层记）
        else if (inBackoff()) this.queue = [];
      } finally {
        this.checking--;
        this.queued.delete(path);
      }
      await new Promise((resolve) => setTimeout(resolve, CHECK_GAP_MS));
    }
  }

  /* ------------------------------ 本地未同步状态保护 ------------------------------ */

  /** 云端列表里还带着、但本地已经删掉 / 搬走的路径：对账时不能把它们复活 */
  private pendingGone(rel: string): boolean {
    if (!this.outbox.length) return false;
    for (const op of this.outbox) {
      if (op.kind === 'upgrade') {
        if (rel === op.from || rel === op.assetsFrom || rel.startsWith(`${op.assetsFrom}/`)) return true;
        continue;
      }
      const gone = op.kind === 'delete' ? op.path : op.kind === 'move' ? op.from : '';
      if (gone && (rel === gone || rel.startsWith(`${gone}/`))) return true;
    }
    return false;
  }

  /** 记下本地刚删 / 搬走的旧路径根 */
  private markTombstone(path: string): void {
    if (path) this.tombstones.set(path, Date.now());
  }

  /** 该路径（重新）被搬进来 / 写入 / 建目录：旧墓碑作废 */
  private clearTombstone(path: string): void {
    if (!this.tombstones.size) return;
    for (const root of [...this.tombstones.keys()]) {
      if (path === root || path.startsWith(`${root}/`)) this.tombstones.delete(root);
    }
  }

  /** 旧路径在墓碑有效期内一律视为不存在，且不许把云上旧副本写回索引 */
  private isTombstoned(rel: string): boolean {
    if (!this.tombstones.size) return false;
    const now = Date.now();
    for (const [root, at] of this.tombstones) {
      if (now - at > TOMBSTONE_MS) {
        this.tombstones.delete(root);
        continue;
      }
      if (rel === root || rel.startsWith(`${root}/`)) return true;
    }
    return false;
  }

  /**
   * 按出站队列推演一个路径在本地的最终存在性（attach / 空目录这类不进 meta 的路径）。
   * 顺序扫描、后面的操作覆盖前面的：先搬到 A 再搬到 B，A 应判为已不在。
   */
  private outboxState(path: string): 'exists' | 'gone' | 'unknown' {
    if (!this.outbox.length) return 'unknown';
    const under = (child: string, parent: string): boolean =>
      child === parent || child.startsWith(`${parent}/`);
    let state: 'exists' | 'gone' | 'unknown' = 'unknown';
    for (const op of this.outbox) {
      if (op.kind === 'mkdir') {
        if (under(op.path, path)) state = 'exists';
      } else if (op.kind === 'put') {
        if (op.path === path) state = 'exists';
      } else if (op.kind === 'upgrade') {
        if (path === parentOf(op.to) || under(path, op.to) || under(path, op.assetsTo)) state = 'exists';
        else if (path === op.from || path === op.assetsFrom || under(path, op.from) || under(path, op.assetsFrom)) {
          state = 'gone';
        }
      } else if (op.kind === 'delete') {
        if (under(path, op.path)) state = 'gone';
      } else {
        if (under(path, op.to)) {
          if (op.sourceKnown !== false) state = 'exists';
        } else if (under(path, op.from)) {
          state = 'gone';
        }
      }
    }
    return state;
  }

  /** 本地刚写 / 刚建 / 刚搬到的路径：云端列表暂时还没有，对账时不能删掉它们 */
  private pendingNew(rel: string): boolean {
    if (this.meta.notes[rel]?.dirty) return true;
    if (!this.outbox.length) return false;
    for (const op of this.outbox) {
      const dest =
        op.kind === 'move'
          ? op.to
          : op.kind === 'mkdir'
            ? op.path
            : op.kind === 'put'
              ? parentOf(op.path)
              : op.kind === 'upgrade'
                ? parentOf(op.to)
                : '';
      if (dest && (rel === dest || rel.startsWith(`${dest}/`))) return true;
    }
    return false;
  }

  /**
   * 用一次 PROPFIND 的结果给这一层的索引对账：
   *   新出现 / 指纹变了的 → 写进索引；
   *   云端已经没有的 → 删掉索引条目（只有「列过这一层」才敢删，见 listed）。
   * 返回索引是否真的变了 —— 变了才通知界面，没变就静默。
   */
  private reconcile(dir: string, entries: DirEntry[]): boolean {
    let changed = false;
    const seen = new Set<string>();

    for (const entry of entries) {
      // 本地刚删 / 刚搬走、云端还没收到指令：旧条目不能被加回来
      if (this.pendingGone(entry.path) || this.isTombstoned(entry.path)) continue;
      seen.add(entry.path);
      if (entry.isDirectory) {
        if (!this.folders.has(entry.path)) {
          this.folders.add(entry.path);
          changed = true;
        }
        continue;
      }
      if (!entry.name.toLowerCase().endsWith('.md')) continue;
      const row = this.row(entry.path);
      const mtime = entry.mtime ?? 0;
      const etag = entry.etag ?? '';
      if (row.mtime !== mtime || row.etag !== etag) {
        /*
         * 云端换过版本（两边都有 etag 且不相等）时，本地副本已经是旧内容，必须一起作废。
         *
         * 只更新指纹的话，下一次 revalidate() 会拿这枚「新的」指纹去比对云端 —— 得出
         * 「没变化」的结论，于是永远不重拉，这篇就停在旧内容上，只有删缓存（走网络 GET）
         * 才看得到新版。外部用脚本或别的客户端直接写 WebDAV 时必现。
         *
         * 两个例外，都不能动副本：
         *   · row.etag 为空 = 本地刚写过、还没领到新指纹（见 write()），副本就是最新的；
         *   · row.dirty = 本地改动还没推上云，副本是唯一一份，删了就是丢数据。
         */
        const remoteChanged = Boolean(row.etag && etag) && row.etag !== etag;
        if (remoteChanged && row.cached && !row.dirty) {
          row.cached = false;
          void this.store.remove(noteFile(entry.path));
        }
        // 同上：dirty 行的 mtime / etag 是本地改动前那一版云端的样子，不能被对账盖掉
        if (!row.dirty) {
          /*
           * 只有对方真换过版本（指纹不同）或本地还没有时间时，才采用服务端 mtime。
           * 指纹一致 = 内容就是本地这份（刚推送完 / 刚校正过），保留本地时间：
           * 摘要缓存按 mtime 认版本，mtime 一抖列表里那条的摘要就空了。
           */
          if (remoteChanged || !row.mtime) row.mtime = mtime;
          row.etag = etag;
          row.remoteMtime = mtime;
        }
        changed = true;
      }
      const folder = parentOf(entry.path);
      if (row.folder !== folder) {
        row.folder = folder;
        changed = true;
      }
      if (!row.title) {
        row.title = isPageIndex(entry) ? lastSegment(folder) : stemOf(entry.name);
        changed = true;
      }
    }

    if (this.listed.has(dir)) {
      const prefix = dir ? `${dir}/` : '';
      const directChild = (rel: string): boolean => {
        if (!rel.startsWith(prefix)) return false;
        const rest = rel.slice(prefix.length);
        return Boolean(rest) && !rest.includes('/');
      };
      for (const rel of Object.keys(this.meta.notes)) {
        if (directChild(rel) && !seen.has(rel)) {
          // 本地刚写但还没推上去（dirty / 出站队列里）：不能按旧列表删掉
          if (this.pendingNew(rel)) continue;
          // 云端已经没有这条了：索引条目和**本地副本**一起清。
          // 以前只删索引、把副本留着（指望断网时还能看到旧内容），代价是回归测试往真网盘写的
          // 夹具在云端删掉之后，本地缓存里永远留一份既不在索引、界面上也看不见的孤儿
          // （实测积了 9 个）。删除只发生在「列过这一层」的直系子项上（见上面的 listed 守卫），
          // 所以一次不完整的响应不会误伤别处。
          if (this.meta.notes[rel].cached) void this.store.remove(noteFile(rel));
          delete this.meta.notes[rel];
          changed = true;
        }
      }
      for (const folder of [...this.folders]) {
        if (directChild(folder) && !seen.has(folder)) {
          if (this.pendingNew(folder)) continue;
          this.folders.delete(folder);
          // 目录要整棵清，否则留下一个空壳
          void this.store.remove(noteFile(folder));
          changed = true;
        }
      }
    }

    this.listed.add(dir);
    if (changed) this.scheduleSave();
    return changed;
  }

  /** 用本地索引把某一层的目录列出来 */
  private cachedEntries(dir: string): DirEntry[] {
    const prefix = dir ? `${dir}/` : '';
    const out: DirEntry[] = [];

    for (const rel of Object.keys(this.meta.notes)) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      const row = this.meta.notes[rel];
      out.push({ name: rest, path: rel, isDirectory: false, mtime: row.mtime, etag: row.etag });
    }

    for (const folder of this.folders) {
      if (!folder.startsWith(prefix)) continue;
      const rest = folder.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      out.push({ name: rest, path: folder, isDirectory: true });
    }

    // 附件目录（.assets）里的二进制条目不在 meta.notes 里，单独从附件索引补上
    for (const rel of Object.keys(this.meta.attachments)) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      out.push({ name: rest, path: rel, isDirectory: false, mtime: this.meta.attachments[rel].mtime, etag: '' });
    }

    return out;
  }

  async stat(path: string): Promise<FileStat> {
    await this.ready;
    // 本地刚删 / 搬走的旧路径：云端指令可能还没执行完，不能把旧行重建回来
    if (!this.meta.notes[path] && !this.folders.has(path) && this.isTombstoned(path)) {
      throw new StorageError('not_found', '条目不存在', 404);
    }
    // 本地索引已经知道这个路径：直接给本地答案（exists/pathExists 不再为一次存在性判断排队）
    const localRow = this.meta.notes[path];
    if (localRow) {
      return { path, size: 0, mtime: localRow.mtime, isDirectory: false, etag: localRow.etag };
    }
    if (this.folders.has(path)) {
      return { path, size: 0, mtime: 0, isDirectory: true, etag: '' };
    }
    const attachment = this.meta.attachments[path];
    if (attachment && !this.pendingGone(path)) {
      return { path, size: 0, mtime: attachment.mtime, isDirectory: false, etag: '' };
    }
    // 本地索引里没有的路径（附件 / 目录内文件）：看出站队列的最终状态
    const state = this.outboxState(path);
    if (state === 'exists') {
      return { path, size: 0, mtime: Date.now(), isDirectory: false, etag: '' };
    }
    if (state === 'gone' || this.pendingGone(path)) {
      throw new StorageError('not_found', '条目不存在', 404);
    }
    try {
      const stat = await this.inner.stat(path);
      const row = this.row(path);
      /*
       * dirty 行的 mtime / etag 记的是**本地改动之前那一版云端**的样子，是后台判断
       * 「云端有没有被别人动过」的唯一依据。这里覆盖它们，冲突就永远检测不出来 ——
       * 后台拿同一个 row 对象去比，两边必然相等，于是一声不响地把云端那版覆盖掉。
       */
      if (!row.dirty) {
        row.mtime = stat.mtime;
        row.etag = stat.etag;
        row.remoteMtime = stat.mtime;
      }
      this.scheduleSave();
      this.markOnline();
      return stat;
    } catch (error) {
      if (isOffline(error)) {
        const row = this.meta.notes[path];
        if (row) {
          this.markOffline();
          return { path, size: 0, mtime: row.mtime, isDirectory: false, etag: row.etag };
        }
      }
      throw error;
    }
  }

  /* ------------------------------ 结构变更（本地先改，云端走 outbox 补发） ------------------------------ */

  /**
   * 普通笔记升级为页面形态（dir/X.md → dir/X/index.md）。
   *
   * 本地先落到新形态（note 行 / 缓存正文 / 附件索引与缓存字节 / 目录集合全部随 repath 走），
   * 云端多步（建目录→MOVE 笔记→MOVE 附件→可选 PUT 正文）交给一条复合 `upgrade` op 幂等执行；
   * 不拆成独立 mkdir/move/PUT，避免其中一步失败被跳过留下云上半升级状态。
   * 正文补推与后续冲突基线都由该 op 收口，避免 MOVE 后旧 etag/mtime 被误判冲突。
   */
  async upgradeNote(plan: UpgradeNotePlan): Promise<void> {
    await this.ready;
    const { from, to, assetsFrom, assetsTo } = plan;
    await this.withPathLocks([from, to, assetsFrom, assetsTo], async () => {
      const source = this.meta.notes[from];
      if (!source) throw new StorageError('not_found', '笔记不存在', 404);

      // 本地先改到位
      this.ensureParents(parentOf(to));
      await this.repath(from, to);
      if (assetsFrom !== assetsTo) {
        this.ensureParents(parentOf(assetsTo));
        await this.repath(assetsFrom, assetsTo);
      }
      const row = this.meta.notes[to];
      // 有本地未推改动或正文引用改写 → 由 upgrade op 在搬完之后统一 PUT
      const pushBody = Boolean(row?.dirty) || plan.body !== undefined;
      if (plan.body !== undefined) {
        // 不改 row.mtime：升级不应改变用户看到的笔记时间（列表排序 / 摘要缓存键保持稳定）
        await this.writeCache(to, plan.body);
      }
      if (row) {
        row.dirty = false;
        row.baseEtag = undefined;
        row.baseMtime = undefined;
      }
      this.enqueueOp({ kind: 'upgrade', from, to, assetsFrom, assetsTo, pushBody });
      this.scheduleSave();
      this.notify();
    });
  }

  async delete(path: string): Promise<void> {
    await this.ready;
    await this.withPathLock(path, async () => {
      await this.forget(path);
      this.enqueueOp({ kind: 'delete', path });
      this.scheduleSave();
      this.notify();
    });
  }

  /**
   * 从本地索引里摘掉一个条目及其整棵子树。
   * 删目录时里面的东西会跟着在云端消失，索引必须一起清，否则列表会留下幽灵条目。
   */
  private async forget(path: string): Promise<void> {
    this.invalidateTitleSnapshot();
    this.markTombstone(path);
    const prefix = `${path}/`;
    const inSubtree = (rel: string): boolean => rel === path || rel.startsWith(prefix);
    for (const rel of [...this.swappedBodies.keys()]) if (inSubtree(rel)) this.swappedBodies.delete(rel);

    await this.forgetCopy(path);
    for (const rel of Object.keys(this.meta.notes)) {
      if (!inSubtree(rel)) continue;
      await this.removeBase(rel);
      if (rel === path) continue;
      await this.forgetCopy(rel);
      delete this.meta.notes[rel];
    }
    await this.removeBase(path);
    // 删笔记 / 删文件夹 / 彻底删除：该笔记的冲突快照一起清掉
    await this.dropConflictSnapshots(inSubtree);
    delete this.meta.notes[path];
    // 附件（二进制）同样在子树里一起摘掉：索引行与本地缓存都清
    for (const rel of Object.keys(this.meta.attachments)) {
      if (rel !== path && !rel.startsWith(prefix)) continue;
      delete this.meta.attachments[rel];
      void this.store.removeBytes(binaryFile(rel)).catch(() => undefined);
    }
    for (const dir of [...this.folders]) if (inSubtree(dir)) this.folders.delete(dir);
    for (const dir of [...this.listed]) if (inSubtree(dir)) this.listed.delete(dir);

    // 父目录的结构变了，让它下一轮重新对账
    this.checkedAt.delete(parentOf(path));
    this.scheduleSave();
  }

  private async forgetCopy(rel: string): Promise<void> {
    try {
      await this.store.remove(noteFile(rel));
    } catch {
      // 缓存删不掉不影响云端已经删掉的事实
    }
  }

  async move(from: string, to: string): Promise<void> {
    await this.ready;
    if (from === to) return;
    await this.withPathLocks([from, to], async () => {
      const sourceKnown = this.localExists(from) || this.outboxState(from) === 'exists';
      await this.repath(from, to);
      this.enqueueOp({ kind: 'move', from, to, sourceKnown });
      this.scheduleSave();
      this.notify();
    });
  }

  /**
   * 把 from 及其整棵子树在本地索引里改写成 to —— 改名就是移动的特例。
   * 笔记行、目录集合、已列过的目录、以及已经落盘的正文副本都要跟着走，
   * 否则缓存优先后列表会同时显示新旧两个位置。
   */
  private async repath(from: string, to: string): Promise<void> {
    this.invalidateTitleSnapshot();
    this.markTombstone(from);
    this.clearTombstone(to);
    const fromPrefix = `${from}/`;
    const inSubtree = (rel: string): boolean => rel === from || rel.startsWith(fromPrefix);
    for (const rel of [...this.swappedBodies.keys()]) {
      if (inSubtree(rel)) this.swappedBodies.delete(rel);
    }
    const intoTrash = to === '.trash' || to.startsWith('.trash/');

    for (const rel of Object.keys(this.meta.notes)) {
      if (!inSubtree(rel)) continue;
      const next = to + rel.slice(from.length);
      const row = this.meta.notes[rel];
      delete this.meta.notes[rel];
      row.folder = parentOf(next);
      this.meta.notes[next] = row;
      // 冲突合并基线随笔记走（改名 / 移动保留；进回收站不再需要，直接清掉）
      try {
        const base = await this.store.read(baseFile(rel));
        if (base !== null) {
          if (intoTrash) {
            await this.store.remove(baseFile(rel));
          } else {
            await this.store.write(baseFile(next), base);
            await this.store.remove(baseFile(rel));
          }
        }
      } catch {
        // 基线搬不过去下一轮冲突走保守路径
      }
      if (!row.cached) continue;
      try {
        const body = await this.store.read(noteFile(rel));
        if (body !== null) {
          await this.store.write(noteFile(next), body);
          await this.store.remove(noteFile(rel));
        }
      } catch {
        // 副本搬不过去下次读云端补上
      }
    }
    // 改名 / 移动 / 进回收站：原路径的冲突快照一律清理（不跟着搬到新名字下）
    await this.dropConflictSnapshots(inSubtree);

    // 附件（二进制）跟着路径走：索引行换键，已缓存的字节也搬到新键下
    for (const rel of Object.keys(this.meta.attachments)) {
      if (!inSubtree(rel)) continue;
      const next = to + rel.slice(from.length);
      const row = this.meta.attachments[rel];
      delete this.meta.attachments[rel];
      this.meta.attachments[next] = row;
      try {
        const bytes = await this.store.readBytes(binaryFile(rel));
        if (bytes !== null) {
          await this.store.writeBytes(binaryFile(next), bytes);
          await this.store.removeBytes(binaryFile(rel));
        }
      } catch {
        // 字节搬不过去走云端重新拉；索引已经指向新路径
      }
    }

    for (const set of [this.folders, this.listed]) {
      for (const dir of [...set]) {
        if (!inSubtree(dir)) continue;
        set.delete(dir);
        set.add(to + dir.slice(from.length));
      }
    }

    this.checkedAt.delete(parentOf(from));
    this.checkedAt.delete(parentOf(to));
  }

  async mkdir(path: string): Promise<void> {
    await this.ready;
    if (!path || this.folders.has(path)) return;
    this.clearTombstone(path);
    this.folders.add(path);
    // 刚建的空目录本地就知道是空的：记成「列过」，打开它不用先发一次 PROPFIND
    this.listed.add(path);
    this.enqueueOp({ kind: 'mkdir', path });
    this.scheduleSave();
    this.notify();
  }

  async ensureDir(path: string): Promise<void> {
    await this.ready;
    const clean = path.replace(/^\/+|\/+$/g, '');
    if (!clean || this.folders.has(clean)) return;
    this.clearTombstone(clean);
    let acc = '';
    for (const seg of clean.split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      if (!this.folders.has(acc)) this.folders.add(acc);
    }
    // 只记最深那层：执行时 inner.ensureDir 会逐级 MKCOL（已存在的 405 当成功）
    this.enqueueOp({ kind: 'mkdir', path: clean });
    this.scheduleSave();
    this.notify();
  }

  /* ------------------------------ 出站队列执行 / 正文补推 ------------------------------ */

  /** 同一路径的本地状态提交互斥（见 pathLocks） */
  private async withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const tail = this.pathLocks.get(path) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = tail.then(() => gate);
    this.pathLocks.set(path, next);
    await tail;
    try {
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(path) === next) this.pathLocks.delete(path);
    }
  }

  /** 多路径加锁：按路径字典序去重依次获取，避免两个相反方向的移动互相死锁 */
  private async withPathLocks<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
    const keys = [...new Set(paths.filter(Boolean))].sort();
    const run = (index: number): Promise<T> =>
      index >= keys.length ? fn() : this.withPathLock(keys[index], () => run(index + 1));
    return run(0);
  }

  /** 行状态指纹：revalidate 在途期间只要状态变了就作废整轮结果 */
  private rowStamp(row: NoteRow | undefined): string {
    if (!row) return '∅';
    return [
      row.dirty ? '1' : '0',
      row.cached ? '1' : '0',
      row.etag ?? '',
      row.mtime ?? 0,
      row.remoteMtime ?? '',
      row.baseEtag ?? '',
      row.baseMtime ?? '',
      row.title ?? '',
      row.folder ?? '',
    ].join('|');
  }

  /**
   * 推一篇 dirty 笔记到云端（同一篇严格串行）。
   *
   * 云端确实被别人改过时：
   *   - 有共同基线 → 三路合并；能合就静默把合并版写回本地并 PUT，不生副本/快照；
   *   - 合不了（或没有基线）→ 本地版保留为主并 PUT 覆盖云端，云端那一版先落「冲突快照」。
   * 不再返回 conflict，也不自动 fork 新笔记；快照通过 conflictSnapshots()/notesApi 读取处理。
   */
  async pushWrite(
    path: string,
  ): Promise<{ status: 'pushed' | 'conflict' | 'skipped'; remoteMtime?: number }> {
    await this.ready;
    const tail = this.writeQueues.get(path) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = tail.then(() => gate);
    this.writeQueues.set(path, next);
    await tail;
    try {
      return await this.pushWriteNow(path);
    } finally {
      release();
      if (this.writeQueues.get(path) === next) this.writeQueues.delete(path);
    }
  }

  private async pushWriteNow(
    path: string,
  ): Promise<{ status: 'pushed' | 'conflict' | 'skipped'; remoteMtime?: number }> {
    const row = this.meta.notes[path];
    if (!row || !row.dirty) return { status: 'skipped' };
    const baseEtag = row.baseEtag ?? '';
    const baseMtime = row.baseMtime ?? 0;
    let remote: { etag: string; mtime: number } | null = null;
    try {
      const stat = await this.inner.stat(path);
      this.markOnline();
      remote = { etag: stat.etag ?? '', mtime: stat.mtime };
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not_found') remote = null;
      else throw error;
    }
    const changed =
      remote !== null &&
      (baseEtag && remote.etag
        ? remote.etag !== baseEtag
        // 没有 etag 可用时退回 mtime；服务端只到秒，留 1 秒容差
        : remote.mtime > baseMtime + 1000);

    const snapshot = async (): Promise<{
      baseRaw: string | null;
      localBody: string | null;
      versionAtRead: number;
    }> => {
      let baseRaw: string | null = null;
      let localBody: string | null = null;
      let versionAtRead = 0;
      await this.withPathLock(path, async () => {
        baseRaw = await this.readBase(path);
        localBody = await this.readCache(path);
        versionAtRead = row.mtime;
      });
      return { baseRaw, localBody, versionAtRead };
    };

    if (!changed) {
      const first = await snapshot();
      if (first.localBody === null) return { status: 'skipped' };
      if (first.baseRaw === null || first.baseRaw === first.localBody) {
        return this.putLocalBody(path, row);
      }
      /*
       * 指纹判「云端没变」，但缓存正文与基线不一致（本地确有改动）时仍做一次云端正文核验：
       * 云端内容等于基线 → merge3 结果就是本地版；若 etag 相同却内容不同 / 基线错配，
       * 会走真正的三路合并或保守快照，绝不盲 PUT 覆盖对方改动。
       */
      let remoteRaw: string;
      try {
        remoteRaw = await this.inner.read(path);
        this.markOnline();
      } catch (error) {
        if (error instanceof StorageError && error.code === 'not_found') {
          return this.putLocalBody(path, row);
        }
        throw error;
      }
      const latest = await snapshot();
      if (latest.localBody === null) return { status: 'skipped' };
      return this.mergeAndPush(path, row, {
        remoteRaw,
        baseRaw: latest.baseRaw,
        localBody: latest.localBody,
        versionAtRead: latest.versionAtRead,
        baseEtag,
        baseMtime,
        remoteEtag: remote?.etag ?? '',
        remoteMtime: remote?.mtime ?? Date.now(),
      });
    }

    // 云端换过版本：读远端全文 + 共同基线，尝试三路合并
    let remoteRaw: string;
    try {
      remoteRaw = await this.inner.read(path);
      this.markOnline();
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not_found') {
        return this.putLocalBody(path, row);
      }
      throw error;
    }
    const latest = await snapshot();
    if (latest.localBody === null) return { status: 'skipped' };
    return this.mergeAndPush(path, row, {
      remoteRaw,
      baseRaw: latest.baseRaw,
      localBody: latest.localBody,
      versionAtRead: latest.versionAtRead,
      baseEtag,
      baseMtime,
      remoteEtag: remote?.etag ?? '',
      remoteMtime: remote?.mtime ?? Date.now(),
    });
  }

  private async mergeAndPush(
    path: string,
    row: NoteRow,
    input: {
      remoteRaw: string;
      baseRaw: string | null;
      localBody: string;
      versionAtRead: number;
      baseEtag: string;
      baseMtime: number;
      remoteEtag: string;
      remoteMtime: number;
    },
  ): Promise<{ status: 'pushed' | 'conflict' | 'skipped'; remoteMtime?: number }> {
    const { remoteRaw, baseRaw, localBody, versionAtRead, baseEtag, baseMtime, remoteEtag, remoteMtime } = input;

    if (remoteRaw === localBody) {
      // 内容一致（只是指纹变了）：对齐基线即可，不 PUT、不生快照
      await this.withPathLock(path, async () => {
        if (this.meta.notes[path] !== row) return;
        row.etag = remoteEtag;
        row.remoteMtime = remoteMtime || Date.now();
        if (row.mtime === versionAtRead) {
          row.dirty = false;
          row.baseEtag = undefined;
          row.baseMtime = undefined;
          await this.removeBase(path);
        } else {
          row.baseEtag = row.etag;
          row.baseMtime = row.remoteMtime;
          await this.writeBase(path, localBody);
        }
        this.scheduleSave();
        this.notify();
      });
      this.markOnline();
      this.markSynced();
      return { status: 'pushed' };
    }

    let chosen = localBody;
    let mergedClean = false;
    if (baseRaw !== null) {
      const merged = merge3(baseRaw, localBody, remoteRaw);
      if (merged.clean) {
        chosen = merged.text;
        mergedClean = true;
      }
    }
    if (!mergedClean) {
      // 真冲突（或没有基线）：本地版保留为主，先把云端这一版落成快照再覆盖云端
      await this.addConflictSnapshot(path, remoteRaw);
    }

    let result: WriteResult;
    try {
      result = await this.inner.write(path, chosen);
    } catch (error) {
      if (isOffline(error)) this.markOffline();
      throw error;
    }
    this.markOnline();
    this.markSynced();

    // 状态提交与本地 write()/revalidate 互斥：期间用户又改了（mtime 变）就不能覆盖新改动
    await this.withPathLock(path, async () => {
      if (this.meta.notes[path] !== row) return;
      if (mergedClean && chosen !== localBody && row.mtime === versionAtRead) {
        await this.writeCache(path, chosen);
      }
      row.etag = result.etag || '';
      row.remoteMtime = Date.now();
      if (row.mtime === versionAtRead) {
        row.dirty = false;
        row.baseEtag = undefined;
        row.baseMtime = undefined;
        await this.removeBase(path);
      } else {
        /*
         * 推送期间用户又改了：保留改动前的云端基线用于下一轮三路合并；
         * 下一次的 base 是这次 PUT/合并所基于的本地版本（不是 chosen：合并版含对方改动，
         * 新本地改动是在旧本地版上做的，用 localBody 作 base 才能把两边都并进去）。
         */
        row.baseEtag = baseEtag;
        row.baseMtime = baseMtime;
        await this.writeBase(path, localBody);
      }
      this.scheduleSave();
      this.notify();
      if (!mergedClean || chosen !== localBody) this.notifyData();
    });
    return { status: 'pushed' };
  }

  /** 正常路径（云端没变 / 云端不存在）：把本地缓存正文直接 PUT 上去 */
  private async putLocalBody(
    path: string,
    row: NoteRow,
  ): Promise<{ status: 'pushed' | 'conflict' | 'skipped'; remoteMtime?: number }> {
    let body: string | null = null;
    let versionAtRead = row.mtime;
    await this.withPathLock(path, async () => {
      body = await this.readCache(path);
      versionAtRead = row.mtime;
    });
    if (body === null) return { status: 'skipped' };
    const payload = body;
    const result = await this.inner.write(path, payload);
    await this.withPathLock(path, async () => {
      if (this.meta.notes[path] !== row) return;
      row.etag = result.etag || '';
      row.remoteMtime = Date.now();
      if (row.mtime === versionAtRead) {
        row.dirty = false;
        row.baseEtag = undefined;
        row.baseMtime = undefined;
        await this.removeBase(path);
      } else {
        row.baseEtag = row.etag;
        row.baseMtime = row.remoteMtime;
        await this.writeBase(path, payload);
      }
      this.scheduleSave();
      this.notify();
    });
    this.markOnline();
    this.markSynced();
    return { status: 'pushed' };
  }

  /** 按入队顺序补发结构变更。离线 / 限流时停在原地，下轮接着来 */
  async drainOutbox(): Promise<boolean> {
    if (this.outboxDraining) return this.outboxDraining;
    this.outboxDraining = (async () => {
      let worked = false;
      while (this.outbox.length) {
        const op = this.outbox[0];
        try {
          await this.execOutboxOp(op);
          this.markSynced();
        } catch (error) {
          if (isOffline(error)) {
            this.markOffline();
            break;
          }
          if (inBackoff() || (error instanceof StorageError && (error.status === 503 || error.status === 429))) {
            break;
          }
          /*
           * 复合升级 op 承载云端多步搬迁：除明确的永久性拒绝（鉴权 / 权限 / 路径冲突等）外
           * 一律留在队首下轮重试，不能像单步结构操作那样跳过 —— 跳过会留下云上半升级状态。
           */
          if (op.kind === 'upgrade') {
            const permanent =
              error instanceof StorageError &&
              (error.code === 'unauthorized' ||
                error.code === 'forbidden' ||
                error.status === 400 ||
                error.status === 401 ||
                error.status === 403 ||
                error.status === 409 ||
                error.status === 412);
            if (!permanent) break;
          }
          // 其它错误（权限 / 路径已不存在等）不堵住后面的操作：跳过这一条
          console.warn('[donote] 出站操作失败，已跳过', op.kind, op, error);
        }
        this.outbox.shift();
        await this.persistOutbox();
        worked = true;
        this.scheduleSave();
        this.notify();
      }
      return worked;
    })().finally(() => {
      this.outboxDraining = null;
    });
    return this.outboxDraining;
  }

  private async execOutboxOp(op: OutboxOp): Promise<void> {
    if (op.kind === 'mkdir') {
      await this.inner.ensureDir(op.path);
      this.markOnline();
      return;
    }
    if (op.kind === 'delete') {
      await this.inner.delete(op.path);
      this.markOnline();
      return;
    }
    if (op.kind === 'put') {
      // 附件补传：字节在本地缓存里；缓存已经没有了（被删 / 被清）就没东西可传
      const bytes = await this.store.readBytes(binaryFile(op.path));
      if (bytes === null) return;
      await this.inner.ensureDir(parentOf(op.path));
      await this.inner.write(op.path, bytes);
      this.markOnline();
      return;
    }
    if (op.kind === 'upgrade') {
      await this.withPathLock(op.to, () => this.execUpgrade(op));
      return;
    }
    try {
      await this.inner.move(op.from, op.to);
      this.markOnline();
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      // 源在云端还不存在（本地新建后马上改名，正文由随后的 write 落到新路径）
      if (error.code === 'not_found' || error.status === 404) return;
      // 目标已存在：逐项合并，不覆盖对方同名文件
      if (error.code === 'conflict') {
        await this.withPathLocks([op.from, op.to], () => this.mergeMove(op.from, op.to));
        return;
      }
      throw error;
    }
  }

  /**
   * 执行复合升级 op：建目录 → MOVE 笔记 → MOVE 附件目录 → 可选 PUT 正文 → 刷新云端基线。
   * 每一步都幂等（源 404 = 上次已做或本来就无），临时失败由 drainOutbox 保留队首重试。
   */
  private async execUpgrade(op: OutboxUpgrade): Promise<void> {
    const dir = parentOf(op.to);
    if (dir) await this.inner.ensureDir(dir);

    // 1) 笔记文件：源不存在（上次已搬 / 新笔记从未上云，后面由 PUT 正文新建）都视为跳过
    try {
      await this.inner.move(op.from, op.to);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }

    // 2) 附件目录：没有附件 / 上次已搬 → 404 跳过
    if (op.assetsFrom !== op.assetsTo) {
      try {
        await this.inner.move(op.assetsFrom, op.assetsTo);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }

    // 3) 最新正文：本地缓存里的（含引用改写后的版本；补发期间用户又改了也取最新）
    const row = this.meta.notes[op.to];
    const needBody = op.pushBody || Boolean(row?.dirty);
    const bodyAt = row?.mtime;
    let pushed = false;
    if (needBody) {
      const body = await this.readCache(op.to);
      if (body !== null) {
        await this.inner.write(op.to, body);
        pushed = true;
      }
    }

    /*
     * 4) 刷新冲突基线：云端 MOVE 会换 ETag/mtime，沿用搬前的 base 会把
     * 「升级后第一次保存 / 下次编辑」误判成别人改过而生冲突副本。
     */
    if (row) {
      try {
        const stat = await this.inner.stat(op.to);
        row.etag = stat.etag || '';
        row.remoteMtime = stat.mtime;
        if (pushed && row.mtime === bodyAt) row.dirty = false;
        if (row.dirty) {
          // 补发期间用户又改了：这次推上去的是新的云端基线，新改动继续排队
          row.baseEtag = row.etag;
          row.baseMtime = row.remoteMtime;
        } else {
          row.baseEtag = undefined;
          row.baseMtime = undefined;
        }
      } catch (error) {
        const permanent =
          error instanceof StorageError &&
          (error.code === 'unauthorized' ||
            error.code === 'forbidden' ||
            error.status === 400 ||
            error.status === 401 ||
            error.status === 403 ||
            error.status === 409 ||
            error.status === 412);
        if (!isNotFound(error) && !permanent) throw error;
        if (row) {
          if (isNotFound(error)) {
            row.etag = '';
            row.remoteMtime = 0;
          }
          // 拿不到新指纹也清掉搬之前的旧基线，避免下次拿旧 etag 误判冲突
          if (!row.dirty) {
            row.baseEtag = undefined;
            row.baseMtime = undefined;
          }
        }
      }
    }

    this.markOnline();
    this.scheduleSave();
    this.notify();
  }

  private async mergeMove(from: string, to: string): Promise<void> {
    const target = await this.inner.list(to);
    const taken = new Set(target.map((entry) => entry.name));
    const source = await this.inner.list(from);
    for (const entry of source) {
      let name = entry.name;
      const dot = name.lastIndexOf('.');
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (taken.has(name)) {
        name = `${base} ${n}${ext}`;
        n += 1;
      }
      taken.add(name);
      await this.inner.move(entry.path, `${to}/${name}`);
    }
    await this.inner.delete(from);
    this.markOnline();
  }

  async batch(operations: BatchOperation[]): Promise<BatchResult[]> {
    const results = await this.inner.batch(operations);
    results.forEach((result, index) => {
      const op = operations[index];
      if (!result.ok || op.type !== 'write' || typeof op.content !== 'string') return;
      void this.writeCache(op.path, op.content);
    });
    return results;
  }
}
