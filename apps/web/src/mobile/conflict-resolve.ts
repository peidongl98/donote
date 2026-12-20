/**
 * 处理冲突快照（移动端）：走 eng-nav 共享适配层 `resolveConflictWithId`，拿到数据层返回的新 id。
 *
 * `adopt-remote` 会 `notesApi.update(旧 rel, { title: 对方标题, content: 对方正文 })`：
 * 对方标题与本地不同时文件会改名、note id 跟着变，数据层把新 id 作为返回值给出
 *（同标题时等于原 id）；`keep-local` / `dismiss` 返回 undefined。
 * 共享适配层的 `resolveConflict`（boolean）保持给旧调用方，`resolveConflictWithId` 透传新 id。
 */
import { resolveConflictWithId, type ConflictResolveAction } from '@/services/conflicts';

export interface ConflictResolveOutcome {
  /** 处理成功（失败时抛错，由调用方 toast） */
  ok: true;
  /** 仅在 adopt-remote 时给出：解决后这篇笔记的 id（可能因改名而变化） */
  noteId?: string;
}

export async function resolveConflictDetailed(
  id: string,
  action: ConflictResolveAction,
): Promise<ConflictResolveOutcome> {
  const nextId = await resolveConflictWithId(id, action);
  return { ok: true, noteId: nextId };
}
