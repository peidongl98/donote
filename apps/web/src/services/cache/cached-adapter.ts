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
import { inBackoff } from '@/storage/backoff';
import type { CacheStore } from './store';
import type { OutboxOp } from './outbox';
import {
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

/** 同一目录多久不重复校验。太短会把限流额度烧在反复切页上；跨进程保留，重开应用也算数 */
const LIST_TTL_MS = 60_000;
/** 后台校验的并行度。出网已被全局闸门压成串行，这里的 2 只是不让队列一条条空等 */
const CHECK_CONCURRENCY = 2;
/** 两次后台校验之间的最小间隔 */
const CHECK_GAP_MS = 150;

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
  private queue: string[] = [];
  private queued = new Set<string>();
  private checking = 0;
  private netHandler: (() => void) | null = null;
  private lifeHandler: (() => void) | null = null;
  /** 结构变更出站队列：本地已改、云端待补发。按 seq 先进先出 */
  private outbox: OutboxOp[] = [];
  private outboxSeq = 0;
  private outboxDraining: Promise<boolean> | null = null;
  /** 后台有人等活了就敲一下（BackgroundWork 挂的），不用等 5 秒心跳 */
  private wake: (() => void) | null = null;

  constructor(
    private inner: StorageAdapter,
    private store: CacheStore,
    private root: string,
  ) {
    this.meta = emptyMeta(root);
    this.ready = this.hydrate().then(() => {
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
        this.outbox = parsed.filter(
          (op): op is OutboxOp =>
            !!op &&
            typeof op === 'object' &&
            typeof (op as OutboxOp).seq === 'number' &&
            ['move', 'delete', 'mkdir', 'put'].includes((op as OutboxOp).kind),
        );
        this.outboxSeq = this.outbox.reduce((max, op) => Math.max(max, op.seq), 0);
      }
    } catch {
      this.outbox = [];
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
      | { kind: 'put'; path: string },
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

  private async writeCache(rel: string, text: string): Promise<void> {
    try {
      await this.store.write(noteFile(rel), text);
      const row = this.row(rel);
      const first = !row.cached;
      row.cached = true;
      this.scheduleSave();
      // 只在「从没缓存变成有缓存」时通知，列表里那篇要从浅灰变回正常色
      if (first) this.notify();
    } catch {
      // 缓存写不进去不影响正常读写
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

  /** 直接读本地副本，不碰网络。冲突处理要看本地版本时用 */
  localCopy(rel: string): Promise<string | null> {
    return this.readCache(rel);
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
    const text = await this.inner.read(rel);
    await this.writeCache(rel, text);
    const stat = await this.inner.stat(rel);
    const row = this.row(rel);
    row.mtime = stat.mtime;
    row.etag = stat.etag;
    row.remoteMtime = stat.mtime;
    row.dirty = false;
    row.baseEtag = undefined;
    row.baseMtime = undefined;
    this.scheduleSave();
    this.notify();
  }

  /** 冲突时选「保留本地」：把副本直接推上去，覆盖云端 */
  async keepLocal(rel: string): Promise<void> {
    const body = await this.readCache(rel);
    if (body === null) return;
    const result = await this.inner.write(rel, body);
    const row = this.row(rel);
    row.dirty = false;
    row.baseEtag = undefined;
    row.baseMtime = undefined;
    row.etag = result.etag || '';
    row.remoteMtime = Date.now();
    // 推上去的就是本地这份内容：保留本地时间戳，别让列表排序 / 摘要缓存键跟着推送时刻跳
    this.markOnline();
    this.scheduleSave();
    this.notify();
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
    for (const fn of this.listeners) fn();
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
    let cached: ArrayBuffer | null = null;
    try {
      cached = await this.store.readBytes(binaryFile(path));
    } catch {
      cached = null;
    }
    if (cached !== null) return cached;
    try {
      const bytes = await this.inner.readBytes(path);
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
      if (this.row(path).dirty) return;
      const stat = await this.inner.stat(path);
      const row = this.row(path);
      this.markOnline();
      const same = row.etag && stat.etag ? row.etag === stat.etag : sameSecond(row.mtime, stat.mtime);
      if (same) {
        /*
         * 内容没变：只补指纹，mtime 保留本地时间。
         * 服务端的 mtime 是「云端文件的最后写入时刻」，本地这份是「用户改它的时刻」——
         * 两者只差几秒，但摘要缓存按 mtime 认版本，把本地时间换成服务端时间会让
         * 刚改完的笔记在列表里摘要变空，更新时间也跟着跳。
         */
        if (!row.etag) row.etag = stat.etag;
        row.remoteMtime = stat.mtime;
        this.scheduleSave();
        return;
      }
      // 对方换过版本：换成云端的时间与指纹，随后重新拉正文
      row.mtime = stat.mtime;
      row.etag = stat.etag;
      row.remoteMtime = stat.mtime;
      const text = await this.inner.read(path);
      await this.writeCache(path, text);
      this.notifyData();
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
    if (typeof content !== 'string') {
      return this.writeBinary(path, content, etag);
    }
    await this.writeCache(path, content);
    const row = this.row(path);
    if (!row.dirty) {
      row.baseEtag = row.etag || '';
      // 基线取「云端那一版」的时间，不取本地内容时刻：推送排队可能让服务端 mtime 晚好几秒
      row.baseMtime = row.remoteMtime ?? row.mtime ?? 0;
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
  private async fetchDir(path: string): Promise<DirEntry[]> {
    const entries = await this.inner.list(path);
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
    const last = this.checkedAt.get(path) ?? 0;
    if (Date.now() - last < LIST_TTL_MS) return;
    this.queued.add(path);
    this.queue.push(path);
    void this.drain();
  }

  private async drain(): Promise<void> {
    while (this.checking < CHECK_CONCURRENCY && this.queue.length) {
      const path = this.queue.shift() as string;
      this.checking++;
      try {
        await this.fetchDir(path);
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
      const gone = op.kind === 'delete' ? op.path : op.kind === 'move' ? op.from : '';
      if (gone && (rel === gone || rel.startsWith(`${gone}/`))) return true;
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
      if (this.pendingGone(entry.path)) continue;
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

  async delete(path: string): Promise<void> {
    await this.ready;
    await this.forget(path);
    this.enqueueOp({ kind: 'delete', path });
    this.scheduleSave();
    this.notify();
  }

  /**
   * 从本地索引里摘掉一个条目及其整棵子树。
   * 删目录时里面的东西会跟着在云端消失，索引必须一起清，否则列表会留下幽灵条目。
   */
  private async forget(path: string): Promise<void> {
    const prefix = `${path}/`;
    const inSubtree = (rel: string): boolean => rel === path || rel.startsWith(prefix);

    await this.forgetCopy(path);
    for (const rel of Object.keys(this.meta.notes)) {
      if (rel === path || !rel.startsWith(prefix)) continue;
      await this.forgetCopy(rel);
      delete this.meta.notes[rel];
    }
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
    const sourceKnown = this.localExists(from) || this.outboxState(from) === 'exists';
    await this.repath(from, to);
    this.enqueueOp({ kind: 'move', from, to, sourceKnown });
    this.scheduleSave();
    this.notify();
  }

  /**
   * 把 from 及其整棵子树在本地索引里改写成 to —— 改名就是移动的特例。
   * 笔记行、目录集合、已列过的目录、以及已经落盘的正文副本都要跟着走，
   * 否则缓存优先后列表会同时显示新旧两个位置。
   */
  private async repath(from: string, to: string): Promise<void> {
    const fromPrefix = `${from}/`;
    const inSubtree = (rel: string): boolean => rel === from || rel.startsWith(fromPrefix);

    for (const rel of Object.keys(this.meta.notes)) {
      if (!inSubtree(rel)) continue;
      const next = to + rel.slice(from.length);
      const row = this.meta.notes[rel];
      delete this.meta.notes[rel];
      row.folder = parentOf(next);
      this.meta.notes[next] = row;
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

  /** 把一篇 dirty 笔记推到云端。冲突时保留 dirty，交给 sync store 去生成冲突副本 */
  async pushWrite(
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
    if (remote !== null) {
      const changed =
        baseEtag && remote.etag
          ? remote.etag !== baseEtag
          // 没有 etag 可用时退回 mtime；服务端只到秒，留 1 秒容差，
          // 免得把自己上一次推送后的同一秒当成「别人改过」
          : remote.mtime > baseMtime + 1000;
      if (changed) return { status: 'conflict', remoteMtime: remote.mtime };
    }
    const body = await this.readCache(path);
    if (body === null) return { status: 'skipped' };
    const versionAtRead = row.mtime;
    const result = await this.inner.write(path, body);
    /*
     * 推上去的就是现在这份内容：记下「云端版本」的指纹与大致时间（PUT 完成时刻），
     * 下次本地改动拿它当冲突基线 —— 推送排队可能隔了好几秒才上云，不能拿本地写入时刻去比。
     */
    row.etag = result.etag || '';
    row.remoteMtime = Date.now();
    if (row.mtime === versionAtRead) {
      row.dirty = false;
      row.baseEtag = undefined;
      row.baseMtime = undefined;
    } else {
      // 推送期间用户又改了：这次 PUT 只把旧一版变成新的云端基线，新改动继续留在 dirty 里等下一轮
      row.baseEtag = row.etag;
      row.baseMtime = row.remoteMtime;
    }
    // 同上：内容还是用户改的那一份，mtime 不动（列表顺序 / 摘要缓存键保持稳定）
    this.markOnline();
    this.scheduleSave();
    this.notify();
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
        } catch (error) {
          if (isOffline(error)) {
            this.markOffline();
            break;
          }
          if (inBackoff() || (error instanceof StorageError && (error.status === 503 || error.status === 429))) {
            break;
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
    try {
      await this.inner.move(op.from, op.to);
      this.markOnline();
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      // 源在云端还不存在（本地新建后马上改名，正文由随后的 write 落到新路径）
      if (error.code === 'not_found' || error.status === 404) return;
      // 目标已存在：逐项合并，不覆盖对方同名文件
      if (error.code === 'conflict') {
        await this.mergeMove(op.from, op.to);
        return;
      }
      throw error;
    }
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
