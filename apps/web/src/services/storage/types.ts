/**
 * 存储后端抽象层。
 *
 * 上层业务（笔记 / 文件夹 / 搜索 / 回收站）只依赖这里定义的接口，
 * 不关心底层是坚果云，还是 Nextcloud / 群晖 / 用户自建的 WebDAV 服务器。
 *
 * 路径约定：所有 path 都是「相对同步根」的路径，例如
 *   ''            同步根本身
 *   '工作/周报.md'  同步根下的笔记
 * 不以 `/` 开头，也不含同步根前缀。适配器内部负责拼成绝对地址。
 * 这个约定沿用改造前的 rel 语义，业务层因此几乎不用改。
 */

/**
 * 存储后端种类。
 * - `webdav`：标准 WebDAV 协议。坚果云、Nextcloud、群晖、自建服务都走它，差别只在地址与凭据；
 * - `local`：本地模式，不连任何服务器，文件就在这台机器上（见 `local.ts`）。
 */
export type StorageKind = 'webdav' | 'local';

/** 默认服务器：坚果云。用户可以改成任意 WebDAV 地址 */
export const DEFAULT_BASE_URL = 'https://dav.jianguoyun.com/dav';

/** 同步根：DoNote 只在这个目录里活动，不碰用户网盘里的其它东西 */
export const DEFAULT_ROOT = '/DoNote';

export interface StorageConfig {
  kind: StorageKind;
  /** WebDAV 基地址（不含同步根），例如 https://dav.jianguoyun.com/dav */
  baseUrl: string;
  /** 账号。坚果云是注册邮箱，自建服务多为用户名 */
  account: string;
  /** 密码。坚果云必须用「应用密码」，不是登录密码 */
  password: string;
  /** 同步根。DoNote 只在这个目录里活动，不碰用户网盘里的其它东西 */
  root: string;
}

export interface ConnectResult {
  /** 同步根此前不存在，是这次连接顺手建出来的 */
  createdRoot: boolean;
}

export interface FileStat {
  path: string;
  size: number;
  mtime: number;
  isDirectory: boolean;
  /**
   * 服务端内容指纹（PROPFIND 的 getetag）。
   * 本地缓存用它判断「缓存是否过期」；有的 WebDAV 服务不返回，此时为空串，
   * 调用方退回按 mtime 判断。
   */
  etag: string;
}

export interface DirEntry {
  name: string;
  /** 相对同步根的路径 */
  path: string;
  isDirectory: boolean;
  size?: number;
  mtime?: number;
  /** 内容指纹。服务端不返回时省略，调用方改用 mtime */
  etag?: string;
}

export interface WriteResult {
  /** 同 FileStat.etag，本批次为空串 */
  etag: string;
  mtime: number;
}

/**
 * 可写内容。笔记正文是 string；附件是二进制。
 * 二进制只走 ArrayBuffer —— Blob 在端上的 fetch 实现里支持度不一，调用方自己转。
 */
export type WriteContent = string | Blob | ArrayBuffer;

export interface ReadOptions {
  /**
   * 有本地副本就先给副本（打开笔记用，追求秒开），
   * 同时在后台比对内容指纹，不一致再把副本换掉。
   * 不传则一律以云端为准 —— 读改写（保存 / 删除 / 恢复）必须走这条，
   * 否则会拿旧内容覆盖掉别人刚改的东西。
   */
  preferCache?: boolean;
  /**
   * `preferCache` 命中副本后，要不要再发一次 `stat` 校验它是否过期。
   *
   * **默认 false**：批量补齐显示（列表摘要、回收站条目标题）只用副本，
   * 一次校验都别发 —— 每条一个请求、接口 3.2 秒一个，几十条就是几十秒白等，
   * 而这些东西本来就不需要"最新"。
   * 只有**用户真的打开正文**时才传 true（`notes.ts` 的 `get`）：那里读旧内容是要出事的。
   */
  verify?: boolean;
}

export interface ListOptions {
  /**
   * 跳过本地缓存，直接问云端。
   *
   * 判据：**这次列目录的结果被用来决定「叫什么名字 / 会不会覆盖 / 要不要删」时用 true**
   * （新建重名检查、搬运时的重名避让、解散文件夹前点清里面有什么）；
   * 拿旧列表去查重等于没查，拿去判断「能不能删」会误删。
   * 纯粹拿来显示的列表一律不传，走本地优先。
   */
  fresh?: boolean;
  /** 后台目录校验用：请求排到交互请求之后，只能用保底之外的令牌 */
  background?: boolean;
}

export type BatchOperation =
  | { type: 'write'; path: string; content: string; etag?: string }
  | { type: 'delete'; path: string }
  | { type: 'move'; from: string; to: string }
  | { type: 'mkdir'; path: string };

export interface BatchResult {
  op: BatchOperation;
  ok: boolean;
  /** ok 为 false 时带上原因。单条失败不会中断整个批次 */
  error?: StorageError;
  etag?: string;
  mtime?: number;
}

export type StorageErrorCode =
  /** 还没连接就来调业务接口 */
  | 'not_connected'
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  /** 目标已存在（MOVE 的 412） */
  | 'conflict'
  /** 请求根本没发出去，或发出去了没人应答 */
  | 'unreachable'
  /**
   * 撞上限流，且还在退避期 —— 请求**没有发出去**。
   * 由 transport 直接抛出（见 storage/backoff.ts）：退避期内再发只会把档位翻倍。
   */
  | 'rate_limited'
  | 'other';

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  /** HTTP 状态码；网络层失败时为 0 */
  readonly status: number;

  constructor(code: StorageErrorCode, message: string, status = 0) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.status = status;
  }
}

export interface StorageAdapter {
  readonly kind: StorageKind;

  /**
   * 连接并校验。凭据由上层注入，适配器不负责持久化。
   * 返回 createdRoot 以便上层提示「顺手建好了同步目录」。
   */
  connect(config: StorageConfig): Promise<ConnectResult>;
  /**
   * 只装配配置、不发任何请求。
   * 给「启动时从系统凭据恢复连接态」用 —— 凭据在连接那一刻已经校验过，
   * 每次启动再打一次探测是白耗限流配额。
   */
  adopt(config: StorageConfig): void;
  disconnect(): Promise<void>;
  testConnection(): Promise<boolean>;

  /* 单文件 / 单目录 */
  read(path: string, options?: ReadOptions): Promise<string>;

  /**
   * 批量取正文，只给**本地全文搜索**用。
   *
   * 硬约定：只取本机已有的东西，**不在这里发网络请求**。
   * 搜索框每停 300ms 就要重跑一次，而网盘模式的出网闸门是全球 1 个在途、3.2 秒一个
   * —— 一百篇笔记的全文扫描会拖成五分钟，还会把 600 次 / 30 分钟的额度烧掉大半。
   * 没有本地副本的条目直接缺席（不出现在返回的 Map 里），调用方退回标题 / 摘要素匹配。
   */
  cachedBodies(paths: string[]): Promise<Map<string, string>>;

  /** 读原始字节（导出 HTML 时把图片内嵌成 base64 用）。不走缓存，直接问云端。 */
  readBytes(path: string): Promise<ArrayBuffer>;
  write(path: string, content: WriteContent, etag?: string): Promise<WriteResult>;
  delete(path: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  stat(path: string): Promise<FileStat>;
  list(path: string, options?: ListOptions): Promise<DirEntry[]>;
  /** 创建单层目录。已存在视为成功 */
  mkdir(path: string): Promise<void>;
  /**
   * 本地索引里是否已经有这个条目（不碰网络）。只有带缓存的实现提供；
   * 调用方拿它做「改名前先看目标在不在」这类前置校验，免得为了一个存在性判断排队等请求。
   */
  localExists?(path: string): boolean;
  /** 逐级创建目录，等价于对每一级连续调用 mkdir。业务层建深层路径时用 */
  ensureDir(path: string): Promise<void>;

  /**
   * 批量执行。WebDAV 没有原生批量接口，实现是串行执行 + 去重，
   * 目的是把并发压下来避免触发限流，并在可能的范围内少发请求。
   */
  batch(operations: BatchOperation[]): Promise<BatchResult[]>;
}
