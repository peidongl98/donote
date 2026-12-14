/**
 * mermaid 本体的取用入口（网页 / 桌面版用这一份）。
 *
 * 为什么单独抽一个模块：鸿蒙壳里 `resource://` 下模块脚本过不了 CORS，构建时只能用
 * iife 单文件，所有动态 import 都被内联 —— mermaid 一个库就 5.3MB，占首屏包的八成，
 * 而它只在打开含流程图的笔记时才需要。鸿蒙那份实现改为「注入经典脚本 + 读全局」
 * （见 mermaid-boot.harmony.ts），构建时按 DONOTE_WEB_HARMONY 替换本模块。
 *
 * 两边导出同一个签名，调用方（mermaid.ts）不感知平台。
 */
export type MermaidApi = (typeof import('mermaid'))['default'];

export async function bootMermaid(): Promise<MermaidApi | null> {
  try {
    return (await import('mermaid')).default;
  } catch {
    return null;
  }
}
