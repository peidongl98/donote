/**
 * 移动端「移动到…」统一目标树与执行/撤销。
 *
 * 目标树与文件夹 Tab 同一模型：根目录 → 纯文件夹 / 笔记 → 子项，缩进体现层级；
 * 可移入文件夹或任意笔记下（数据层负责把普通笔记静默升级为 nestable 形态并返回新 id）。
 */
import type { FolderDTO, NoteSummaryDTO } from '@donote/shared';
import { foldersApi, notesApi } from '@/storage/notes';
import type { SheetItem } from './MSheet.vue';
import { messageOf, toastUndo } from './undo';

export interface MoveItem {
  kind: 'note' | 'folder';
  id: string;
  title: string;
  originKey: string;
}

export interface MoveResult {
  moved: MoveItem[];
  count: number;
  parentUpgrades: Array<{ oldId: string; newId: string; upgraded: boolean }>;
}

const isFolderRow = (f: FolderDTO): boolean => !f.page_id;

export function parentKeyOfFolder(f: FolderDTO): string {
  if (f.parent_note_id) return `n:${f.parent_note_id}`;
  if (f.parent_id) return `f:${f.parent_id}`;
  return '__root__';
}

export function parentKeyOfNote(n: NoteSummaryDTO): string {
  if (n.parent_note_id) return `n:${n.parent_note_id}`;
  if (n.folder_id) return `f:${n.folder_id}`;
  return '__root__';
}

export function moveItemOfFolder(f: FolderDTO): MoveItem {
  return { kind: 'folder', id: f.id, title: f.name, originKey: parentKeyOfFolder(f) };
}

export function moveItemOfNote(n: NoteSummaryDTO): MoveItem {
  return { kind: 'note', id: n.id, title: n.title || '无标题笔记', originKey: parentKeyOfNote(n) };
}

/** 目标树（含根 / 纯文件夹 / 笔记），排除被移动项自己与子孙，当前位置置灰打勾 */
export function buildMoveTargets(
  folders: FolderDTO[],
  notes: NoteSummaryDTO[],
  opts: { move?: MoveItem[]; currentKey?: string } = {},
): SheetItem[] {
  const excludeFolders = new Set((opts.move ?? []).filter((m) => m.kind === 'folder').map((m) => m.id));
  const excludeNotes = new Set((opts.move ?? []).filter((m) => m.kind === 'note').map((m) => m.id));

  const childrenFolders = new Map<string, FolderDTO[]>();
  for (const f of folders) {
    if (!isFolderRow(f)) continue;
    const key = parentKeyOfFolder(f);
    const list = childrenFolders.get(key) ?? [];
    list.push(f);
    childrenFolders.set(key, list);
  }
  const childrenNotes = new Map<string, NoteSummaryDTO[]>();
  for (const n of notes) {
    const key = parentKeyOfNote(n);
    const list = childrenNotes.get(key) ?? [];
    list.push(n);
    childrenNotes.set(key, list);
  }
  for (const list of childrenFolders.values()) list.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  for (const list of childrenNotes.values()) list.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));

  const rows: SheetItem[] = [
    {
      key: '__root__',
      label: '根目录',
      icon: 'folder',
      depth: 0,
      current: opts.currentKey === '__root__',
      disabled: opts.currentKey === '__root__',
      note: opts.currentKey === '__root__' ? '当前' : undefined,
    },
  ];
  const seen = new Set<string>();
  const walk = (parentKey: string, depth: number): void => {
    if (depth > 12) return;
    for (const f of childrenFolders.get(parentKey) ?? []) {
      if (excludeFolders.has(f.id)) continue;
      const key = `f:${f.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const current = opts.currentKey === key;
      rows.push({
        key,
        label: f.name,
        icon: 'folder',
        depth,
        current,
        disabled: current,
        note: current ? '当前' : undefined,
      });
      walk(key, depth + 1);
    }
    for (const n of childrenNotes.get(parentKey) ?? []) {
      if (excludeNotes.has(n.id)) continue;
      const key = `n:${n.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const current = opts.currentKey === key;
      rows.push({
        key,
        label: n.title || '无标题笔记',
        icon: 'note',
        depth,
        current,
        disabled: current,
        note: current ? '当前' : undefined,
      });
      walk(key, depth + 1);
    }
  };
  walk('__root__', 1);
  return rows;
}

/** 拉一份全量树并生成目标行 */
export async function loadMoveTargets(move: MoveItem[]): Promise<SheetItem[]> {
  const [folderRes, noteRes] = await Promise.all([
    foldersApi.list(),
    notesApi.list({ limit: 100_000 }),
  ]);
  const parents = new Set(move.map((m) => m.originKey));
  const currentKey = parents.size === 1 ? [...parents][0] : undefined;
  return buildMoveTargets(folderRes.items, noteRes.items, { move, currentKey });
}

async function moveOne(
  kind: 'note' | 'folder',
  id: string,
  targetKey: string,
): Promise<{ id: string; parentUpgrade?: { oldId: string; newId: string; upgraded: boolean } }> {
  if (kind === 'note') {
    if (targetKey.startsWith('n:')) {
      const targetId = targetKey.slice(2);
      const res = await notesApi.moveIntoNote(id, targetId);
      return {
        id: res.noteId,
        parentUpgrade: {
          oldId: targetId,
          newId: res.parent.id,
          upgraded: res.parent.upgraded,
        },
      };
    }
    const folderId = targetKey === '__root__' ? null : targetKey.replace(/^f:/, '');
    const res = await notesApi.update(id, { folder_id: folderId });
    return { id: res.note.id };
  }
  if (targetKey.startsWith('n:')) {
    const targetId = targetKey.slice(2);
    const res = await foldersApi.moveIntoNote(id, targetId);
    return {
      id: res.folder.id,
      parentUpgrade: {
        oldId: targetId,
        newId: res.parent.id,
        upgraded: res.parent.upgraded,
      },
    };
  }
  const folderId = targetKey === '__root__' ? null : targetKey.replace(/^f:/, '');
  const res = await foldersApi.move(id, folderId);
  return { id: res.folder.id };
}

/**
 * 移动若干项到目标容器，成功后给可撤销 toast。
 * `onParentUpgraded` 用于目标笔记从单文件升级成页面形态时，调用方同步当前打开的容器 id。
 */
export async function moveItemsWithUndo(
  items: MoveItem[],
  targetKey: string,
  onParentUpgraded?: (oldId: string, newId: string) => void,
): Promise<MoveResult> {
  const moved: MoveItem[] = [];
  const parentUpgrades: MoveResult['parentUpgrades'] = [];
  const applyUpgrade = (up?: { oldId: string; newId: string; upgraded: boolean }): void => {
    if (!up?.upgraded || up.oldId === up.newId) return;
    parentUpgrades.push(up);
    onParentUpgraded?.(up.oldId, up.newId);
  };
  try {
    for (const item of items) {
      if (item.originKey === targetKey) continue;
      const res = await moveOne(item.kind, item.id, targetKey);
      moved.push({ ...item, id: res.id });
      applyUpgrade(res.parentUpgrade);
    }
  } catch (err) {
    // 中途失败：尽量把已经搬走的放回原位，避免半截状态
    for (const rec of [...moved].reverse()) {
      try {
        await moveOne(rec.kind, rec.id, rec.originKey);
      } catch {
        /* 回滚尽力而为 */
      }
    }
    throw err;
  }
  if (!moved.length) return { moved, count: 0, parentUpgrades };
  toastUndo(`已移动 ${moved.length} 项`, async () => {
    let restored = 0;
    let lastError: unknown = null;
    for (const rec of [...moved].reverse()) {
      try {
        const res = await moveOne(rec.kind, rec.id, rec.originKey);
        rec.id = res.id;
        restored += 1;
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError && restored === 0) throw lastError;
    if (lastError) throw new Error(`已还原 ${restored} 项，其余失败`);
  });
  return { moved, count: moved.length, parentUpgrades };
}

export function moveErrorToast(ui: { toast: (msg: string, ms?: number) => void }, err: unknown): void {
  ui.toast(`移动失败：${messageOf(err, '请稍后重试')}`, 3200);
}
