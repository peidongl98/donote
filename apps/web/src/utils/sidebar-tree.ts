/**
 * 侧栏树形导航的纯计算部分（0.4.27 统一模型：纯文件夹 + 可嵌套笔记）。
 *
 * 数据层给的是两份扁平清单：
 * - `FolderDTO[]`：纯文件夹 `page_id == null`；旧页面目录仍带着 `page_id`，但它由对应笔记代表，不在树上当文件夹行。
 * - `NoteSummaryDTO[]`：每篇笔记（含旧页面笔记）；`parent_note_id` 指向父笔记，否则 `folder_id` 指向所在纯文件夹。
 *
 * 分组规则：
 * - 根：纯文件夹（无 parent_id / parent_note_id / page_id）+ 根笔记（无 parent_note_id / folder_id）
 * - 纯文件夹 F：子文件夹（parent_id=F 且无 parent_note_id）+ 笔记（folder_id=F 且无 parent_note_id）
 * - 笔记 N：子文件夹（parent_note_id=N）+ 子笔记（parent_note_id=N）
 *
 * 同层先文件夹后笔记，各按中文名称序；笔记有子项时可像文件夹一样展开。
 */
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';

export interface SidebarFolderRow {
  kind: 'folder';
  depth: number;
  folder: FolderDTO;
  hasChildren: boolean;
  expanded: boolean;
}

export interface SidebarNoteRow {
  kind: 'note';
  depth: number;
  note: NoteSummaryDTO;
  hasChildren: boolean;
  expanded: boolean;
}

export type SidebarRow = SidebarFolderRow | SidebarNoteRow;

/** 展开态键：文件夹沿用 id（兼容旧 localStorage），笔记用 `n:<id>` */
export function sidebarNoteKey(id: string): string {
  return `n:${id}`;
}

/** 顶层用的桶键。base64url 编出来的 id 不会是空串，不会撞 */
const ROOT = '';

function bucket<T>(items: T[], keyOf: (item: T) => string | null): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item) ?? ROOT;
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  }
  return map;
}

function byName<T>(items: T[], nameOf: (item: T) => string): T[] {
  return [...items].sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'zh'));
}

export function buildSidebarRows(
  folders: FolderDTO[],
  notes: NoteSummaryDTO[],
  expanded: ReadonlySet<string>,
): SidebarRow[] {
  // 旧页面目录（page_id 非空）由对应笔记行代表，不作为文件夹节点出现
  const pureFolders = folders.filter((folder) => folder.page_id == null);
  const foldersByParent = bucket(
    pureFolders.filter((folder) => !folder.parent_note_id),
    (folder) => folder.parent_id,
  );
  const foldersByNote = bucket(
    pureFolders.filter((folder) => Boolean(folder.parent_note_id)),
    (folder) => folder.parent_note_id ?? null,
  );
  const notesByParentNote = bucket(
    notes.filter((note) => Boolean(note.parent_note_id)),
    (note) => note.parent_note_id ?? null,
  );
  const notesByFolder = bucket(
    notes.filter((note) => !note.parent_note_id),
    (note) => note.folder_id,
  );

  const rows: SidebarRow[] = [];
  const emittedFolders = new Set<string>();
  const emittedNotes = new Set<string>();

  const emitNote = (note: NoteSummaryDTO, depth: number): void => {
    if (emittedNotes.has(note.id)) return;
    emittedNotes.add(note.id);
    const childFolders = foldersByNote.get(note.id) ?? [];
    const childNotes = notesByParentNote.get(note.id) ?? [];
    const declared = (note.child_note_count ?? 0) + (note.child_folder_count ?? 0);
    const hasChildren = childFolders.length + childNotes.length > 0 || declared > 0;
    const key = sidebarNoteKey(note.id);
    const open = expanded.has(key);
    rows.push({ kind: 'note', depth, note, hasChildren, expanded: open });
    if (!open) return;
    for (const folder of byName(childFolders, (item) => item.name)) emitFolder(folder, depth + 1);
    for (const child of byName(childNotes, (item) => item.title)) emitNote(child, depth + 1);
  };

  const emitFolder = (folder: FolderDTO, depth: number): void => {
    if (emittedFolders.has(folder.id)) return;
    emittedFolders.add(folder.id);
    const childFolders = foldersByParent.get(folder.id) ?? [];
    const childNotes = notesByFolder.get(folder.id) ?? [];
    const open = expanded.has(folder.id);
    rows.push({
      kind: 'folder',
      depth,
      folder,
      hasChildren: childFolders.length + childNotes.length > 0,
      expanded: open,
    });
    if (!open) return;
    for (const sub of byName(childFolders, (item) => item.name)) emitFolder(sub, depth + 1);
    for (const note of byName(childNotes, (item) => item.title)) emitNote(note, depth + 1);
  };

  for (const folder of byName(foldersByParent.get(ROOT) ?? [], (item) => item.name)) {
    emitFolder(folder, 0);
  }
  for (const note of byName(notesByFolder.get(ROOT) ?? [], (item) => item.title)) {
    emitNote(note, 0);
  }

  // 截断数据 / 孤儿兜底：父节点不在这份清单里的仍然显示在根层，别让它们消失
  const knownFolders = new Set(pureFolders.map((folder) => folder.id));
  const knownNotes = new Set(notes.map((note) => note.id));
  const orphanFolders = pureFolders.filter(
    (folder) =>
      !emittedFolders.has(folder.id) &&
      ((folder.parent_id && !knownFolders.has(folder.parent_id)) ||
        (folder.parent_note_id && !knownNotes.has(folder.parent_note_id))),
  );
  const orphanNotes = notes.filter(
    (note) =>
      !emittedNotes.has(note.id) &&
      ((note.parent_note_id && !knownNotes.has(note.parent_note_id)) ||
        (!note.parent_note_id && note.folder_id && !knownFolders.has(note.folder_id))),
  );
  for (const folder of byName(orphanFolders, (item) => item.name)) emitFolder(folder, 0);
  for (const note of byName(orphanNotes, (item) => item.title)) emitNote(note, 0);

  return rows;
}

export interface NodeRef {
  kind: 'folder' | 'note';
  id: string;
}

/**
 * 从当前笔记往上走到根的祖先节点（不含当前笔记自己），根在前、父在后。
 * 同时处理三种连接：笔记←parent_note_id、笔记←所在纯文件夹、文件夹←父文件夹/父笔记。
 */
export function ancestorTrail(
  folders: FolderDTO[],
  notes: NoteSummaryDTO[],
  noteId: string,
): NodeRef[] {
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const noteById = new Map(notes.map((note) => [note.id, note]));

  const parentOf = (ref: NodeRef): NodeRef | null => {
    if (ref.kind === 'note') {
      const note = noteById.get(ref.id);
      if (!note) return null;
      if (note.parent_note_id) return { kind: 'note', id: note.parent_note_id };
      if (!note.folder_id) return null;
      const folder = folderById.get(note.folder_id);
      if (!folder) return null;
      if (folder.page_id && folder.page_id !== note.id) return { kind: 'note', id: folder.page_id };
      if (!folder.page_id) return { kind: 'folder', id: folder.id };
      return null;
    }
    const folder = folderById.get(ref.id);
    if (!folder) return null;
    if (folder.parent_note_id) return { kind: 'note', id: folder.parent_note_id };
    if (!folder.parent_id) return null;
    const parent = folderById.get(folder.parent_id);
    if (!parent) return null;
    if (parent.page_id) return { kind: 'note', id: parent.page_id };
    return { kind: 'folder', id: parent.id };
  };

  const trail: NodeRef[] = [];
  const seen = new Set<string>([`note:${noteId}`]);
  let cur: NodeRef | null = { kind: 'note', id: noteId };
  for (let guard = 0; cur && guard < 64; guard += 1) {
    const next: NodeRef | null = parentOf(cur);
    if (!next) break;
    const key = `${next.kind}:${next.id}`;
    if (seen.has(key)) break;
    seen.add(key);
    trail.unshift(next);
    cur = next;
  }
  return trail;
}

/** 祖先节点的展开键（文件夹 id / 笔记 `n:<id>`），侧栏 revealCurrent 用 */
export function ancestorSidebarKeys(
  folders: FolderDTO[],
  notes: NoteSummaryDTO[],
  noteId: string,
): string[] {
  return ancestorTrail(folders, notes, noteId).map((ref) =>
    ref.kind === 'note' ? sidebarNoteKey(ref.id) : ref.id,
  );
}
