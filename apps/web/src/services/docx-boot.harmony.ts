/**
 * docx 的取用入口（鸿蒙壳专用，构建时替换 docx-boot.ts）。
 *
 * 鸿蒙构建是 iife 单文件，所有动态 import 都被内联 —— docx 库压缩后约 1MB，
 * 而它只在「导出 Word」时才需要。这里改成：docx 的预构建 iife 单独放在 rawfile，
 * 需要时才注入 <script>，挂到 window.__docxGlobal（vite.config.ts 里把它设为 external 的全局名）。
 *
 * 为什么不能在模块顶层就用 docx 的枚举：顶层求值会发生在脚本注入之前，
 * 拿到的是 undefined。export-docx.ts 里凡是顶层引用枚举的地方都已改成调用时求值。
 */
let pending: Promise<void> | null = null;

function inject(): Promise<void> {
  if ((window as unknown as Record<string, unknown>).__docxGlobal) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    // 与页面主脚本同目录，相对路径在 resource:// 下同样成立
    script.src = new URL('./assets/docx.min.js', document.baseURI).href;
    script.onload = () => {
      const w = window as unknown as Record<string, unknown>;
      // 库本身挂的是 window.docx，转成构建时约定的全局名
      if (!w.__docxGlobal && w.docx) w.__docxGlobal = w.docx;
      resolve();
    };
    script.onerror = () => reject(new Error('未能加载 Word 导出模块'));
    document.head.append(script);
  });
}

export async function bootDocx(): Promise<void> {
  if (!pending) pending = inject();
  return pending;
}
