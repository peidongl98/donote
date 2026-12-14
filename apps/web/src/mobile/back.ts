/**
 * 返回的唯一入口（移动端）。
 *
 * 鸿蒙的系统侧滑不在网页里发生：Index.ets 的 onBackPress 只把「要返回了」
 * 转进来，退到哪一页由这里决定 —— 不依赖 WebView 自己那套历史栈。
 *
 * 页面可以登记自己的处理函数（编辑页要先把没保存的内容写回去再退），
 * 没登记就走默认的历史回退。
 */
import type { Router } from 'vue-router';

type Handler = () => void | Promise<void>;

let handler: Handler | null = null;

/** 页面挂载时登记，卸载时传 null 撤销 */
export function setBackHandler(fn: Handler | null): void {
  handler = fn;
}

/**
 * 只撤销自己登记的那个。
 *
 * 页面切换时「新的挂载」和「旧的卸载」谁先谁后不保证 —— 无条件置 null 会把新页面
 * 刚登记的处理器擦掉。比对身份之后再清，擦不到就是已经被别人接手了。
 */
export function clearBackHandler(fn: Handler): void {
  if (handler === fn) handler = null;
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

/**
 * 挂到 window 上，给壳的返回键调用。两件事：
 *
 *   __donoteBack     真的往回退（鸿蒙壳的 onBackPress 直接调这个）；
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

  w.__donoteBack = () => {
    const fn = handler;
    if (fn) {
      void fn();
      return;
    }
    goBack(router);
  };

  // 编辑页这类「先落盘再退」的页面靠 handler 存在与否判定，其余情况看历史
  w.__donoteCanBack = () => Boolean(handler) || hasPrev();
}
