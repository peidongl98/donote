import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { deviceInfo } from '@kit.BasicServicesKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { systemShare } from '@kit.ShareKit';
import { common } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { vibrator } from '@kit.SensorServiceKit';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';

/**
 * WebDAV 请求的原生出口。
 *
 * 为什么必须有这一层：ArkWeb 里页面 origin 是 null（从 rawfile 读的），
 * 而坚果云这类 WebDAV 服务不返回 CORS 响应头 → 网页里 `fetch('https://dav.jianguoyun.com/...')`
 * 一律 Failed to fetch。桌面端靠 Tauri 的 Rust reqwest 绕开，鸿蒙这边就只能靠
 * `@ohos.net.http` 发出去，再把响应原样搬回网页。
 *
 * 接口形状刻意做得很薄：收 base64、吐 base64，不做任何 WebDAV 语义处理，
 * 也不需要认得 207 / PROPFIND。这样解析仍在网页侧（与桌面端同一份代码）。
 */
interface BridgeReply {
  status: number;
  headers: string;
  bodyB64: string;
  error?: string;
}

/** 请求头 JSON → string 字典。值统一转字符串，http 模块只认 string */
function parseHeaders(json: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!json) return out;
  try {
    const parsed = JSON.parse(json) as Record<string, Object>;
    for (const key of Object.keys(parsed)) {
      const value = parsed[key];
      if (value === null || value === undefined) continue;
      out[key] = String(value);
    }
  } catch (e) {
    // 头解析失败就当没带，让服务端自己报 401 —— 比整条请求失败好排查
  }
  return out;
}

export class DavBridge {
  private helper: util.Base64Helper = new util.Base64Helper();
  /** 全屏窗口下状态栏 / 手势条压掉的高度（vp），由 Index 页面量好后写进来 */
  private insetTop: number = 0;
  private insetBottom: number = 0;
  /** 拉起系统分享面板要用的 UIAbility 上下文，由 Index 页面注入 */
  private context: common.UIAbilityContext | null = null;
  /**
   * 网页当前是不是停在根级 Tab 页（笔记 / 文件夹 / 搜索 / 我的）。
   *
   * 侧滑返回要按这个分流：根级页退到桌面，其余页面交回网页回上一页。
   * 由网页在 router.afterEach 里同步写进来 —— ArkWeb 的 accessBackward()
   * 对 hash 路由不总准，不能再拿它当依据。
   */
  private atRootPage: boolean = true;

  setInsets(top: number, bottom: number): void {
    this.insetTop = top;
    this.insetBottom = bottom;
  }

  /**
   * 系统栏图标深浅跟应用主题走（与安卓壳 MainActivity.setDarkTheme 同一个接口名）。
   *
   * 窗口是全屏的，状态栏里的时间、电量默认是深色字；应用里手动选了深色主题时，
   * 深色字压在深色背景上几乎看不见。网页 theme.ts 每次切换主题都会调这里。
   */
  setDarkTheme(dark: boolean): void {
    const ctx = this.context;
    if (!ctx) return;
    window
      .getLastWindow(ctx)
      .then((win: window.Window) => {
        const props: window.SystemBarProperties = {
          statusBarContentColor: dark ? '#FFFFFF' : '#000000',
          navigationBarContentColor: dark ? '#FFFFFF' : '#000000',
        };
        win.setWindowSystemBarProperties(props).catch((err: BusinessError) => {
          console.warn(`[DoNote] 系统栏配色设置失败: ${err.message}`);
        });
      })
      .catch((err: BusinessError) => {
        console.warn(`[DoNote] 系统栏配色读取窗口失败: ${err.message}`);
      });
  }

  /** 网页每次换页都会调一次（javaScriptProxy 是同步的） */
  setRootPage(root: boolean): void {
    this.atRootPage = root;
    console.info(`[DoNote] setRootPage ${root}`);
  }

  isRootPage(): boolean {
    return this.atRootPage;
  }

  /** Index.ets 在 aboutToAppear 里把页面上下文交给桥 */
  setContext(context: common.UIAbilityContext): void {
    this.context = context;
  }

  /**
   * 给网页用的安全区读数，形如 "24,16"（vp）。还没量到就返回空串。
   *
   * ArkWeb 不填 CSS 的 env(safe-area-inset-*)，而窗口是全屏的（EntryAbility），
   * 不自己告诉页面就会让标题压到状态栏上。
   */
  safeInsets(): string {
    if (this.insetTop <= 0 && this.insetBottom <= 0) return '';
    return `${this.insetTop},${this.insetBottom}`;
  }

  /**
   * 本机形态：phone / tablet / 2in1 / wearable / tv …
   *
   * 网页侧拿它决定「要不要按移动端排版」，而不是自己猜视口宽度 —— 实测这台平板
   * 是 920 CSS px（DPR=2），和一台窄的桌面窗口完全重叠，靠宽度分不开。
   * 同步返回，网页首帧就能用上，不会先闪一下桌面布局。
   */
  deviceType(): string {
    return deviceInfo.deviceType;
  }

  /**
   * 轻触反馈：短振一下（网页触感反馈开关关闭时不会调到这里）。
   *
   * 时长夹在 1–50ms：网页只传 6–10ms 的轻震，夹取只防异常值把马达拖长。
   * 失败静默 —— 振动只是辅助，振不了不该影响手头操作。
   */
  vibrate(ms: number): void {
    const duration = Math.max(1, Math.min(50, Math.round(ms)));
    const effect: vibrator.VibrateTime = { type: 'time', duration: duration };
    const attribute: vibrator.VibrateAttribute = { id: 0, usage: 'touch' };
    try {
      vibrator.startVibration(effect, attribute).catch((err: BusinessError) => {
        console.warn(`[DoNote] 振动失败: ${err.message}`);
      });
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[DoNote] 振动失败: ${e.message}`);
    }
  }

  /**
   * 分享批量导出的 ZIP：base64 → 沙箱 cacheDir 临时文件 → 系统分享面板 → 面板关闭即删。
   *
   * 为什么不直接交给网页下载：ArkWeb 里 <a download> 落的文件用户找不到（无 Downloads
   * 界面），所以文件必须由原生接管。分享面板天然列出微信 / QQ / 钉钉等可接收目标。
   * 临时文件放在 cacheDir 且分享结束立刻删，满足「分享后不残留」。
   *
   * @param fileName 展示用的文件名（如 DoNote-2026-12-09.zip）
   * @param dataB64 ZIP 字节的 base64
   * @returns 'shared' 已弹出分享面板 / 'ok' 面板已关 / 'canceled' 用户取消 / 'error:…' 失败
   */
  async shareFile(fileName: string, dataB64: string): Promise<string> {
    if (!this.context) return 'error:没有页面上下文';
    const name = fileName.replace(/[\\/:*?"<>|]/g, '_') || 'DoNote.zip';
    const filePath = `${this.context.cacheDir}/${name}`;
    let fd = -1;
    try {
      const bytes = this.helper.decodeSync(dataB64);
      fd = fileIo.openSync(filePath, fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC | fileIo.OpenMode.WRITE_ONLY).fd;
      fileIo.writeSync(fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      fileIo.closeSync(fd);
      fd = -1;

      const uri = fileUri.getUriFromPath(filePath);
      const utdId = utd.getUniformDataTypeByFilenameExtension('.zip', utd.UniformDataType.FILE);
      const shareData: systemShare.SharedData = new systemShare.SharedData({
        utd: utdId,
        uri: uri,
        title: name,
        description: 'DoNote 导出笔记',
      });
      const controller: systemShare.ShareController = new systemShare.ShareController(shareData);
      // 面板一关闭就删临时文件：无论用户是分享成功还是取消，都不在手机上留导出副本
      controller.on('dismiss', () => {
        try {
          fileIo.unlinkSync(filePath);
        } catch (e) {
          console.warn(`[DoNote] 分享临时文件清理失败: ${(e as BusinessError).message}`);
        }
      });
      await controller.show(this.context, {
        previewMode: systemShare.SharePreviewMode.DETAIL,
        selectionMode: systemShare.SelectionMode.SINGLE,
      });
      return 'shared';
    } catch (err) {
      const e = err as BusinessError;
      // 取消面板是用户主动行为，不算错误
      if (e.code === 1 || /cancel/i.test(e.message ?? '')) return 'canceled';
      console.error(`[DoNote] shareFile 失败 code=${e.code} ${e.message}`);
      // 失败也要清理刚写的文件
      try {
        fileIo.unlinkSync(filePath);
      } catch (_e) {
        // 文件可能没写成功，忽略
      }
      return `error:${e.message ?? '分享失败'}`;
    } finally {
      if (fd >= 0) {
        try {
          fileIo.closeSync(fd);
        } catch (_e) {
          // 已经关过了
        }
      }
    }
  }

  /**
   * @param url 完整地址（含 https:// 与路径）
   * @param method WebDAV 方法。PROPFIND / MKCOL / MOVE 不在 RequestMethod 枚举里，
   *               但底层就是字符串，断言透传即可
   * @param headersJson 请求头，JSON 对象
   * @param bodyB64 请求体 base64；空串表示没有体（GET / DELETE / PROPFIND）
   * @returns JSON 字符串：{status, headers, bodyB64}，失败时 status=0 并带 error
   */
  async davRequest(url: string, method: string, headersJson: string, bodyB64: string): Promise<string> {
    const request = http.createHttp();
    const options: http.HttpRequestOptions = {
      method: method as http.RequestMethod,
      header: parseHeaders(headersJson),
      // 一律按二进制收：markdown 是 utf-8、图片是二进制，同一套处理不会把中文弄坏
      expectDataType: http.HttpDataType.ARRAY_BUFFER,
      connectTimeout: 20000,
      // 网盘被限流时会挂很久，超时给足，否则用户看到的是"莫名失败"
      readTimeout: 60000,
      usingCache: false,
    };
    if (bodyB64.length > 0) {
      // extraData 只认 string / ArrayBuffer，传 Uint8Array 会被当普通对象忽略。
      // 用 slice 而不是直接 .buffer：TypedArray 可能只是更大 buffer 的一段视图，
      // 交出去会把多余字节一起发上去（markdown 会因此被污染）。
      const decoded = this.helper.decodeSync(bodyB64);
      options.extraData = decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength);
    }

    try {
      const res = await request.request(url, options);
      let body = '';
      if (res.result instanceof ArrayBuffer) {
        body = this.helper.encodeToStringSync(new Uint8Array(res.result));
      }
      const reply: BridgeReply = {
        status: res.responseCode,
        headers: JSON.stringify(res.header),
        bodyB64: body,
      };
      return JSON.stringify(reply);
    } catch (err) {
      const e = err as BusinessError;
      const reply: BridgeReply = {
        status: 0,
        headers: '{}',
        bodyB64: '',
        error: `code=${e.code} ${e.message}`,
      };
      console.error(`WEBERR dav ${url} ${reply.error}`);
      return JSON.stringify(reply);
    } finally {
      request.destroy();
    }
  }
}
