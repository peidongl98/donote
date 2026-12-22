/**
 * 后台两件事：空闲预拉取、dirty 回推。
 *
 * 预拉取 —— 用户停手 30 秒后，慢慢把没缓存过的笔记正文拉下来，
 * 让「断网时能看的」一点点变多。一轮 2 篇；撞上限流（503 / 429）就停手，
 * 退避档位由出网层统一记（见 storage/backoff.ts），这里不自己算冷却时间。
 * 一轮什么都没拉到（说明都缓存过了）就把下次检查推到 10 分钟后，免得空转着刷目录。
 *
 * 回推 —— 断网时标了 dirty 的笔记，恢复联网后按 mtime 比较：
 * 本地更新就推上去；云端更新就报冲突，交给用户决定留哪边。
 */
import { StorageError } from '@/services/storage';
import { inBackoff } from '@/storage/backoff';
import { canUseBackgroundToken } from '@/storage/gate';
import type { CachedStorage } from './cached-adapter';

/** 多久没操作算空闲 */
const IDLE_MS = 30_000;
/**
 * 一轮拉几篇。
 *
 * 曾经是 6：大库上每轮 6 篇正文就是几百次 GET，占满整个 30 分钟额度，
 * 而换来的收益只是「断网时能多看的几篇」—— 用户感知不到，额度却实实在在烧掉了。
 * 闸门限速之后单篇成本更高（每篇至少隔 3.2 秒），所以降到 2。
 */
const BATCH = 2;
/** 篇与篇之间的间隔 */
const GAP_MS = 2_500;
/** 一轮无事可做后，隔多久再看一眼 */
const IDLE_EMPTY_MS = 10 * 60_000;
/** 调度心跳 */
const TICK_MS = 5_000;
/** 离线时多久探一次连接 */
const PROBE_MS = 60_000;

export interface BackgroundDeps {
  /** 同步根下所有笔记的相对路径 */
  listNotes(): Promise<string[]>;
  /** 发现冲突（云端比本地新）时回调 */
  onConflict(path: string, localMtime: number, remoteMtime: number): void;
  /** 空闲回填一篇旧笔记的稳定 UUID（每次最多 1 篇，受后台余票保护） */
  backfillId?: () => Promise<boolean>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BackgroundWork {
  private lastActivity = Date.now();
  private nextAllowed = 0;
  private lastProbe = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private again = false;
  private stopped = false;

  constructor(
    private cache: CachedStorage,
    private deps: BackgroundDeps,
  ) {}

  start(): void {
    if (this.timer || typeof window === 'undefined') return;
    const touch = () => {
      this.lastActivity = Date.now();
    };
    for (const type of ['pointerdown', 'keydown', 'wheel'] as const) {
      window.addEventListener(type, touch, { passive: true });
    }
    this.cache.setWake(() => this.wake());
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    // 启动后马上把上次没发完的用户操作（出站队列 / dirty）补上
    void this.tick(true);
  }

  /** 用户刚做了操作（入站队列有变化）：优先处理，不等空闲 */
  private wake(): void {
    if (this.stopped) return;
    if (this.busy) {
      this.again = true;
      return;
    }
    void this.tick(true);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 用户刚操作过（例如刚存完一篇），把空闲计时清零 */
  touch(): void {
    this.lastActivity = Date.now();
  }

  /**
   * 一轮同步。urgent = 用户刚操作过：先补发用户的结构变更与正文，再考虑后台预拉取。
   *
   * 优先级：用户出站队列（FIFO）→ 用户 dirty 正文 → 空闲时才做后台预拉取。
   * 出站队列没清空之前不推 dirty 正文：改名前得先让云端把文件搬到新路径，否则正文会写到旧路径。
   */
  private async tick(urgent = false): Promise<void> {
    if (this.busy || this.stopped || inBackoff()) return;

    if (this.cache.isOffline()) {
      // urgent = 用户刚操作 / 网络刚恢复：立刻探一次，不等 60 秒冷却
      if (!urgent && Date.now() - this.lastProbe < PROBE_MS) return;
      this.lastProbe = Date.now();
      if (!(await this.cache.probe())) return;
      urgent = true;
    }

    const hasPending = this.cache.outboxCount() > 0 || this.cache.dirtyCount() > 0;
    if (!urgent && !hasPending) {
      if (Date.now() < this.nextAllowed || Date.now() - this.lastActivity < IDLE_MS) return;
    }
    this.busy = true;
    try {
      let worked = false;
      if (this.cache.outboxCount() > 0) {
        worked = (await this.cache.drainOutbox()) || worked;
      }
      if (this.cache.outboxCount() === 0) {
        worked = (await this.flushDirty()) || worked;
      }
      let pulled = false;
      if (
        this.cache.outboxCount() === 0 &&
        this.cache.dirtyCount() === 0 &&
        !urgent &&
        Date.now() - this.lastActivity >= IDLE_MS &&
        !inBackoff()
      ) {
        // 旧笔记补 id 优先于预拉正文：只花余票，每轮最多 1 篇
        if (this.deps.backfillId && (await this.deps.backfillId())) worked = true;
        pulled = await this.prefetchRound();
      }
      this.nextAllowed = Date.now() + (worked || pulled ? IDLE_MS : IDLE_EMPTY_MS);
    } catch {
      this.nextAllowed = Date.now() + IDLE_EMPTY_MS;
    } finally {
      this.busy = false;
      if (this.again) {
        this.again = false;
        if (!inBackoff()) void this.tick(true);
      }
    }
  }

  /* ------------------------------ 预拉取 ------------------------------ */

  private async prefetchRound(): Promise<boolean> {
    // 后台预拉取只用交互保底之外的余票，不跟用户点开的笔记抢额度
    if (!canUseBackgroundToken()) return false;
    const all = await this.deps.listNotes();
    const todo = all.filter((path) => !this.cache.hasCopy(path)).slice(0, BATCH);
    if (!todo.length) return false;

    for (const path of todo) {
      try {
        // 不走 preferCache：这里要的就是把云端正文拉下来落进副本
        await this.cache.read(path);
      } catch {
        // 撞限流就停手。退避档位由出网层记，下一轮 busyNow 会读到，这里不自己算
        if (inBackoff()) return true;
      }
      await sleep(GAP_MS);
    }
    return true;
  }

  /* ------------------------------ dirty 回推 ------------------------------ */

  private async flushDirty(): Promise<boolean> {
    const pending = Object.entries(this.cache.noteRows()).filter(([, row]) => row.dirty);
    if (!pending.length) return false;

    let worked = false;
    for (const [path] of pending) {
      if (inBackoff()) return worked;
      try {
        const result = await this.cache.pushWrite(path);
        if (result.status === 'conflict') {
          const row = this.cache.noteRows()[path];
          this.deps.onConflict(path, row?.baseMtime ?? 0, result.remoteMtime ?? 0);
          worked = true;
          continue;
        }
        if (result.status === 'pushed') worked = true;
      } catch (error) {
        if (inBackoff()) return worked;
        if (error instanceof StorageError && error.code === 'unreachable') return worked;
        // 其它错误继续下一轮，不堵住别的 dirty 篇
      }
    }
    return worked;
  }

  /** 手动触发一次（设置页的「立即同步」用）。顺手把校验时间作废，下一轮重新对账整棵树 */
  async runNow(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.cache.invalidateChecks();
      await this.cache.drainOutbox();
      if (this.cache.outboxCount() === 0) await this.flushDirty();
      await this.prefetchRound();
    } finally {
      this.busy = false;
    }
  }
}
