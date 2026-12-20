/**
 * 安卓原生软键盘高度桥。
 *
 * 安卓 Tauri WebView 弹键盘时布局视口与 visualViewport 都不缩（窗口也不 resize），
 * 网页按 `innerHeight - vv.height - vv.offsetTop` 算出的键盘高度恒为 0，底部输入弹层
 * 和编辑页工具条就被键盘整个盖住。壳（MainActivity）在 WindowInsets 里量出 IME 高度
 * （CSS px），两条路给网页：
 *   - 主动推：`window.__donoteIme(px)`（insets 变化时）；
 *   - 被动拉：`window.DoNoteAndroid.imeHeight()`（挂载 / 打开弹层时补一次，防推送早于脚本就绪）。
 *
 * 鸿蒙 ArkWeb 与浏览器里 `visualViewport` 会正常缩，这里原生值恒为 0，不干扰原来的 vv 公式。
 */
import { ref } from 'vue';

/** 安卓壳报上来的键盘高度（CSS px）；非安卓壳恒为 0 */
export const nativeIme = ref(0);

/** 拉一次壳里记录的当前键盘高度；没有桥 / 读不到 / 异常都返回 0 */
export function readNativeIme(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const px = Number(window.DoNoteAndroid?.imeHeight?.() ?? 0);
    return Number.isFinite(px) && px > 0 ? Math.round(px) : 0;
  } catch {
    return 0;
  }
}

/**
 * 把壳里的当前值写进 nativeIme（补拉）。
 * 壳没暴露 `imeHeight` 时不动 ref —— 免得把已经推过来的值擦回 0。
 */
export function syncNativeIme(): number {
  if (typeof window !== 'undefined' && typeof window.DoNoteAndroid?.imeHeight === 'function') {
    nativeIme.value = readNativeIme();
  }
  return nativeIme.value;
}

if (typeof window !== 'undefined') {
  window.__donoteIme = (px) => {
    nativeIme.value = Math.max(0, Math.round(Number(px) || 0));
  };
}
