/**
 * 冲突快照的桌面适配层（0.4.29）。
 *
 * 数据层（eng-core）：
 *   notesApi.conflicts(noteId?) -> ConflictSnapshotDTO[]
 *   notesApi.getConflict(id) -> ConflictSnapshotDTO
 *   notesApi.resolveConflict(id, 'adopt-remote' | 'keep-local' | 'dismiss')
 */
import { notesApi, type ConflictSnapshotDTO } from '@/storage/notes';

export type ConflictSnapshot = ConflictSnapshotDTO;
export type ConflictDetail = ConflictSnapshotDTO;
export type ConflictResolveAction = 'adopt-remote' | 'keep-local' | 'dismiss';

export async function listConflicts(noteId?: string): Promise<ConflictSnapshot[]> {
  try {
    const res = await notesApi.conflicts(noteId);
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function getConflict(id: string): Promise<ConflictDetail | null> {
  try {
    return (await notesApi.getConflict(id)) ?? null;
  } catch {
    return null;
  }
}

export async function resolveConflict(id: string, action: ConflictResolveAction): Promise<boolean> {
  await notesApi.resolveConflict(id, action);
  return true;
}

/**
 * 处理冲突并透传数据层返回的新笔记 id（0.4.29 追加）：
 * `adopt-remote` 时若对方标题与本地不同会改名换 id，返回新 id；keep-local / dismiss 返回 undefined。
 */
export async function resolveConflictWithId(
  id: string,
  action: ConflictResolveAction,
): Promise<string | undefined> {
  return notesApi.resolveConflict(id, action);
}
