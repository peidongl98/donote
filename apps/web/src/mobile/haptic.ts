/**
 * 移动端轻触反馈。
 *
 * 统一入口有两个作用：一是受「我的 → 触感反馈」开关控制（关掉后一律不震），
 * 二是优先走鸿蒙原生振动（DoNoteNative.vibrate，ArkWeb 的 navigator.vibrate 不保证有马达），
 * 浏览器 / 安卓壳没有原生方法时退回 navigator.vibrate。
 */
import { useMobilePrefsStore } from '@/stores/mobile-prefs';

interface HapticBridge {
  vibrate?: (ms: number) => void;
}

export function haptic(ms = 8): void {
  try {
    if (!useMobilePrefsStore().haptic) return;
  } catch {
    // pinia 还没装好（理论上不会发生在用户交互时）就当开关默认开
  }
  const bridge = (window as unknown as { DoNoteNative?: HapticBridge }).DoNoteNative;
  if (typeof bridge?.vibrate === 'function') {
    try {
      bridge.vibrate(ms);
      return;
    } catch {
      /* 原生桥抛错就退回浏览器实现 */
    }
  }
  try {
    if ('vibrate' in navigator) navigator.vibrate?.(ms);
  } catch {
    /* 不支持振动的环境静默跳过 */
  }
}
