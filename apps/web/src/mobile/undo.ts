/**
 * 移动端「可撤销」操作公共层。
 *
 * - `toastUndo`：成功提示 + 5 秒内「撤销」按钮（全局 toast 的操作按钮由 App.vue 渲染）。
 * - `restoreByOrigin`：按原路径从回收站找回最近一条（删除的撤销）。
 * - `deleteWithUndo`：乐观隐藏 → 后台删除 → 成功给带撤销的 toast / 失败恢复并提示。
 */
import { DavError, listTrashEntries, restoreTrashEntry } from '@/storage/notes';
import { clearRemoval, markRemoval } from '@/storage/pending-removal';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';
import { haptic } from './haptic';

export function messageOf(err: unknown, fallback: string): string {
  if (err instanceof DavError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/** 成功 toast + 撤销按钮；撤销完成后刷新所有在屏列表 */
export function toastUndo(text: string, undo: () => Promise<void>, duration = 5200): void {
  const ui = useUiStore();
  const sync = useSyncStore();
  ui.toast(text, duration, {
    label: '撤销',
    run: () => {
      void (async () => {
        try {
          await undo();
          sync.bumpData();
          haptic(8);
          ui.toast('已撤销', 1800);
        } catch (err) {
          sync.bumpData();
          ui.toast(`撤销失败：${messageOf(err, '请稍后重试')}`, 3000);
        }
      })();
    },
  });
}

/** 恢复一条刚进回收站的内容（笔记与文件夹共用 entry.origin 原路径） */
export async function restoreByOrigin(rel: string): Promise<void> {
  const entries = await listTrashEntries();
  const hit = entries
    .filter((entry) => entry.origin === rel)
    .sort((a, b) => b.deletedAt - a.deletedAt)[0];
  if (!hit) throw new Error('回收站里已找不到这一项');
  await restoreTrashEntry(hit);
}

export async function restoreOrigins(rels: string[]): Promise<void> {
  let done = 0;
  let lastError: unknown = null;
  for (const rel of rels) {
    try {
      await restoreByOrigin(rel);
      done += 1;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError && done === 0) throw lastError;
  if (lastError) throw new Error(`已恢复 ${done} 项，其余失败`);
}

export interface DeleteWithUndoInput {
  /** 解码后的相对路径（markRemoval / origin 都用它） */
  paths: string[];
  tree?: boolean;
  run: () => Promise<unknown>;
  /** 成功文案，默认「已移入回收站」 */
  done?: string;
  /** 提供则 toast 带撤销（例如 restoreOrigins(paths)） */
  undo?: () => Promise<void>;
  fail?: string;
  /** 删除逻辑完成（无论成功失败）后的回调，例如关闭弹层 */
  after?: () => void;
}

/** 乐观删除 + 撤销 toast；后台完成后再对齐数据 */
export function deleteWithUndo(input: DeleteWithUndoInput): void {
  const sync = useSyncStore();
  const ui = useUiStore();
  for (const path of input.paths) markRemoval(path, input.tree);
  sync.bumpData();
  haptic(10);
  void (async () => {
    try {
      await input.run();
      if (input.undo) toastUndo(input.done ?? '已移入回收站', input.undo);
      else ui.toast(input.done ?? '已移入回收站', 2400);
    } catch (err) {
      const reason = err instanceof DavError ? err.message : '';
      const prefix = input.fail ?? '删除失败，条目已恢复';
      ui.toast(reason ? `${prefix}：${reason}` : prefix, 3600);
    } finally {
      for (const path of input.paths) clearRemoval(path);
      sync.bumpData();
      input.after?.();
    }
  })();
}
