/**
 * 阅读页 → 编辑页的位置交接。
 *
 * 不仅存滚动像素：同时记下视口顶部那块正文的文字前缀和它相对视口顶的偏移。
 * 阅读（MarkdownView）与编辑（ProseMirror）排版高度略有差异，编辑页按同一块文字对齐，
 * 才能真正停在原来读到的那一段，而不是差一两段。
 * 放模块变量而不是 sessionStorage：同一 SPA 路由切换即时可用，不依赖 ArkWeb 存储分区。
 */
export interface EditScroll {
  y: number;
  /** 视口顶部第一块正文的文字前缀（空 = 无可用锚点，退回按像素恢复） */
  anchor: string;
  /** 该块顶部相对滚动容器顶部的 px 偏移（可为负，长块从上方延伸进来） */
  offset: number;
}

let pending: EditScroll | null = null;

export function saveEditScroll(pos: EditScroll): void {
  pending = pos && pos.y > 0 ? pos : null;
}

export function takeEditScroll(): EditScroll {
  const pos = pending;
  pending = null;
  return pos ?? { y: 0, anchor: '', offset: 0 };
}
