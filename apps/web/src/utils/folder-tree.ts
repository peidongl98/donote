/**
 * 文件夹列表的两项纯计算：拉平成带层级的行、挑出能当目标的行。
 *
 * 「移动到…」的单条 UI（`FoldersView`）与批量移动（`BatchToolbar`）共用同一套规则 ——
 * 数据层 `foldersApi.move` 另有同样的拒绝逻辑，这里只是不把死路摆到用户面前。
 */
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { buildSidebarRows, sidebarNoteKey } from '@/utils/sidebar-tree';
import { decodeId } from '@/storage/notes';

export interface FolderRow {
  folder: FolderDTO;
  depth: number;
  /** 有没有直系子文件夹 —— 有才画折叠箭头，没有的用等宽占位保持名字对齐 */
  hasChildren: boolean;
}

/**
 * 按 parent_id 组树后再拉平，带缩进层级。
 *
 * 传 `expanded` 就只铺开其中已展开的那些层（「文件夹」页的折叠）；
 * 不传则是整棵树 —— 「移动到…」的候选清单要一次看全，不能跟着页面的折叠状态走。
 */
export function flattenFolders(folders: FolderDTO[], expanded?: ReadonlySet<string>): FolderRow[] {
  // 旧页面目录（page_id 非空）在统一模型里由笔记代表，不再当文件夹行/目标
  const pure = folders.filter((f) => f.page_id == null);
  const known = new Set(pure.map((f) => f.id));
  const byParent = new Map<string | null, FolderDTO[]>();
  for (const f of pure) {
    // 父目录是旧页面目录（不在纯文件夹集合里）时，按顶层展示，避免整棵消失
    const parent = f.parent_id && known.has(f.parent_id) ? f.parent_id : null;
    const list = byParent.get(parent) ?? [];
    list.push(f);
    byParent.set(parent, list);
  }
  const out: FolderRow[] = [];
  const emitted = new Set<string>();
  const walk = (parent: string | null, depth: number): void => {
    for (const f of byParent.get(parent) ?? []) {
      if (emitted.has(f.id)) continue;
      emitted.add(f.id);
      const children = byParent.get(f.id) ?? [];
      out.push({ folder: f, depth, hasChildren: children.length > 0 });
      if (!expanded || expanded.has(f.id)) walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/**
 * 排掉一组「自己」以及它们各自的整棵子树。
 * 单条移动传一个 id，批量移动传选中的全部 id —— 同一段逻辑。
 */
export function pickableFolders(folders: FolderDTO[], excludeIds: string[]): FolderRow[] {
  const banned = excludeIds.map(decodeId).filter(Boolean);
  if (!banned.length) return flattenFolders(folders);
  return flattenFolders(folders).filter(({ folder }) => {
    const path = decodeId(folder.id);
    return !banned.some((b) => path === b || path.startsWith(`${b}/`));
  });
}


export interface MoveTargetRow {
  kind: 'folder' | 'note';
  id: string;
  label: string;
  depth: number;
  folder?: FolderDTO;
  note?: NoteSummaryDTO;
}

/**
 * 「移动到…」/ 批量移动的目标树（0.4.28）：根 + 纯文件夹 + 笔记统一树。
 * 排除被移动的 id 以及它们的整棵子树（按 parent_note_id / parent_id / 路径前缀闭包）。
 */
export function flattenMoveTargets(
  folders: FolderDTO[],
  notes: NoteSummaryDTO[],
  excludeIds: string[] = [],
): MoveTargetRow[] {
  const folderById = new Map(folders.map((f) => [f.id, f]));
  const noteById = new Map(notes.map((n) => [n.id, n]));
  const bannedFolders = new Set<string>();
  const bannedNotes = new Set<string>();
  for (const id of excludeIds) {
    if (folderById.has(id)) bannedFolders.add(id);
    if (noteById.has(id)) bannedNotes.add(id);
  }
  const bannedPrefixes = [...bannedFolders]
    .map((id) => decodeId(id))
    .filter(Boolean)
    .map((path) => `${path}/`);

  let changed = true;
  while (changed) {
    changed = false;
    for (const folder of folders) {
      if (bannedFolders.has(folder.id) || folder.page_id != null) continue;
      const path = decodeId(folder.id);
      if (
        bannedPrefixes.some((prefix) => path.startsWith(prefix)) ||
        (folder.parent_note_id && bannedNotes.has(folder.parent_note_id)) ||
        (folder.parent_id && bannedFolders.has(folder.parent_id))
      ) {
        bannedFolders.add(folder.id);
        bannedPrefixes.push(`${path}/`);
        changed = true;
      }
    }
    for (const note of notes) {
      if (bannedNotes.has(note.id)) continue;
      const path = decodeId(note.id);
      if (
        bannedPrefixes.some((prefix) => path.startsWith(prefix)) ||
        (note.parent_note_id && bannedNotes.has(note.parent_note_id)) ||
        (note.folder_id && bannedFolders.has(note.folder_id))
      ) {
        bannedNotes.add(note.id);
        changed = true;
      }
    }
  }

  const allExpanded = new Set<string>();
  for (const folder of folders) if (folder.page_id == null) allExpanded.add(folder.id);
  for (const note of notes) allExpanded.add(sidebarNoteKey(note.id));
  const rows = buildSidebarRows(folders, notes, allExpanded);
  const out: MoveTargetRow[] = [];
  for (const row of rows) {
    if (row.kind === 'folder') {
      if (bannedFolders.has(row.folder.id) || row.folder.page_id != null) continue;
      out.push({ kind: 'folder', id: row.folder.id, label: row.folder.name, depth: row.depth, folder: row.folder });
    } else {
      if (bannedNotes.has(row.note.id)) continue;
      out.push({ kind: 'note', id: row.note.id, label: row.note.title, depth: row.depth, note: row.note });
    }
  }
  return out;
}
