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
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/** 问网页能不能往后退，能就让它退（返回 1），不能返回 0 由壳退出应用 */
private const val BACK_JS =
  "(function(){var c=window.__donoteCanBack?window.__donoteCanBack():false;" +
    "if(!c)return 0;window.__donoteBack();return 1;})()"

class MainActivity : TauriActivity() {
  /** 系统栏高度（CSS px）。由下面的 insets 监听刷新，前端经 DoNoteAndroid.insets() 读走 */
  private var safeTop = 0f
  private var safeBottom = 0f
  /** 网页句柄。量到新值后主动推一次，免得前端读的时候还没量完 */
  private var page: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    registerSystemBack()
  }

  /**
   * 系统返回键。
   *
   * TauriActivity 把 handleBackNavigation 关掉了（见 generated/TauriActivity.kt），
   * 框架不管返回键 —— 页面往回退这件事整个在网页里（src/mobile/back.ts，鸿蒙壳
   * 调的是同一个入口）。这里先问网页一句「退得了吗」：退得了交给网页，
   * 退不了就退出应用 —— 安卓上在根页面按返回就是关掉应用。
   */
  private fun registerSystemBack() {
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val web = page
        if (web == null) {
          finish()
          return
        }
        web.evaluateJavascript(BACK_JS) { result ->
          if (result != "1") finish()
        }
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

  inner class Bridge {
    /** "上,下"，单位 CSS px；还没量到时是 "0.0,0.0" */
    @JavascriptInterface
    fun insets(): String = "$safeTop,$safeBottom"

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
  }
}
