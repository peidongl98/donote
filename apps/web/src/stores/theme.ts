import { defineStore } from 'pinia';
import { ref } from 'vue';

const THEME_KEY = 'donote.theme';
const FOLLOW_KEY = 'donote.theme-follow';
type Theme = 'dark' | 'light';

/**
 * 是否跟随系统明暗。
 *
 * 默认跟随 —— 但只对「从没手动选过主题」的人是默认跟随：
 * 老版本里手动选过主题的人 `donote.theme` 已经有值，那是一次明确的手动选择，
 * 不能因为升级就把别人的选择改成跟随系统。
 */
function readFollow(): boolean {
  const raw = localStorage.getItem(FOLLOW_KEY);
  if (raw === '1') return true;
  if (raw === '0') return false;
  return !localStorage.getItem(THEME_KEY);
}

const media = (): MediaQueryList | null =>
  typeof window === 'undefined' ? null : window.matchMedia('(prefers-color-scheme: dark)');

const systemTheme = (): Theme => (media()?.matches ? 'dark' : 'light');

export const useThemeStore = defineStore('theme', () => {
  const theme = ref<Theme>('dark');
  const follow = ref<boolean>(readFollow());

  /**
   * 系统栏图标跟着应用主题翻。
   *
   * 窗口是全屏铺满的（安卓壳里 enableEdgeToEdge），状态栏图标的深浅默认跟**系统**
   * 的深浅走，跟应用里手动选的主题不是一回事 —— 系统浅色 + 应用选了深色时，
   * 深色图标就压在深色背景上。安卓壳是 MainActivity.setDarkTheme，鸿蒙壳是 DavBridge.setDarkTheme。
   */
  function syncSystemBars(next: Theme): void {
    try {
      window.DoNoteAndroid?.setDarkTheme?.(next === 'dark');
    } catch {
      // 老壳没有这个方法，视觉上少一处跟随，不影响使用
    }
    try {
      // 鸿蒙壳：同一件事，接口同名（DavBridge.setDarkTheme）
      window.DoNoteNative?.setDarkTheme?.(next === 'dark');
    } catch {
      // 同上，老壳忽略
    }
  }

  function apply(next: Theme): void {
    theme.value = next;
    document.documentElement.setAttribute('data-theme', next);
    syncSystemBars(next);
  }

  /** 与 index.html 内联脚本保持同一判断口径，避免二次跳变 */
  function init(): void {
    follow.value = readFollow();
    const stored = localStorage.getItem(THEME_KEY);
    if (follow.value || (stored !== 'dark' && stored !== 'light')) {
      apply(systemTheme());
    } else {
      apply(stored);
    }

    // 跟随开着才吃系统切换；关掉之后主题只由用户点
    media()?.addEventListener('change', (e) => {
      if (!follow.value) return;
      apply(e.matches ? 'dark' : 'light');
    });
  }

  /**
   * 手动选主题 = 用户接管，跟随自动关掉。
   * 反过来的路口只有设置页那个开关：打开时立刻按系统当前值对一次。
   */
  function set(next: Theme): void {
    follow.value = false;
    localStorage.setItem(FOLLOW_KEY, '0');
    localStorage.setItem(THEME_KEY, next);
    apply(next);
  }

  function setFollow(on: boolean): void {
    follow.value = on;
    localStorage.setItem(FOLLOW_KEY, on ? '1' : '0');
    if (on) {
      // 打开跟随立即对齐系统，不等下一次系统切换
      localStorage.removeItem(THEME_KEY);
      apply(systemTheme());
    } else {
      // 关掉之后停在当前看到的颜色上，不跳回上次手动选的那个
      localStorage.setItem(THEME_KEY, theme.value);
    }
  }

  function toggle(): void {
    set(theme.value === 'dark' ? 'light' : 'dark');
  }

  return { theme, follow, init, set, setFollow, toggle };
});
