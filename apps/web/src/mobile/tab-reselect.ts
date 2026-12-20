/**
 * 再点当前底部 Tab：回到顶部 + 刷新。
 *
 * Tab 栏在 MobileShell，滚动容器在各页面里 —— 用一个极小的模块级事件把两者接起来，
 * 不经过 Pinia / 路由（路由不变时 vue-router 不会触发任何回调）。
 */
import { onBeforeUnmount, onMounted } from 'vue';

const listeners = new Set<() => void>();

/** 由 MobileShell 在「点了当前 Tab」时调用 */
export function requestTabReselect(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      console.error(err);
    }
  }
}

/** 页面注册自己的回顶/刷新动作；组件卸载自动摘掉 */
export function useTabReselect(handler: () => void): void {
  onMounted(() => listeners.add(handler));
  onBeforeUnmount(() => listeners.delete(handler));
}

/** 内容滚回顶部：尊重系统「减少动态效果」 */
export function scrollBodyToTop(el: HTMLElement | null | undefined): void {
  if (!el) return;
  const reduce =
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  try {
    el.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
  } catch {
    el.scrollTop = 0;
  }
}
