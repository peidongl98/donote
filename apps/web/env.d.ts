/// <reference types="vite/client" />

/** 构建期注入的版本号，来源是 apps/web/package.json（见 vite.config.ts）。 */
declare const __APP_VERSION__: string;

/**
 * 是否为「移动端专用构建」（鸿蒙 / Android 壳）。
 * 是编译期常量，用来让 rollup 把桌面端视图整段删掉，不要在运行时改它。
 */
declare const __MOBILE__: boolean;

/**
 * Android 壳注入的 JS 接口（见 apps/desktop/src-tauri/gen/android/…/MainActivity.kt）。
 *
 * 只有安卓版才有这个对象，桌面端与浏览器里是 undefined —— 调用点一律用可选链，
 * 拿不到就保持 CSS 里的默认值。两个方法都标了可选：老壳可能只有其中一个。
 */
interface DoNoteAndroidBridge {
  /** 系统栏上下高度，"上,下"，单位 CSS px。还没量到时是 "0.0,0.0" */
  insets?: () => string;
  /** 当前软键盘高度，单位 CSS px（如 "296.0"；没弹起时 "0.0"）。键盘弹起时 visualViewport 不缩，靠它避让 */
  imeHeight?: () => string;
  /** 系统栏图标是否要用浅色 —— 跟着应用主题走，不跟系统深浅走 */
  setDarkTheme?: (dark: boolean) => void;
  /** 同步把 base64 文件落进系统下载目录（Download/DoNote/<name>）；返回 saved[:路径] / error:原因 */
  saveFile?: (name: string, dataB64: string) => string;
}

/**
 * 鸿蒙壳注入的 JS 接口（见 apps/harmony/.../common/DavBridge.ets）。
 * 这里只声明主题相关的那一个；网络桥的接口在 storage/harmony.ts 里按可选字段读。
 */
interface DoNoteHarmonyBridge {
  /** 系统栏图标是否要用浅色 —— 与安卓壳 setDarkTheme 同一语义 */
  setDarkTheme?: (dark: boolean) => void;
}

interface Window {
  DoNoteAndroid?: DoNoteAndroidBridge;
  DoNoteNative?: DoNoteHarmonyBridge;
  /** 安卓壳推来的软键盘高度（CSS px），见 src/mobile/keyboard.ts */
  __donoteIme?: (px: number | string) => void;
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}

/*
 * 不再自定义 ImportMetaEnv：这里原来只声明过一个 `VITE_API_BASE`，那是「网页版反代到 Worker」
 * 方案的残留（对应的 functions 反代从未实现）。网页端不作为产品形态（浏览器连不上坚果云，
 * CORS），`import.meta.env` 的类型直接用 vite/client 提供的那份。
 */
