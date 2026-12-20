package com.donote.desktop

/*
 * 安卓壳的入口 —— **这份是源文件**。
 *
 * gen/android 是 `tauri android init` 生成的目录，不入库；重新 init 会把壳里的原生
 * 改动整个盖掉（模板里的 MainActivity 只有一句 enableEdgeToEdge()）。所以正文放在这里，
 * 由 scripts/build-android.mjs 在每次构建前拷到
 *   gen/android/app/src/main/java/com/donote/desktop/MainActivity.kt
 *
 * 改这里之前先想清楚：这几处都是「网页拿不到、只能问系统」的信息 ——
 * 系统栏高度、返回键归属、系统栏图标深浅。页面逻辑一律留在网页里
 * （src/mobile/back.ts、src/stores/theme.ts、src/storage/tauri.ts）。
 */

import android.annotation.SuppressLint
import android.content.ContentValues
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.view.KeyEvent
import android.webkit.JavascriptInterface
import android.webkit.WebView
import java.io.File
import java.io.FileOutputStream
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlin.math.abs

/**
 * 问网页能不能往后退：能就让它退（返回 '1'），不能返回 '0' 由壳退出应用。
 *
 * 回字符串而不是数字：evaluateJavascript 回传的是 JSON 编码结果（字符串带引号、数字是裸值），
 * 回调里统一去掉首尾引号与空白再判断，别让编码细节变成「退不了」。
 */
private const val BACK_JS =
  "(function(){var c=window.__donoteCanBack?window.__donoteCanBack():false;" +
    "if(!c)return '0';window.__donoteBack();return '1';})()"

class MainActivity : TauriActivity() {
  /** 系统栏高度（CSS px）。由下面的 insets 监听刷新，前端经 DoNoteAndroid.insets() 读走 */
  private var safeTop = 0f
  private var safeBottom = 0f
  /** 网页句柄。量到新值后主动推一次，免得前端读的时候还没量完 */
  private var page: WebView? = null
  /** 这次返回键的 DOWN 已被壳接管、等 UP 再真正执行（防 DOWN/UP 各触发一次） */
  private var backKeyDown = false
  /** 软键盘是否开着：开着时返回先留给系统/网页收键盘，别直接退页 */
  private var imeVisible = false
  /**
   * 软键盘高度（CSS px）。安卓 Tauri WebView 弹键盘时 visualViewport 不缩、窗口也不 resize，
   * 网页自己算出的键盘高度恒为 0；由这里统一量好，主动推给网页并在 Bridge 里可拉。
   */
  private var imeHeight = 0f

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    registerSystemBack()
  }

  /**
   * 返回键必须先由壳接住，不能让它落到 WebView 里。
   *
   * Chromium WebView 自己会处理 KEYCODE_BACK：只要它的历史里能后退（今天用
   * `router.push` 进阅读/编辑页后肯定能），就把键吃掉并自己 `goBack()`，
   * Activity 的 onBackPressed / OnBackPressedCallback 一次都不会被调到 ——
   * 表现为「弹层开着按返回，弹层没关、整页直接退回列表」；退回根列表后再按一次
   * 才是壳收到（canBack=false）→ 退出应用，看着像「第二下就退桌面」。
   * 在 Activity.dispatchKeyEvent 里拦下（它在分发进 DecorView/WebView 之前调用），
   * DOWN/UP 都吃掉，UP 时统一走 handleSystemBack() → 网页的 __donoteCanBack/__donoteBack。
   */
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (event.keyCode == KeyEvent.KEYCODE_BACK) {
      // 软键盘开着：不截，交回系统默认路径（先前是隐藏键盘，不翻页）
      if (imeVisible) {
        backKeyDown = false
        return super.dispatchKeyEvent(event)
      }
      when (event.action) {
        KeyEvent.ACTION_DOWN -> if (event.repeatCount == 0) backKeyDown = true
        KeyEvent.ACTION_UP ->
          if (backKeyDown) {
            backKeyDown = false
            handleSystemBack()
          }
        else -> backKeyDown = false
      }
      return true
    }
    return super.dispatchKeyEvent(event)
  }

  /**
   * 系统返回键（含屏幕边缘手势注入的返回）。
   *
   * TauriActivity 把 handleBackNavigation 关掉了（见 generated/TauriActivity.kt），
   * 框架不管返回键 —— 页面往回退这件事整个在网页里（src/mobile/back.ts，鸿蒙壳
   * 调的是同一个入口）。这里先问网页一句「退得了吗」：退得了交给网页，
   * 退不了就退出应用 —— 安卓上在根页面按返回就是关掉应用。
   */
  private fun handleSystemBack() {
    val web = page
    if (web == null) {
      finish()
      return
    }
    web.evaluateJavascript(BACK_JS) { result ->
      // 留一行日志给 adb logcat -s DoNote：真机上 result 长什么样、是不是退不了，一眼可查
      Log.i("DoNote", "back result=$result")
      val value = result?.trim()?.trim('"') ?: "null"
      if (value != "1") finish()
    }
  }

  private fun registerSystemBack() {
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        handleSystemBack()
      }
    })
  }

  /**
   * 系统栏高度报给网页。
   *
   * enableEdgeToEdge() 之后窗口铺满整屏，而 WebView 里 env(safe-area-inset-*)
   * 恒为 0（那是 iOS 的口径）—— 不管的话底部 Tab 栏会被系统手势条压住。
   * 这里把 systemBars 的上下高度换算成 CSS px 交给前端，落到 --safe-top /
   * --safe-bottom（与鸿蒙壳 safeInsets() 同一组变量、同一套用法）。
   *
   * 两条路都给：量到就推（pushInsets），前端挂载时也能拉（下面那个 JS 接口）。
   * 只留一条的话，谁先谁后都要看运气。
   */
  @SuppressLint("JavascriptInterface")
  override fun onWebViewCreate(webView: WebView) {
    page = webView

    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      val density = view.resources.displayMetrics.density
      safeTop = bars.top / density
      safeBottom = bars.bottom / density
      imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
      // 键盘高度（CSS px）变化才推：网页据此抬底部输入弹层 / 编辑页工具条
      val nextIme = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom / density
      if (abs(nextIme - imeHeight) > 0.5f) {
        imeHeight = nextIme
        pushImeHeight()
      }
      pushInsets()
      insets
    }

    webView.addJavascriptInterface(Bridge(), "DoNoteAndroid")
  }

  /** 写在 documentElement 上，与前端自己设的是同一处，谁后写谁算数（值相同） */
  private fun pushInsets() {
    val js =
      "document.documentElement.style.setProperty('--safe-top','${safeTop}px');" +
        "document.documentElement.style.setProperty('--safe-bottom','${safeBottom}px');"
    page?.evaluateJavascript(js, null)
  }

  /** 把键盘高度推给网页（src/mobile/keyboard.ts 的 window.__donoteIme 接；脚本未就绪时丢失也没关系，可由 Bridge 拉） */
  private fun pushImeHeight() {
    page?.evaluateJavascript("window.__donoteIme&&window.__donoteIme($imeHeight)", null)
  }

  inner class Bridge {
    /** "上,下"，单位 CSS px；还没量到时是 "0.0,0.0" */
    @JavascriptInterface
    fun insets(): String = "$safeTop,$safeBottom"

    /** 当前软键盘高度，单位 CSS px（字符串，如 "0.0" / "296.0"）—— 挂载 / 开弹层时主动拉一次 */
    @JavascriptInterface
    fun imeHeight(): String = "$imeHeight"

    /**
     * 系统栏图标用浅色还是深色。
     *
     * 默认值跟的是**系统**的深浅，而应用有自己的主题开关 —— 系统浅色 + 应用深色时，
     * 深色图标会压在深色状态栏上。前端在主题变化时调一次，把两边对齐。
     * 这个方法是主线程以外的线程调进来的，改窗口外观必须回到主线程。
     */
    @JavascriptInterface
    fun setDarkTheme(dark: Boolean) {
      runOnUiThread {
        WindowInsetsControllerCompat(window, window.decorView).apply {
          isAppearanceLightStatusBars = !dark
          isAppearanceLightNavigationBars = !dark
        }
      }
    }

    /**
     * 把网页给的二进制（base64）落进系统「下载」目录：`Download/DoNote/<name>`。
     *
     * 安卓 WebView 里 `navigator.share` 常常不存在，`<a download>` 也会被静默忽略 ——
     * 导出整库备份只能走原生。Android 10+ 用 MediaStore.Downloads（无需存储权限，
     * 完成后清 IS_PENDING）；旧版退回公共下载目录，不可写时退到应用外部下载目录。
     * 同步返回：`saved` / `saved:<路径>` / `error:<原因>`（由网页决定 toast 还是报错）。
     * JS bridge 线程本身不是主线程，文件读写不占 UI。
     */
    @JavascriptInterface
    fun saveFile(name: String, dataB64: String): String {
      return try {
        if (dataB64.isEmpty()) return "error:文件内容为空"
        val bytes = Base64.decode(dataB64, Base64.DEFAULT)
        if (bytes.isEmpty()) return "error:文件内容解码为空"
        val safeName = name.replace('/', '_').replace('\\', '_').trim().ifEmpty { "DoNote-Backup.zip" }
        val mime = when (safeName.substringAfterLast('.', "").lowercase()) {
          "zip" -> "application/zip"
          "md", "txt" -> "text/plain"
          else -> "application/octet-stream"
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          val resolver = contentResolver
          val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, safeName)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/DoNote")
            put(MediaStore.Downloads.IS_PENDING, 1)
          }
          val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: return "error:无法在下载目录创建文件"
          try {
            val out = resolver.openOutputStream(uri) ?: throw IllegalStateException("无法打开输出流")
            out.use { it.write(bytes) }
            val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(uri, done, null, null)
            "saved:${Environment.DIRECTORY_DOWNLOADS}/DoNote/$safeName"
          } catch (e: Exception) {
            try {
              resolver.delete(uri, null, null)
            } catch (_: Exception) {
            }
            "error:${e.message ?: e.javaClass.simpleName}"
          }
        } else {
          val publicDir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "DoNote")
          val dir = if ((publicDir.exists() || publicDir.mkdirs()) && publicDir.canWrite()) {
            publicDir
          } else {
            File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir, "DoNote")
          }
          if (!dir.exists() && !dir.mkdirs()) return "error:无法创建下载目录"
          val file = File(dir, safeName)
          FileOutputStream(file).use { it.write(bytes) }
          "saved:${file.absolutePath}"
        }
      } catch (e: Exception) {
        "error:${e.message ?: e.javaClass.simpleName}"
      }
    }
  }
}
