import { fileURLToPath, URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * 构建期版本号，取自 apps/web/package.json（发版脚本会和其他六处一起改）。
 *
 * 界面上的版本不再问外壳要：安卓壳的 `package_info` 是 Rust 编译时常量，
 * 而交叉编译产物在本机被安全软件拦掉，安卓包只能复用上一版的 .so ——
 * 那样「关于」里会一直停在上一个版本号。改成前端自己带版本，三端一致。
 */
const APP_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  .version as string;

/**
 * 桌面构建时是否落地。
 *
 * `TAURI_ENV_PLATFORM` 由 tauri CLI 注入给 beforeBuildCommand / beforeDevCommand，
 * 普通 `vite build` 下不存在。
 */
const isDesktop = !!process.env.TAURI_ENV_PLATFORM;

/**
 * 是否在给鸿蒙外壳打产物的那次构建。
 *
 * 由 scripts/build-harmony.mjs 注入。和桌面端同理：Service Worker 在这里没有意义
 * （页面从 HAP 的 rawfile 读，走的是 resource:// 协议，SW 连注册都过不去），
 * 但又会在 index.html 里塞一段注册代码，索性一起关掉。
 */
const isHarmony = !!process.env.DONOTE_WEB_HARMONY;

/**
 * 是不是「手机壳」的那次构建。
 *
 * 桌面/网页 = false；鸿蒙与安卓 = true。安卓由 tauri CLI 注入 TAURI_ENV_PLATFORM，
 * 不需要额外的环境变量 —— 少一个要记得传的开关。
 *
 * 🔴 这是**唯一**决定界面形态的信号。以前还有 innerWidth <= 560、data-device、
 * data-touch 三套判断，同一条样式在不同页面读不同的那一个，才会出现「桌面像手机」
 * 或「手机留了桌面留白」这种对不上的情况。现在形态在构建期就定死，
 * 运行时只写一次 <html data-ui="phone|desktop">，CSS 和 JS 都读它。
 */
const isMobileBuild = !!process.env.DONOTE_WEB_MOBILE || process.env.TAURI_ENV_PLATFORM === 'android';

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    /*
     * 移动端专用构建：只为手机壳（鸿蒙 / Android）打包。
     *
     * 置 true 时 router 只注册移动端路由，桌面那套视图（AppSidebar 1413 行、
     * NoteEditView 1756 行、SettingsView 724 行……）就不会被 import 进 iife 单文件。
     * 这不是开关，是**编译期常量**：条件必须是字面量，rollup 才能把死分支连同
     * 里面的动态 import 一起删掉。
     */
    __MOBILE__: JSON.stringify(isMobileBuild),
  },
  /*
   * 鸿蒙那边是 ArkWeb 从 rawfile 里加载页面，页面 URL 形如 resource://rawfile/www/index.html。
   * 如果资源写成绝对路径 /assets/x.js，会被解析到 rawfile 根、丢掉 www 这一层，页面直接白屏。
   * 所以打包进 HAP 时用 DONOTE_WEB_BASE=./ 构一次；桌面版与网页版仍是 /。
   */
  base: process.env.DONOTE_WEB_BASE ?? '/',
  plugins: [
    vue(),
    {
      /*
       * 界面形态写进 <html data-ui>，由构建期决定。
       *
       * 首帧就要生效：放在 index.html 里，CSS 不用等 JS 跑完，避免先闪一下桌面布局。
       * 值只有两个 —— phone / desktop，与编译期常量 __MOBILE__ 恒等。
       */
      name: 'donote-ui-mode',
      transformIndexHtml: (html) =>
        html.replace('<html', `<html data-ui="${isMobileBuild ? 'phone' : 'desktop'}"`),
    },
    VitePWA({
      /**
       * 桌面端不注册 Service Worker。
       *
       * SW 是「给网页用的」：让浏览器离线也能打开。但桌面端的页面从 `tauri://localhost`
       * 直接读本机文件，根本没有网络这一步，SW 不提供任何好处，却会把 WebView2 的
       * profile 缓存住 —— 原地升级（0.1.x → 0.2.x）时旧 SW 拿旧的 precache 清单回退
       * 导航请求，新前端资源一次都不会被请求，界面就永远是上一版。
       *
       * ⚠️ 注意这一项只防「新注册」，救不了已经中毒的机器（旧 SW 会拦住导航，
       * 连新版页面本身都送不进去）。真正解开死锁的是 tauri.conf.json 里的
       * `useHttpsScheme: true` —— 换 origin 到 `https://tauri.localhost`，
       * 旧注册按 origin 隔离自然失效。详见项目 MEMORY.md 的【桌面端 SW 缓存坑】。
       */
      disable: isDesktop || isHarmony,
      registerType: 'autoUpdate',
      includeAssets: ['icon-192.png', 'icon-512.png'],
      manifest: {
        name: 'DoNote',
        short_name: 'DoNote',
        description: '多端 Markdown 笔记工具',
        lang: 'zh-CN',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        theme_color: '#0A0E14',
        background_color: '#0A0E14',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,svg,woff2}'],
        // 站内导航一律回退到 index.html（SPA），但 dev 代理路径除外
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/nutdav\//],
        runtimeCaching: [
          {
            // 笔记内容绝不进缓存：缓存会让「刚在坚果云改过」的内容失真
            urlPattern: ({ url }) => url.pathname.startsWith('/nutdav/'),
            handler: 'NetworkOnly',
          },
          {
            urlPattern: ({ request }) => request.destination === 'image',
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'donote-images' },
          },
        ],
      },
      // dev 不注册 sw，避免开发时被缓存干扰
      devOptions: { enabled: false },
    }),
  ],
  resolve: {
    alias: [
      /*
       * 鸿蒙壳换掉 mermaid 的取用方式。
       *
       * iife 单文件会把所有动态 import 内联，mermaid 一个库 5.3MB（占首屏包八成），
       * 而它只在打开含流程图的笔记时才用。鸿蒙版改成「注入经典脚本 + 读全局」，
       * 脚本由 scripts/build-harmony.mjs 单独铺进 rawfile。其余平台仍是动态 import。
       *
       * ⚠️ 必须用数组形式且排在最前：对象形式的键是按声明顺序匹配的，
       * `@` 那条写在前面就会先把 `@/components/...` 吃掉，这条永远命中不到（实测就是这样漏的）。
       */
      ...(isHarmony
        ? [
            {
              find: /^@\/components\/editor\/mermaid-boot$/,
              replacement: fileURLToPath(
                new URL('./src/components/editor/mermaid-boot.harmony.ts', import.meta.url),
              ),
            },
            {
              // docx 同理：1MB，只有导出 Word 时才用（见 build 里的 external 配置）
              find: /^@\/services\/docx-boot$/,
              replacement: fileURLToPath(
                new URL('./src/services/docx-boot.harmony.ts', import.meta.url),
              ),
            },
          ]
        : []),
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      // 多数 WebDAV 服务不返回 CORS 响应头，浏览器直连必被拦。
      // dev 用代理转发，让网页端能调试；端上（Tauri / 鸿蒙）走原生网络栈，不需要它。
      // ⚠️ 代理目标写死，因此只有坚果云在 dev 下可用；换别的服务器只能靠端上。
      //
      // 🔴 网页端**不是产品形态**（详见 docs/PLAN.md）：线上要让浏览器连上 WebDAV，就得
      // 自己架一层反代，那样用户的账号密码与全部笔记都会经过那台服务器。这条代理只服务
      // 本地开发与回归测试，永远不要把它当成「部署网页版」的现成方案。
      '/nutdav': {
        target: 'https://dav.jianguoyun.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/nutdav/, ''),
        configure: (proxy) => {
          // Chromium 收到带 WWW-Authenticate 的 401 会挂起等凭据，fetch 永远不 resolve。
          // 去掉这个头，让「密码错了」作为一个普通 401 返回，前端才能提示出来。
          proxy.on('proxyRes', (proxyRes) => {
            delete proxyRes.headers['www-authenticate'];
          });
        },
      },
    },
  },
  build: {
    target: 'es2022',
    // 必须显式声明 CSS 目标浏览器：默认目标偏老，压缩器会把 backdrop-filter
    // 改写成只剩 -webkit- 前缀版本，Chromium 不认 → 线上毛玻璃整条失效。
    // 显式指定现代浏览器后，压缩器保留标准属性名。
    cssTarget: ['chrome111', 'edge111', 'safari16.4', 'firefox113'],
    // 压缩器改用 esbuild：lightningcss 会把 backdrop-filter 降级成 -webkit- 前缀版本，
    // 导致 Chromium 侧整条声明失效（毛玻璃不生效）。
    cssMinify: 'esbuild',
    outDir: 'dist',
    /*
     * 鸿蒙壳里不能用 ES module 产物。
     *
     * ArkWeb 从 rawfile 加载页面，页面 origin 是 null，模块脚本的取指走 CORS，
     * resource:// 不在允许的协议白名单里 → 每个 chunk 都 ERR_FAILED，白屏。
     * 改成 iife 单文件（经典 <script>，不做 CORS 检查），代价是动态 import 全部内联。
     * index.html 里的 type="module" / crossorigin 由 scripts/build-harmony.mjs 后处理掉。
     */
    ...(isHarmony
      ? {
          modulePreload: false,
          // docx（导出 Word 用，库本身压缩后 1MB）不内联进首屏：
          // 改成运行时从 window.__docxGlobal 取，脚本由 build-harmony.mjs 单独铺一份。
          external: ['docx'],
          rolldownOptions: {
            output: {
              format: 'iife' as const,
              inlineDynamicImports: true,
              globals: { docx: '__docxGlobal' },
            },
          },
        }
      : {}),
  },
});
