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

/** 挂到 window 上，给 Index.ets 的 onBackPress 调用 */
export function installBackBridge(router: Router): void {
  (window as unknown as { __donoteBack?: () => void }).__donoteBack = () => {
    const fn = handler;
    if (fn) {
      void fn();
      return;
    }
    goBack(router);
  };
}
