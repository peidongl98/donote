/**
 * 桌面端「移动笔记 / 文件夹」的统一入口（0.4.28）。
 *
 * 目标三种：根（id=null）、纯文件夹（kind='folder'）、某篇笔记下（kind='note'）。
 * 移入笔记走数据层 `notesApi.moveIntoNote` / `foldersApi.moveIntoNote`（eng-core 提供），
 * 目标普通笔记首次接子项会被静默升级（id 变化），返回里把新的目标 id / 是否升级带出来，
 * 调用方据此同步当前路由并刷新。
 */
import { foldersApi, notesApi } from '@/storage/notes';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';

export type MoveTargetKind = 'root' | 'folder' | 'note';

export interface MoveTarget {
  kind: MoveTargetKind;
  /** 根为 null */
  id: string | null;
  label?: string;
}

/** 一项内容原来在哪（撤销用）：根 / 文件夹 / 父笔记 */
export interface MoveOrigin {
  kind: MoveTargetKind;
  id: string | null;
}

export interface MoveOutcome {
  /** 移动后源条目的 id（路径变了 id 也会变） */
  id: string;
  /** 目标笔记若被静默升级，这里给新的目标 id */
  targetId: string | null;
  targetUpgraded: boolean;
}

interface MoveIntoResult {
  noteId?: string;
  note?: { id?: string };
  folder?: { id?: string };
  parent?: { id?: string; upgraded?: boolean };
}

function moveIntoFn(api: object, name: 'moveIntoNote'): ((id: string, targetId: string) => Promise<MoveIntoResult>) | null {
  const fn = (api as Record<string, unknown>)[name];
  return typeof fn === 'function' ? (fn as (id: string, targetId: string) => Promise<MoveIntoResult>).bind(api) : null;
}

function targetOf(target: MoveTarget): MoveTargetKind {
  return target.kind;
}

/** 移动一篇笔记到 根 / 文件夹 / 笔记下 */
export async function moveNote(noteId: string, target: MoveTarget): Promise<MoveOutcome> {
  if (target.kind === 'note' && target.id) {
    const fn = moveIntoFn(notesApi, 'moveIntoNote');
    if (!fn) throw new Error('当前版本暂不支持移入笔记');
    const res = await fn(noteId, target.id);
    return {
      id: res?.noteId ?? res?.note?.id ?? noteId,
      targetId: res?.parent?.id ?? target.id,
      targetUpgraded: Boolean(res?.parent?.upgraded),
    };
  }
  const folderId = target.kind === 'folder' ? target.id : null;
  const res = await notesApi.update(noteId, { folder_id: folderId });
  return { id: res.note.id, targetId: folderId, targetUpgraded: false };
}

/** 移动一个文件夹到 根 / 文件夹 / 笔记下 */
export async function moveFolder(folderId: string, target: MoveTarget): Promise<MoveOutcome> {
  if (target.kind === 'note' && target.id) {
    const fn = moveIntoFn(foldersApi, 'moveIntoNote');
    if (!fn) throw new Error('当前版本暂不支持移入笔记');
    const res = await fn(folderId, target.id);
    return {
      id: res?.folder?.id ?? folderId,
      targetId: res?.parent?.id ?? target.id,
      targetUpgraded: Boolean(res?.parent?.upgraded),
    };
  }
  const parentId = target.kind === 'folder' ? target.id : null;
  const res = await foldersApi.move(folderId, parentId);
  return { id: res.folder.id, targetId: parentId, targetUpgraded: false };
}

/** 把一次移动按原路移回去（撤销） */
export async function moveBack(
  kind: 'note' | 'folder',
  currentId: string,
  origin: MoveOrigin,
): Promise<MoveOutcome> {
  const target: MoveTarget = { kind: origin.kind, id: origin.id };
  return kind === 'note' ? moveNote(currentId, target) : moveFolder(currentId, target);
}

/** 带「撤销」的 5s toast：成功后执行 run，并刷新数据版本；失败提示原因 */
export function toastWithUndo(message: string, run: () => Promise<unknown> | unknown, after?: () => void): void {
  const ui = useUiStore();
  const sync = useSyncStore();
  ui.toast(message, 5000, {
    label: '撤销',
    run: () => {
      void (async () => {
        try {
          await run();
          sync.bumpData();
          ui.toast('已撤销', 2200);
          after?.();
        } catch (err) {
          const reason = err instanceof Error ? err.message : '';
          ui.toast(reason ? `撤销失败：${reason}` : '撤销失败', 3600);
        }
      })();
    },
  });
}

export { targetOf };
