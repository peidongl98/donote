/**
 * 移动端下拉刷新（MList / MFolders 共用）。
 *
 * 只在列表滚动到顶部（scrollTop === 0）时、从纵向向下拖动才启动；
 * 松手超过 64px 触发 `onRefresh`，显示「下拉刷新 / 松手刷新 / 刷新中… / 已更新」并自动回弹。
 * 横向滑动（行左滑）与边缘侧滑返回不会触发；触屏走 touch 事件（可 preventDefault 阻止页面回弹），
 * 鼠标拖动供桌面调试 / 自动化测试使用。
 */
import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { haptic } from './haptic';

export type PullPhase = 'idle' | 'pull' | 'ready' | 'refreshing' | 'done';

const THRESHOLD = 64;
const MAX_PULL = 96;

export function usePullRefresh(elRef: Ref<HTMLElement | null>, onRefresh: () => Promise<unknown>) {
  const phase = ref<PullPhase>('idle');
  const distance = ref(0);
  let tracking = false;
  let pulling = false;
  let startX = 0;
  let startY = 0;
  let mouseStart = false;

  function begin(x: number, y: number): void {
    const el = elRef.value;
    if (!el || el.scrollTop > 0) return;
    if (phase.value === 'refreshing' || phase.value === 'done') return;
    startX = x;
    startY = y;
    tracking = true;
    pulling = false;
  }

  function move(x: number, y: number, event?: Event): void {
    if (!tracking) return;
    if (phase.value === 'refreshing' || phase.value === 'done') return;
    const el = elRef.value;
    if (!el) return;
    const dx = x - startX;
    const dy = y - startY;
    if (!pulling) {
      if (dy <= 6 || Math.abs(dx) > Math.abs(dy) || el.scrollTop > 0) {
        if (dy < -4 || Math.abs(dx) > 10) tracking = false;
        return;
      }
      pulling = true;
      phase.value = 'pull';
    }
    if (event?.cancelable) event.preventDefault();
    const d = Math.min(MAX_PULL, Math.max(0, (dy - 6) * 0.55));
    distance.value = d;
    const next: PullPhase = d >= THRESHOLD ? 'ready' : 'pull';
    if (next !== phase.value) {
      phase.value = next;
      haptic(next === 'ready' ? 8 : 4);
    }
  }

  function finish(): void {
    if (!tracking) return;
    tracking = false;
    pulling = false;
    if (phase.value === 'ready') {
      void refresh();
      return;
    }
    phase.value = 'idle';
    distance.value = 0;
  }

  async function refresh(): Promise<void> {
    if (phase.value === 'refreshing') return;
    phase.value = 'refreshing';
    distance.value = 56;
    haptic(10);
    try {
      await onRefresh();
      phase.value = 'done';
      haptic(8);
      await new Promise((resolve) => setTimeout(resolve, 360));
    } catch {
      /* 刷新失败由调用方 toast */
    } finally {
      phase.value = 'idle';
      distance.value = 0;
    }
  }

  function onTouchStart(e: TouchEvent): void {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    begin(t.clientX, t.clientY);
  }

  function onTouchMove(e: TouchEvent): void {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    move(t.clientX, t.clientY, e);
  }

  function onTouchEnd(): void {
    finish();
  }

  function onMouseDown(e: PointerEvent): void {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    mouseStart = true;
    begin(e.clientX, e.clientY);
  }

  function onMouseMove(e: PointerEvent): void {
    if (!mouseStart) return;
    // 鼠标没有页面回弹，不需要（也不该）在 passive 的 window 监听里 preventDefault
    move(e.clientX, e.clientY);
  }

  function onMouseUp(): void {
    if (!mouseStart) return;
    mouseStart = false;
    finish();
  }

  let attached: HTMLElement | null = null;
  function detach(): void {
    if (!attached) return;
    attached.removeEventListener('touchstart', onTouchStart);
    attached.removeEventListener('touchmove', onTouchMove);
    attached.removeEventListener('touchend', onTouchEnd);
    attached.removeEventListener('touchcancel', onTouchEnd);
    attached.removeEventListener('pointerdown', onMouseDown);
    attached = null;
    window.removeEventListener('pointermove', onMouseMove);
    window.removeEventListener('pointerup', onMouseUp);
    window.removeEventListener('pointercancel', onMouseUp);
  }

  function attach(el: HTMLElement | null): void {
    if (el === attached) return;
    detach();
    if (!el) return;
    attached = el;
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('pointerdown', onMouseDown);
    window.addEventListener('pointermove', onMouseMove, { passive: true });
    window.addEventListener('pointerup', onMouseUp, { passive: true });
    window.addEventListener('pointercancel', onMouseUp, { passive: true });
  }

  watch(elRef, (el) => attach(el), { flush: 'post' });
  onBeforeUnmount(detach);

  const text = computed(() => {
    if (phase.value === 'ready') return '松手刷新';
    if (phase.value === 'refreshing') return '刷新中…';
    if (phase.value === 'done') return '已更新';
    return '下拉刷新';
  });
  const visible = computed(() => phase.value !== 'idle');

  return { phase, distance, text, visible, THRESHOLD };
}
