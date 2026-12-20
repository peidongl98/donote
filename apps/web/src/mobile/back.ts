/**
 * 返回的唯一入口（移动端）。
 *
 * 三路返回都汇到这里，保证「侧滑 / 系统返回键 / 顶栏返回箭头」退到的是同一页：
 *   - 鸿蒙壳：Index.ets 的 onBackPress → window.__donoteBack；
 *   - 安卓壳：MainActivity 的 OnBackPressedCallback → __donoteCanBack / __donoteBack；
 *   - 网页手势：MobileShell 的边缘侧滑（swipeBackArmed 决定现在能不能滑）。
 *
 * 页面可以登记自己的处理函数（编辑页要先把没保存的内容写回去再退；嵌套文件夹
 * 要退回上一级；抽屉开着要先关抽屉），没登记就走默认的历史回退。
 */
import { ref } from 'vue';
import type { RouteMeta, Router } from 'vue-router';

type Handler = () => void | Promise<void>;

let handler: Handler | null = null;

/**
 * 现在能不能侧滑返回（MobileShell 的边缘手势读它）。
 * 全屏页（阅读 / 编辑 / 回收站）总是能；根级 Tab 页只有在登记了处理器时能
 * （例如进到了子文件夹、开着抽屉或处于多选态）。
 */
export const swipeBackArmed = ref(false);

/** 当前路由的形态，由 router.afterEach 写进来 */
let routeIsLogin = false;
let routeIsFull = false;

function nativeBridge(): { setRootPage?: (root: boolean) => void } | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as unknown as { DoNoteNative?: { setRootPage?: (root: boolean) => void } }).DoNoteNative ??
    null
  );
}

/** 把「网页现在能不能退」同步给壳（鸿蒙 onBackPress 靠它决定是退页面还是走退出确认） */
function syncNativeState(): void {
  const isRoot = routeIsLogin || (!routeIsFull && !handler);
  swipeBackArmed.value = !routeIsLogin && (routeIsFull || Boolean(handler));
  try {
    nativeBridge()?.setRootPage?.(isRoot);
  } catch {
    // 壳不在 / 老壳：没有原生侧滑，网页手势仍可用
  }
}

/** router.afterEach 调用：记下当前路由形态 */
export function syncRouteBackState(meta: RouteMeta, name?: string): void {
  routeIsLogin = name === 'login';
  routeIsFull = meta.mFull === true;
  syncNativeState();
}

/** 页面挂载时登记，卸载时传 null 撤销 */
export function setBackHandler(fn: Handler | null): void {
  handler = fn;
  syncNativeState();
}

/**
 * 只撤销自己登记的那个。
 *
 * 页面切换时「新的挂载」和「旧的卸载」谁先谁后不保证 —— 无条件置 null 会把新页面
 * 刚登记的处理器擦掉。比对身份之后再清，擦不到就是已经被别人接手了。
 */
export function clearBackHandler(fn: Handler): void {
  if (handler === fn) {
    handler = null;
    syncNativeState();
  }
}

/**
 * 退回上一页。
 *
 * 用 Vue Router 写在 history.state 里的 back 判断有没有上一页 ——
 * `window.history.length` 在 ArkWeb 里从首次加载起就是 1 以上，判断不了
 * （之前就这样，冷启动直接落在详情页时点返回会退到空白）。
 * 确实没有上一页，就回笔记列表，不退出应用。
 */
export function goBack(router: Router): void {
  const state = window.history.state as { back?: unknown } | null;
  if (state && state.back) router.back();
  else void router.replace('/m');
}

/** 历史里还有没有上一页（与 goBack 同一判据） */
function hasPrev(): boolean {
  return Boolean((window.history.state as { back?: unknown } | null)?.back);
}

/** 当前页面有没有登记返回处理器（MobileShell 用它决定滑出后的归位等待时长） */
export function hasBackHandler(): boolean {
  return handler !== null;
}

/** 真正执行一次返回：有页面处理器先交给它，没有就按历史回退 */
export function runBack(router: Router): void {
  const fn = handler;
  if (fn) {
    void fn();
    return;
  }
  goBack(router);
}

/**
 * 挂到 window 上，给壳的返回键调用。两件事：
 *
 *   __donoteBack     真的往回退（鸿蒙壳的 onBackPress、安卓壳的返回回调都调它）；
 *   __donoteCanBack  只回答「退得了吗」，不改任何状态。
 *
 * 后者是给安卓壳的：Tauri 那边把返回键交还给应用（见 TauriActivity 的
 * handleBackNavigation = false），壳要先问一句才知道该退页面还是退出应用 ——
 * 安卓上在根页面按返回就是关掉应用，不能像鸿蒙那样一律退回列表。
 */
export function installBackBridge(router: Router): void {
  const w = window as unknown as {
    __donoteBack?: () => void;
    __donoteCanBack?: () => boolean;
  };

  w.__donoteBack = () => runBack(router);

  /*
   * 编辑页这类「先落盘再退」的页面靠 handler 存在与否判定，其余情况看历史。
   * 全屏页（阅读 / 编辑 / 回收站）一律算「能退」：哪怕历史 state 异常，goBack 也会
   * replace('/m') 回列表 —— 绝不让壳因为一次状态异常就把应用退出。
   * 登录页不算（routeIsLogin），根 Tab 页仍看历史（根页面按返回就是退出应用）。
   */
  w.__donoteCanBack = () => Boolean(handler) || (!routeIsLogin && routeIsFull) || hasPrev();
}
