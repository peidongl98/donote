/**
 * WebDAV 请求的传输层。
 *
 * 各端的网络能力不同，统一在这里收口，上层代码不关心请求最终怎么发出去：
 *
 *  - 浏览器 / dev：window.fetch。dev 环境只有坚果云配了 Vite 代理
 *    （/nutdav → dav.jianguoyun.com），因为多数 WebDAV 服务不返回 CORS 响应头，
 *    浏览器直连必被拦；换别的服务器时 dev 下直连失败属预期。
 *  - Tauri（Windows / iOS）：tauri-plugin-http 的 fetch，走 Rust reqwest，
 *    不经浏览器，天然不受 CORS 约束（见 storage/tauri.ts）。
 *  - 鸿蒙：换成壳里 javaScriptProxy 注入的原生桥（@ohos.net.http）。
 */
import { StorageError } from '@/services/storage/types';
import { backoffUntil, clearBackoff, hitRateLimit, inBackoff } from './backoff';
import { REMOTE_MIN_GAP_MS, throughGate } from './gate';

export type DavFetch = (url: string, init: RequestInit) => Promise<Response>;

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Tauri 的移动端（目前只有 Android）。
 *
 * 判据是 UA 而不是 Tauri 的 os 插件：这里只关心「文件对话框给的是不是 content:// 这种
 * 系统 URI」，Android / iOS 的 WebView 都是同一个特征。桌面端 UA 里不含这些词。
 *
 * 用途只有一处 —— 文件相关的入口要绕开系统对话框（见 pick-image / import-pick / export-save）：
 * 移动端 `dialog.open` 返回的是 content:// URI，拿给 Rust 的 `std::fs` 一定打不开。
 */
export function isMobileShell(): boolean {
  return isTauriRuntime() && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

/**
 * 标记「这台设备用手指输入」，只影响命中区大小与悬停效果（data-touch）。
 *
 * 界面形态不在这里决定 —— 那由构建期的 `__MOBILE__` 一次定死，写在 <html data-ui>。
 * 两者分开是有意的：触屏笔记本是桌面布局 + 手指输入，平板同理，不能一概当手机。
 *
 * 三个来源都会走到这里，谁先写谁算数：鸿蒙壳问原生（storage/harmony.ts）、
 * Android 壳自己按 UA 判（storage/tauri.ts）、浏览器直连时由 main.ts 兜底。
 */
export function markTouchDevice(): void {
  if (typeof document === 'undefined') return;
  const el = document.documentElement;
  if (el.hasAttribute('data-touch')) return;
  if (!/Android|iPhone|iPad|iPod|HarmonyOS/i.test(navigator.userAgent)) return;
  el.setAttribute('data-touch', '1');
}

/**
 * 限速只在**正式构建**里生效，dev 下一律不限速。
 *
 * 为什么不在 dev 里也限：dev 下从地址上分不出「真坚果云」和「回归用的假 DAV」——
 * 两者都走 Vite 的 `/nutdav` 同源代理，URL 一模一样。而 dev 里既不会有几百篇的真实笔记库，
 * 也不该把 9 套回归拖成几倍时长，所以直接按构建模式一刀切。
 * 用户装的那份是正式构建 → 所有请求都是真服务器，全部按间隔走。
 */
const MIN_GAP_MS = import.meta.env.DEV ? 0 : REMOTE_MIN_GAP_MS;

let impl: DavFetch = (url, init) => fetch(url, init);

export function setDavFetch(next: DavFetch): void {
  impl = next;
}

/** 响应头里的 Retry-After（秒）。读不到就返回 0，退避按本地档位算 */
function retryAfterOf(res: Response): number {
  try {
    const secs = Number(res.headers.get('retry-after'));
    return Number.isFinite(secs) && secs > 0 ? secs : 0;
  } catch {
    return 0;
  }
}

/**
 * 出网唯一出口 —— 全应用所有 WebDAV 请求都在这里收口，所以两件事都挂在这一层：
 *
 *   1. **全局闸门**（串行 + 最小间隔），见 storage/gate.ts；
 *   2. **限流退避的记账**（撞 503/429 进档、成功复位），见 storage/backoff.ts。
 *
 * 退避记在这里而不是各消费方：状态只有一份（同一个账号的额度），而这一层能直接看到
 * 每个响应的状态码与 `Retry-After`，各消费方只需要在发起前问一句 `inBackoff()`。
 *
 * 不在每个调用点各加一个 sleep：那样「建树 / 回收站 / 后台校验 / 预拉取 / dirty 回推」
 * 五个源还是会各自为政（见 docs/sync-concurrency-plan.md §4）。
 */
/** 同一 URL + 方法的只读请求合并：同一时刻只发一次，其它调用方拿 clone（省额度、少排队） */
const inflightReads = new Map<string, Promise<Response>>();

async function sendOnce(url: string, init: RequestInit): Promise<Response> {
  const rawHeaders = init.headers;
  let priority: 'user' | 'background' = 'user';
  if (rawHeaders && typeof rawHeaders === 'object' && !(rawHeaders instanceof Headers) && !Array.isArray(rawHeaders)) {
    if ((rawHeaders as Record<string, string>)['X-DoNote-Priority'] === 'background') priority = 'background';
  }
  if (inBackoff()) {
    const minutes = Math.max(1, Math.ceil((backoffUntil() - Date.now()) / 60_000));
    throw new StorageError(
      'rate_limited',
      `网盘限流了（同一时段的请求配额用尽），约 ${minutes} 分钟后自动恢复`,
      503,
    );
  }
  const res = await throughGate(MIN_GAP_MS, () => impl(url, init), priority);
  if (res.status === 503 || res.status === 429) hitRateLimit(retryAfterOf(res));
  else clearBackoff();
  return res;
}

export async function davFetch(url: string, init: RequestInit): Promise<Response> {
  const method = (init.method || 'GET').toUpperCase();
  const coalescable =
    (method === 'GET' || method === 'PROPFIND' || method === 'HEAD') &&
    (init.body === undefined || typeof init.body === 'string');
  if (!coalescable) return sendOnce(url, init);
  const key = `${method} ${url} ${typeof init.body === 'string' ? init.body : ''}`;
  let pending = inflightReads.get(key);
  if (!pending) {
    pending = sendOnce(url, init);
    inflightReads.set(key, pending);
    const clear = (): void => {
      if (inflightReads.get(key) === pending) inflightReads.delete(key);
    };
    pending.then(clear, clear);
  }
  const res = await pending;
  // 每个等待者拿独立 clone，自己消费正文；原始响应没人读也不影响
  return typeof res.clone === 'function' ? res.clone() : res;
}
