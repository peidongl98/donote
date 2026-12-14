/**
 * docx 的取用入口（网页 / 桌面版用这一份）。
 *
 * 网页与桌面版把 docx 打进了 iife / 分包，`import('docx')` 直接可用，这里什么都不用做。
 * 鸿蒙壳里 docx 是 external（1MB，只有导出 Word 时才用），那份实现改为注入经典脚本
 * 并挂到 window.__docxGlobal（见 docx-boot.harmony.ts，构建时替换本模块）。
 */
export async function bootDocx(): Promise<void> {
  // 已随包内联，无需额外动作
}
