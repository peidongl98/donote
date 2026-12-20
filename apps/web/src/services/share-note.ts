/**
 * 单篇笔记的分享与导出（移动端）。
 *
 * 四条出口共用这一处，界面只负责挑动作：
 *   - 分享文本：navigator.share（系统分享面板）/ 不支持就写剪贴板；
 *   - 复制全文：Markdown 原文进剪贴板；
 *   - 导出文件：md / html / docx 走 deliverFile（鸿蒙原生分享、Android Web Share、浏览器下载）。
 * 不改变任何数据，纯读。
 */
import { buildExportHtml } from './export-html';
import { deliverFile, type DeliverResult } from './export-save';

export type ShareFormat = 'md' | 'html' | 'docx';

export interface ShareNote {
  /** 相对同步根的路径（导出 HTML 时解析相对图片用） */
  path: string;
  title: string;
  content: string;
}

export type TextShareOutcome = 'shared' | 'copied' | 'canceled';

function safeName(title: string): string {
  return (title || '无标题笔记').replace(/[/\\:*?"<>|]/g, '-').slice(0, 60);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 无焦点 / 权限被拒：落回 execCommand
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export async function shareText(title: string, text: string): Promise<TextShareOutcome> {
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text });
      return 'shared';
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return 'canceled';
      // 不支持文本分享 / 系统拒绝：退回剪贴板
    }
  }
  return (await copyText(text)) ? 'copied' : 'canceled';
}

export async function copyNote(text: string): Promise<boolean> {
  return copyText(text);
}

export async function shareNoteFile(note: ShareNote, format: ShareFormat): Promise<DeliverResult> {
  if (format === 'md') {
    const blob = new Blob([note.content], { type: 'text/markdown;charset=utf-8' });
    return deliverFile(`${safeName(note.title)}.md`, blob, 'text/markdown');
  }
  if (format === 'html') {
    const out = await buildExportHtml(note);
    const blob = new Blob([out.html], { type: 'text/html;charset=utf-8' });
    return deliverFile(`${safeName(note.title)}.html`, blob, 'text/html');
  }
  const { buildDocxFile } = await import('./export-docx');
  const file = await buildDocxFile(note);
  return deliverFile(
    `${safeName(note.title)}.docx`,
    file.blob,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
}
