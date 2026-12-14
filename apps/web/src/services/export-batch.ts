/**
 * 批量导出：多选笔记 → 逐篇生成指定格式 → 打成一个 ZIP。
 *
 * PDF 不在这一层：它走系统打印对话框，无法静默产出文件，只保留在单篇导出里。
 * 这里只处理能拿到字节的两种 —— HTML（字符串）与 Word（docx Blob）。
 *
 * 图片在 buildExportHtml / buildDocxFile 里已经内嵌成 base64，ZIP 里的每个文件
 * 都是自包含的，脱离同步目录也能打开。
 */
import { zipSync, strToU8 } from 'fflate';
import { notesApi, decodeId } from '@/storage/notes';
import { buildExportHtml, type ExportNote } from './export-html';

export type BatchExportFormat = 'html' | 'docx';

export interface BatchExportResult {
  blob: Blob;
  /** 成功打进包里的篇数 */
  count: number;
  /** 没读到的图片总数（保留原引用 / Word 跳过） */
  missed: number;
  /** 读取或生成失败的笔记标题 */
  failed: string[];
}

/** 文件名非法字符换成下划线，避免 zip 里出现路径分隔符 */
function safeName(title: string): string {
  const cleaned = (title || '无标题笔记').replace(/[\\/:*?"<>|]/g, '_').trim();
  return cleaned || '无标题笔记';
}

/**
 * 同一包里遇到同名标题时加序号后缀，保证条目不重名 ——
 * ZIP 里两个同名文件在多数解压工具里会被静默覆盖，用户以为少导了一篇。
 */
function uniqueName(base: string, used: Set<string>): string {
  const ext = base.slice(base.lastIndexOf('.'));
  const stem = base.slice(0, base.lastIndexOf('.'));
  let name = base;
  let n = 2;
  while (used.has(name)) {
    name = `${stem}_${n++}${ext}`;
  }
  used.add(name);
  return name;
}

export async function exportNotesToZip(
  ids: string[],
  format: BatchExportFormat,
  labelOf: (id: string) => string,
  onProgress?: (done: number, total: number) => void,
): Promise<BatchExportResult> {
  const ext = format === 'html' ? 'html' : 'docx';
  const files: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  const failed: string[] = [];
  let missed = 0;
  let count = 0;

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const title = labelOf(id) || '无标题笔记';
    try {
      const full = await notesApi.get(id);
      const note: ExportNote = {
        path: decodeId(id),
        title: full.note.title || title,
        content: full.note.content,
      };
      let bytes: Uint8Array;
      let fileMissed: number;
      if (format === 'html') {
        const result = await buildExportHtml(note);
        bytes = strToU8(result.html);
        fileMissed = result.missed;
      } else {
        const { buildDocxFile } = await import('./export-docx');
        const result = await buildDocxFile(note);
        bytes = new Uint8Array(await result.blob.arrayBuffer());
        fileMissed = result.missed;
      }
      files[uniqueName(`${safeName(note.title)}.${ext}`, used)] = bytes;
      missed += fileMissed;
      count++;
    } catch {
      failed.push(title);
    }
    onProgress?.(i + 1, ids.length);
  }

  if (!count) throw new Error('没有笔记导出成功');

  const zipped = zipSync(files, { level: 6 });
  return {
    blob: new Blob([zipped as BlobPart], { type: 'application/zip' }),
    count,
    missed,
    failed,
  };
}

/** 包名带日期，形如 DoNote-2026-12-09.zip */
export function zipFileName(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `DoNote-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.zip`;
}
