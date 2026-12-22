/**
 * 全局请求闸门 —— 所有出站 DAV 请求都从这里取票。
 *
 * 为什么需要：DoNote 有五处各自独立的请求源（建树 `walkTree` / 回收站 `listTrash` /
 * 后台校验队列 / 空闲预拉取 / dirty 回推），每个自己限速、互不知情，瞬时并发最高可叠加到 10。
 * 而坚果云免费版额度是 **600 次 / 30 分钟 ≈ 每 3 秒 1 个请求**，并发叠加必然撞 503；
 * 同类应用（Joplin / Obsidian Remotely Save / rclone）在坚果云上的结论一致：**并发压到 1**。
 *
 * 限速用**令牌桶**，而不是「每个请求之间固定隔 3.2 秒」：
 *   · **突发额度 BURST = 30**：首次连上要一口气建树，一个目录一次 PROPFIND ——
 *     26 个目录就是 26 次请求。固定间隔会把它拖成 **26 × 3.2 ≈ 85 秒**，用户看到的就是「打不开」；
 *     有了桶，这 26 次走库存、几秒内跑完。
 *   · **补票速率 1 / 3.2 秒**：长期速率仍是 600 次 / 30 分钟。桶空之后每个请求就自然落回
 *     「一个 3.2 秒」，需要慢的场景（后台校验、预拉取）照样慢。
 *   · 容量 30 是**按同一个额度窗口倒推**的：30（突发）+ 562（30 分钟内按 3.2 秒补出来的）≈ 592 < 600。
 *     再放大就会透支额度，所以这条上限不能随手改。
 * gapMs 由调用方给（见 storage/transport.ts）：dev 下传 0 → 只保证串行、不取票（回归套件不被人为拖慢）。
 */

/** 补票间隔：坚果云 600 次 / 30 分钟 = 0.333 次/秒 → 取 3.2 秒留 6% 余量 */
export const REMOTE_MIN_GAP_MS = 3_200;
/** 突发额度：必须与补票速率一起塞得进同一个 30 分钟窗口（30 + 562 ≈ 592 < 600） */
export const BURST_TOKENS = 30;
/** 额度窗口与上限（坚果云免费版；可观测用） */
export const BUDGET_WINDOW_MS = 30 * 60_000;
export const BUDGET_LIMIT = 600;

/** 留给用户交互请求的保底票数：后台目录校验/预拉取不得动这部分 */
export const RESERVE_TOKENS = 8;

/** 桶里的票数；空闲时补满 */
let tokens = BURST_TOKENS;
let lastRefill = 0;
/** 窗口内的放行时刻（只留最近 30 分钟） */
const recent: number[] = [];
/** 双优先级 FIFO 队列：交互请求永远先于后台校验/预拉取；同一级内保持先来后到 */
type Priority = 'user' | 'background';
interface Job {
  gapMs: number;
  task: () => Promise<unknown>;
  priority: Priority;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}
const queues: Record<Priority, Job[]> = { user: [], background: [] };
let pumping = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function prune(): void {
  const edge = Date.now() - BUDGET_WINDOW_MS;
  while (recent.length && recent[0] < edge) recent.shift();
}

function takeToken(gapMs: number): number {
  const now = Date.now();
  if (now > lastRefill) {
    tokens = Math.min(BURST_TOKENS, tokens + (now - lastRefill) / gapMs);
    lastRefill = now;
  }
  if (tokens >= 1) {
    tokens -= 1;
    return 0;
  }
  const wait = (1 - tokens) * gapMs;
  tokens = 0;
  lastRefill = now + wait;
  return wait;
}

function nextJob(): Job | null {
  // 交互优先：用户请求永远插到后台之前；后台任务在余票 <= 保底时继续等
  if (queues.user.length) return queues.user.shift() as Job;
  if (queues.background.length && canUseBackgroundToken()) return queues.background.shift() as Job;
  return null;
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const job = nextJob();
      if (!job) break;
      if (job.gapMs > 0) {
        const wait = takeToken(job.gapMs);
        if (wait > 0) await sleep(wait);
      }
      recent.push(Date.now());
      prune();
      try {
        const out = await job.task();
        job.resolve(out);
      } catch (error) {
        job.reject(error);
      }
    }
  } finally {
    pumping = false;
    // 等待期间可能又来了新任务（或票补够了）
    if (nextJob()) void pump();
  }
}

/**
 * 取票执行一次请求。gapMs 为 0 时只保证并发 1、不取票。
 * priority='background' 的任务只能使用保底票之外的余额，且永远让位于交互请求。
 */
export function throughGate<T>(gapMs: number, task: () => Promise<T>, priority: Priority = 'user'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queues[priority].push({ gapMs, task, priority, resolve: (v) => resolve(v as T), reject });
    void pump();
  });
}

/**
 * 后台任务（目录校验 / 预拉取 / 补推）能否再花一张票：只允许用掉保底之外的余量。
 */
export function canUseBackgroundToken(): boolean {
  const now = Date.now();
  if (now < lastRefill) return false;
  const available = Math.min(BURST_TOKENS, tokens + (now - lastRefill) / REMOTE_MIN_GAP_MS);
  return available > RESERVE_TOKENS;
}

/** 最近 30 分钟用掉的请求数（设置页展示用） */
export function requestBudget(): { used: number; limit: number; windowMs: number } {
  prune();
  return { used: recent.length, limit: BUDGET_LIMIT, windowMs: BUDGET_WINDOW_MS };
}
