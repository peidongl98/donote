/**
 * 移动端偏好（惯用手、触感反馈）。
 *
 * 惯用手：
 *   - 手动「右手 / 左手」是明确选择，永远优先；
 *   -「自动」只认鸿蒙系统动作感知推上来的结果（Index.ets → window.__donoteHand）；
 *     没有系统识别（安卓 / 浏览器 / 旧壳 / 还没识别出来）时按右手处理。
 * 实际生效的手写到 <html class="is-lefty" data-hand="left|right">，
 * 新建按钮位置与列表行滑出方向都由这一个信号驱动。
 *
 * 触感反馈：默认开，关掉后所有轻震都跳过（见 mobile/haptic.ts）。
 */
import { computed, ref } from 'vue';
import { defineStore } from 'pinia';

export type HandPref = 'auto' | 'left' | 'right';
export type HandSide = 'left' | 'right' | 'unknown';

const HAND_KEY = 'donote.mobile.handedness';
const HAPTIC_KEY = 'donote.haptic';

function readHandPref(): HandPref {
  try {
    const raw = localStorage.getItem(HAND_KEY);
    if (raw === 'auto' || raw === 'left' || raw === 'right') return raw;
  } catch {
    /* 隐私模式读不到，按默认走 */
  }
  return 'auto';
}

function readHaptic(): boolean {
  try {
    return localStorage.getItem(HAPTIC_KEY) !== '0';
  } catch {
    return true;
  }
}

export const useMobilePrefsStore = defineStore('mobile-prefs', () => {
  const handedness = ref<HandPref>(readHandPref());
  /** 系统上报的当前手；非鸿蒙端或尚未识别时为 unknown */
  const detected = ref<HandSide>('unknown');
  const haptic = ref<boolean>(readHaptic());

  const effective = computed<HandSide>(() => {
    if (handedness.value === 'right') return 'right';
    if (handedness.value === 'left') return 'left';
    return detected.value;
  });

  const lefty = computed(() => effective.value === 'left');

  function apply(): void {
    if (typeof document === 'undefined') return;
    const el = document.documentElement;
    el.classList.toggle('is-lefty', lefty.value);
    el.setAttribute('data-hand', effective.value);
  }

  function setHandedness(next: HandPref): void {
    handedness.value = next;
    try {
      localStorage.setItem(HAND_KEY, next);
    } catch {
      /* 写不进去只影响下次启动的初始值，当次立即生效 */
    }
    apply();
  }

  /** 壳推送上来的系统识别结果（只在「自动」模式下生效） */
  function setDetected(side: HandSide): void {
    detected.value = side;
    apply();
  }

  function setHaptic(on: boolean): void {
    haptic.value = on;
    try {
      localStorage.setItem(HAPTIC_KEY, on ? '1' : '0');
    } catch {
      /* 同上 */
    }
  }

  function init(): void {
    handedness.value = readHandPref();
    haptic.value = readHaptic();
    apply();
    // 鸿蒙壳通过 runJavaScript 调这里；早于脚本加载的结果由 Index.ets 在 onPageEnd 重推
    (window as unknown as { __donoteHand?: (side: string) => void }).__donoteHand = (side: string) => {
      setDetected(side === 'left' || side === 'right' ? side : 'unknown');
    };
  }

  return { handedness, detected, effective, lefty, haptic, setHandedness, setDetected, setHaptic, init };
});
