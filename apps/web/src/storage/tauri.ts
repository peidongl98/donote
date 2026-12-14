import { invoke } from '@tauri-apps/api/core';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { isMobileShell, isTauriRuntime, markTouchDevice, setDavFetch } from './transport';
import { setSecretStore } from './secret-store';

interface SecretPayload {
  value: string | null;
}

/**
 * 移动端排版开关。
 *
 * 鸿蒙壳由原生侧上报 deviceInfo.deviceType（见 storage/harmony.ts），Tauri 这边没有那条
 * 通道，只能自己判一次：UA 认移动端，再按短边宽度分手机 / 平板。
 * 写属性这件事收在 markTouchDevice 里，浏览器直连走的是同一份实现。
 */
function markMobileShell(): void {
  if (!isMobileShell()) return;
  markTouchDevice();
}

/**
 * 系统栏高度写进 --safe-top / --safe-bottom（单位 CSS px）。
 *
 * Android 15 起窗口强制全屏铺满，而 WebView 里 env(safe-area-inset-*) 恒为 0，
 * 底部 Tab 栏会被系统手势条压住。壳在 onWebViewCreate 里挂了个 JS 接口把
 * systemBars 的高度报过来，这里读一次落成变量 —— 与鸿蒙那一侧同一组变量，
 * 只是来源不同（storage/harmony.ts）。
 *
 * 读不到就什么都不写，让 tokens.css 里的 env() 默认值兜着。
 */
function applyShellInsets(): void {
  let raw = '';
  try {
    raw = window.DoNoteAndroid?.insets?.() ?? '';
  } catch {
    raw = '';
  }
  if (!raw) return;

  const [top, bottom] = raw.split(',');
  const el = document.documentElement;
  // 没量完时壳报的是 0，写进去等于没写，跳过免得盖掉 CSS 里的 env()
  if (Number(top) > 0) el.style.setProperty('--safe-top', `${Number(top)}px`);
  if (Number(bottom) > 0) el.style.setProperty('--safe-bottom', `${Number(bottom)}px`);
}

/**
 * 把传输层与凭据存储换成端上的原生实现。必须在挂载前调用一次。
 * 不在 Tauri 里跑时直接返回 false，什么都不改。
 */
export function installTauriBridge(): boolean {
  if (!isTauriRuntime()) return false;

  markMobileShell();

  // 首次量完就被系统栏监听改写，横竖屏切换时按新值重读一次
  applyShellInsets();
  window.addEventListener('resize', applyShellInsets);

  // 请求走 Rust reqwest，不经浏览器网络栈 → 不受 WebDAV 服务的跨域限制
  // （远端域名由 src-tauri/capabilities/default.json 放行）
  setDavFetch((url, init) => tauriFetch(url, init) as unknown as Promise<Response>);

  // 凭据进 Windows 凭据管理器，不落磁盘明文。
  // Android 没有系统钥匙串（Rust 侧同名命令只是空实现），那边继续用 WebView 自己的
  // localStorage —— 它在应用私有目录里，别的应用读不到，重启也不会丢。
  if (!isMobileShell()) {
    setSecretStore({
      async read(key: string) {
        const res = await invoke<SecretPayload>('secret_read', { key });
        return res?.value ?? null;
      },
      async write(key: string, value: string) {
        await invoke('secret_write', { key, value });
      },
      async clear(key: string) {
        await invoke('secret_clear', { key });
      },
    });
  }

  return true;
}
