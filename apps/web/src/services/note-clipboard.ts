/**
 * 桌面端「笔记剪贴板」：列表多选态的 Ctrl/⌘ + C / X / V。
 *
 * 与系统剪贴板并行：
 * - 内存 + localStorage 存一份结构化载荷（刷新 / 多标签页仍可用）；
 * - 同时尽力写系统剪贴板文本与自定义 MIME `application/x-donote-notes+json`（失败不影响应用内粘贴）。
 *
 * 复制粘贴（C → V）在目标文件夹创建副本：标题自动补「副本」/「副本 2」，
 * 附件目录与正文里的引用一起搬过去；剪切粘贴（X → V）直接把原笔记 `folder_id` 改到目标位置。
 */
import { decodeId, notesApi } from '@/storage/notes';
import { getStorage } from '@/services/storage';
import {
  assetsDirName,
  listAttachments,
  rewriteAssetRefs,
  uploadAttachment,
} from '@/services/attachments';
import { useSyncStore } from '@/stores/sync';

export const NOTE_CLIPBOARD_MIME = 'application/x-donote-notes+json';
const STORAGE_KEY = 'donote.notes-clipboard';

export interface ClipboardNote {
  id: string;
  title: string;
}

export interface NotesClipboardPayload {
  v: 1;
  mode: 'copy' | 'cut';
  items: ClipboardNote[];
  at: number;
}

let memory: NotesClipboardPayload | null = null;

function validPayload(raw: unknown): NotesClipboardPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<NotesClipboardPayload>;
  if (p.v !== 1 || (p.mode !== 'copy' && p.mode !== 'cut') || !Array.isArray(p.items)) return null;
  const items = p.items.filter(
    (item): item is ClipboardNote =>
      Boolean(item) && typeof item.id === 'string' && typeof item.title === 'string',
  );
  if (!items.length) return null;
  return { v: 1, mode: p.mode, items, at: typeof p.at === 'number' ? p.at : Date.now() };
}

export function readNotesClipboard(): NotesClipboardPayload | null {
  if (memory) return memory;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = validPayload(JSON.parse(raw));
      if (parsed) {
        memory = parsed;
        return parsed;
      }
    }
  } catch {
    /* 无痕 / 坏数据：当作没有 */
  }
  return null;
}

export function clearNotesClipboard(): void {
  memory = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* 同上 */
  }
}

function clipboardText(payload: NotesClipboardPayload): string {
  const head = `DoNote 笔记（${payload.mode === 'copy' ? '复制' : '剪切'} ${payload.items.length} 篇）`;
  return [head, ...payload.items.map((item) => item.title)].join('\n');
}

async function writeSystemClipboard(payload: NotesClipboardPayload): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) return;
  const text = clipboardText(payload);
  // 优先同时写自定义 MIME；浏览器不支持 / 拒绝（无用户手势等）再退回纯文本
  try {
    if (typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
      const json = new Blob([JSON.stringify(payload)], { type: NOTE_CLIPBOARD_MIME });
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          [NOTE_CLIPBOARD_MIME]: json,
        }),
      ]);
      return;
    }
  } catch {
    /* 自定义 MIME 不被支持：退回文本 */
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* 没有剪贴板权限也不影响应用内载荷 */
  }
}

export async function writeNotesClipboard(
  mode: 'copy' | 'cut',
  ids: string[],
): Promise<NotesClipboardPayload> {
  const items: ClipboardNote[] = [];
  for (const id of ids) {
    const res = await notesApi.get(id);
    items.push({ id, title: res.note.title });
  }
  if (!items.length) throw new Error('没有可复制的笔记');
  const payload: NotesClipboardPayload = { v: 1, mode, items, at: Date.now() };
  memory = payload;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* 写不进去仍有内存副本 */
  }
  await writeSystemClipboard(payload);
  return payload;
}

function copyTitle(base: string, taken: Set<string>): string {
  const clean = base.trim() || '无标题笔记';
  const first = `${clean} 副本`;
  if (!taken.has(first)) return first;
  let n = 2;
  while (taken.has(`${clean} 副本 ${n}`)) n += 1;
  return `${clean} 副本 ${n}`;
}

/** 复制附件到新笔记的 `.assets` 目录，并把正文引用从旧目录名改到新目录名 */
async function copyAttachments(
  sourceId: string,
  newId: string,
  content: string,
): Promise<string> {
  const oldPath = decodeId(sourceId);
  const newPath = decodeId(newId);
  const attachments = await listAttachments(oldPath);
  if (!attachments.length) return content;
  for (const attachment of attachments) {
    const bytes = await getStorage().readBytes(attachment.path);
    await uploadAttachment(newPath, attachment.name, bytes);
  }
  return rewriteAssetRefs(content, assetsDirName(oldPath), assetsDirName(newPath));
}

export interface PasteResult {
  mode: 'copy' | 'cut' | '';
  ok: number;
  failed: number;
}

/**
 * 把剪贴板里的笔记粘贴到目标文件夹（`null` = 根目录）。
 * 剪切 = 移动（成功后清空剪贴板）；复制 = 在当前文件夹创建副本（剪贴板保留，可连续粘贴）。
 */
export async function pasteNotesToFolder(targetFolderId: string | null): Promise<PasteResult> {
  const payload = readNotesClipboard();
  if (!payload) return { mode: '', ok: 0, failed: 0 };
  let ok = 0;
  let failed = 0;
  const sync = useSyncStore();

  if (payload.mode === 'cut') {
    for (const item of payload.items) {
      try {
        await notesApi.update(item.id, { folder_id: targetFolderId });
        ok += 1;
      } catch {
        failed += 1;
      }
    }
    if (ok > 0) {
      clearNotesClipboard();
      sync.bumpData();
    }
    return { mode: 'cut', ok, failed };
  }

  // 复制：目标文件夹已有标题集合（含所有笔记，保守避开重名）
  const taken = new Set<string>();
  try {
    const all = await notesApi.list({ limit: 100000 });
    for (const row of all.items) taken.add(row.title);
  } catch {
    /* 列表拿不到就依赖 notesApi.create 自己的查重 */
  }

  for (const item of payload.items) {
    try {
      const source = await notesApi.get(item.id);
      const title = copyTitle(source.note.title, taken);
      const created = await notesApi.create({
        title,
        content: source.note.content,
        folder_id: targetFolderId,
      });
      taken.add(created.note.title);
      const rewritten = await copyAttachments(item.id, created.note.id, source.note.content);
      if (rewritten !== source.note.content) {
        await notesApi.update(created.note.id, { content: rewritten });
      }
      ok += 1;
    } catch {
      failed += 1;
    }
  }
  if (ok > 0) sync.bumpData();
  return { mode: 'copy', ok, failed };
}

/** 给剪贴板粘贴的提示语（复用于全局快捷键） */
export function pasteSummary(result: PasteResult): string {
  if (!result.mode || !result.ok) return '';
  const verb = result.mode === 'cut' ? '已移动' : '已粘贴';
  const unit = result.mode === 'cut' ? ' 篇' : ' 篇副本';
  const fail = result.failed ? `，${result.failed} 篇失败` : '';
  return `${verb} ${result.ok}${unit}${fail}`;
}
