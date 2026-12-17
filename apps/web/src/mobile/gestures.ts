/**
 * 移动端手势的两块公共状态（长按 / 左滑）。
 *
 * 参考的通行约定（Material 3、Apple HIG、微信等）：
 *   点按 = 打开；长按 = 弹出这一条的操作菜单；左滑 = 露出尾部操作（再划到底直接执行删除）。
 */
import { ref } from 'vue';

/** 同一时刻只允许一行处于「左滑露出操作」的状态，手指碰到另一行就收回去 */
export const activeSwipeId = ref<string | null>(null);

if (typeof document !== 'undefined') {
  // 列表滚动时把露出来的操作收回去（iOS/Android 都是这个行为）
  document.addEventListener(
    'scroll',
    () => {
      if (activeSwipeId.value) activeSwipeId.value = null;
    },
    true,
  );
}

export interface LongPress {
  down(e: PointerEvent): void;
  /** 长按刚触发过时返回 true —— 调用方在 click 里用它吞掉系统补发的那次点击 */
  swallow(): boolean;
}

/**
 * 长按识别。每个行组件各建一个实例（模板里不能在 v-for 中直接 new）。
 *
 * 监听挂在 window 的 pointermove / pointerup 上：横向拖动时指针会被 MSwipeRow
 * 捕获，后续事件不再经过被按下的元素，只挂元素自己会漏掉「手指移动后取消长按」。
 */
export function createLongPress(onLong: () => void, delay = 450): LongPress {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let x = 0;
  let y = 0;
  let fired = false;

  const move = (e: PointerEvent): void => {
    if (timer && (Math.abs(e.clientX - x) > 10 || Math.abs(e.clientY - y) > 10)) stop();
  };

  function stop(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', stop);
    window.removeEventListener('pointercancel', stop);
  }

  return {
    down(e: PointerEvent): void {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      stop();
      fired = false;
      x = e.clientX;
      y = e.clientY;
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
      timer = setTimeout(() => {
        stop();
        fired = true;
        if ('vibrate' in navigator) navigator.vibrate?.(8);
        onLong();
      }, delay);
    },
    swallow(): boolean {
      if (!fired) return false;
      fired = false;
      return true;
    },
  };
}
