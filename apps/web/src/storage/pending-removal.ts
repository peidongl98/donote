/**
 * 乐观删除的占位表：记录「已经点了删除、后台还在处理」的路径。
 *
 * 只存**解码后的 rel 路径**（与 DTO 的 id 互为 encodeId / decodeId）。
 * 数据层所有列表（笔记、文件夹、详情子项、回收站、标题索引）读取时把它过滤掉，
 * 于是点下删除的瞬间条目就从界面消失，不必等网盘那串读改写请求走完。
 * 真正删完（或失败）后由 `services/optimistic` 摘掉标记并触发一次重载。
 */

/** 路径 → 是否整棵子树（删文件夹：目录里的笔记与子目录一并算「正在删」） */
const pending = new Map<string, boolean>();

export function markRemoval(path: string, tree = false): void {
  pending.set(path, tree || pending.get(path) === true);
}

export function clearRemoval(path: string): void {
  pending.delete(path);
}

/** 这条路径是否正在后台删除：本身被标，或其某个祖先目录是整棵删除 */
export function isRemoving(rel: string): boolean {
  if (!pending.size) return false;
  if (pending.has(rel)) return true;
  let at = rel.lastIndexOf('/');
  while (at > 0) {
    rel = rel.slice(0, at);
    if (pending.get(rel) === true) return true;
    at = rel.lastIndexOf('/');
  }
  return false;
}
