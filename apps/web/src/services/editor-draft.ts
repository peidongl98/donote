/**
 * 未落盘的正文草稿。
 *
 * 只有一个用途：**编辑器被重建 / 页面被重新加载时，刚打的字还在**。
 *
 * 为什么需要它：正文的真相来源只有编辑器实例，`NoteEditor` 不监听 modelValue，
 * 它只在 key 变（换笔记、云端换版本）时重建；整个页面在壳里被回收重载更是什么都不剩。
 * 这两种情况都会把「最近 1.2 秒防抖窗口里还没落盘的字」抹掉 —— 用户看到的是
 * 「突然跳回顶部，刚写的被撤销了」。落盘之后草稿立刻删掉，所以它从不参与同步、
 * 也不进 md 文件，只是给这段时间兜一层。
 *
 * 存 localStorage：与那条 600 次/30 分钟的同步额度无关，纯本地。
 */
const PREFIX = 'donote.draft:';

export interface Draft {
  content: string;
  /** 写入时刻（本地时钟），用来判「这份草稿是不是比云端版本更新」 */
  at: number;
}

export function writeDraft(id: string, content: string): void {
  try {
    localStorage.setItem(PREFIX + id, JSON.stringify({ content, at: Date.now() } satisfies Draft));
  } catch {
    // 配额满 / 隐私模式：兜底失败不该打断输入
  }
}

export function readDraft(id: string): Draft | null {
  try {
    const raw = localStorage.getItem(PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Draft>;
    if (typeof parsed.content !== 'string' || typeof parsed.at !== 'number') return null;
    return { content: parsed.content, at: parsed.at };
  } catch {
    return null;
  }
}

export function clearDraft(id: string): void {
  try {
    localStorage.removeItem(PREFIX + id);
  } catch {
    /* 同上 */
  }
}
