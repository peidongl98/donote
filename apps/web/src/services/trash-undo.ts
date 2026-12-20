/**
 * 删除入回收站后的撤销：按原路径找到最新一条回收站条目并整条恢复。
 * 删除可能是异步乐观任务，撤销按钮在任务成功后才会出现，所以这里拿到的是已完成的结果。
 */
import { listTrashEntries, restoreTrashEntry } from '@/storage/notes';

export async function restoreDeletedPaths(paths: string[]): Promise<number> {
  const wanted = new Set(paths);
  const entries = await listTrashEntries();
  let restored = 0;
  for (const entry of entries) {
    if (!wanted.has(entry.origin)) continue;
    await restoreTrashEntry(entry);
    restored += 1;
  }
  if (!restored) throw new Error('回收站里没找到可恢复的条目');
  return restored;
}
