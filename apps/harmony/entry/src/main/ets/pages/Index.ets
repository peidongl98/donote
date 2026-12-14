import { webview } from '@kit.ArkWeb';
import { window } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { DavBridge } from '../common/DavBridge';

/**
 * 唯一一个页面：一个占满窗口的 Web 组件。
 *
 * 加载的是打包进来的前端产物（`resources/rawfile/www/index.html`），不是远程地址 ——
 * 断网也能打开，和桌面版一样。
 *
 * 三项开关各有原因，别随手关掉：
 * - `domStorageAccess`：默认是 false，不开 localStorage 就用不了（应用密码、模式记忆都在里面）；
 * - `databaseAccess`：浏览器本地模式（IndexedDB）靠它，手机上不连服务器就靠这个存笔记；
 * - `zoomAccess(false)`：双指缩放交给页面自己处理，系统再缩放一次会跟画布缩放打架。
 *
 * 另外注入一个原生 HTTP 桥（见 common/DavBridge.ets）：页面 origin 是 null，
 * 直连 WebDAV 会被跨域策略拦成 Failed to fetch，所有出网请求都得走它。
 */
@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private dav: DavBridge = new DavBridge();
  private insetTop: number = 0;
  private insetBottom: number = 0;
  /** 上一次「再滑一次退出」提示的时刻，两秒内第二次才真的交给系统 */
  private lastBackAt: number = 0;

  aboutToAppear(): void {
    // 打开调试端口：电脑上 Chrome 访问 chrome://inspect 就能看到这个 WebView，
    // 手机上没有控制台，不开口子就只能靠猜。
    webview.WebviewController.setWebDebuggingAccess(true);
    // 系统分享面板要 UIAbility 上下文（见 DavBridge.shareFile）
    this.dav.setContext(getContext(this) as common.UIAbilityContext);
    this.measureInsets();
  }

  /**
   * 量状态栏 / 手势条压掉的高度。
   *
   * 窗口是全屏的（EntryAbility 里 setWindowLayoutFullScreen(true)），页面从屏幕顶端开始铺，
   * 而 ArkWeb 不填 CSS 的 env(safe-area-inset-*)。不把这两个数字告诉网页，
   * 顶栏的标题就会跟时间和电量叠在一起。
   */
  private measureInsets(): void {
    window
      .getLastWindow(getContext(this))
      .then((win: window.Window) => {
        const sys: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
        const nav: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
        this.insetTop = px2vp(sys.topRect.height);
        this.insetBottom = px2vp(nav.bottomRect.height);
        this.dav.setInsets(this.insetTop, this.insetBottom);
      })
      .catch((err: Error) => {
        console.warn(`[DoNote] 安全区读取失败: ${err.message}`);
      });
  }

  /**
   * 页面加载完再灌一次 CSS 变量。
   * 走 runJavaScript 而不是只靠同步接口：getLastWindow 是异步的，
   * 首帧很可能比页面脚本晚，晚到的那一次得有人补上。
   */
  private pushInsets(): void {
    if (this.insetTop <= 0 && this.insetBottom <= 0) return;
    const js =
      `document.documentElement.style.setProperty('--safe-top','${this.insetTop}px');` +
      `document.documentElement.style.setProperty('--safe-bottom','${this.insetBottom}px');`;
    this.controller.runJavaScript(js).catch((err: Error) => {
      console.warn(`[DoNote] 安全区注入失败: ${err.message}`);
    });
  }

  /**
   * 系统返回（物理键与屏幕边缘侧滑）。
   *
   * 退到哪一页由网页决定：Index 只判断「现在是不是根级 Tab 页」，其余一律交给
   * 网页的 mobile/back.ts（侧滑和左上角返回箭头走同一段逻辑，编辑页会先落盘）。
   * 以前这里靠 accessBackward() 判断，hash 路由在 ArkWeb 里不总是记进导航栈，
   * 于是滑一下就被当成退无可退，直接退出应用。
   *
   * 根级页按鸿蒙规范是退到桌面，但一滑就消失太容易误触，改成两次：
   * 第一次给提示，两秒内再滑才交回系统退出。
   */
  onBackPress(): boolean {
    if (!this.dav.isRootPage()) {
      this.controller
        .runJavaScript('window.__donoteBack && window.__donoteBack()')
        .catch((err: Error) => {
          console.warn(`[DoNote] 返回脚本执行失败: ${err.message}`);
          if (this.controller.accessBackward()) this.controller.backward();
        });
      return true;
    }
    const now = Date.now();
    const gap = now - this.lastBackAt;
    console.info(`[DoNote] 根页返回 gap=${gap}`);
    if (gap < 2000) return false;
    this.lastBackAt = now;
    // 提示交给网页弹：promptAction 在这个壳里点不出来（不报错，也不显示）
    this.controller
      .runJavaScript("window.__donoteSay && window.__donoteSay('再滑一次退出')")
      .catch((err: Error) => {
        console.warn(`[DoNote] 退出提示失败: ${err.message}`);
      });
    return true;
  }

  build() {
    Column() {
      Web({ src: $rawfile('www/index.html'), controller: this.controller })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        .zoomAccess(false)
        .horizontalScrollBarAccess(false)
        .verticalScrollBarAccess(false)
        .darkMode(WebDarkMode.Auto)
        // 网页侧 window.DoNoteNative.davRequest(...) / .deviceType()
        .javaScriptProxy({
          object: this.dav,
          name: 'DoNoteNative',
          methodList: ['davRequest', 'deviceType', 'safeInsets', 'shareFile', 'setRootPage'],
          controller: this.controller,
        })
        // 首帧之后再补一次安全区（见 pushInsets 的注释）
        .onPageEnd(() => this.pushInsets())
        .width('100%')
        .height('100%')
        // 手机上没法开控制台，加载失败/脚本报错只能靠 hilog 看：过滤 "WEBERR" 即可
        .onErrorReceive((event: OnErrorReceiveEvent) => {
          const e: WebResourceError = event.error;
          console.error('WEBERR code=' + e.getErrorCode() + ' desc=' + e.getErrorInfo() + ' url=' + event.request.getRequestUrl());
        })
        .onConsole((event: OnConsoleEvent) => {
          const m: ConsoleMessage = event.message;
          console.error('WEBERR console ' + m.getSourceId() + ':' + m.getLineNumber() + ' ' + m.getMessage());
          return false;
        })
    }
    .width('100%')
    .height('100%')
  }
}
