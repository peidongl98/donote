/**
 * 稳定笔记 UUID → 当前相对路径的全局反查表（供同步的 decodeId 使用）。
 *
 * 路由 / 双链优先使用 frontmatter 里的稳定 UUID；文件夹、回收站等没有 UUID 的
 * 标识仍用路径 base64url，decodeId 两者都认。缓存层每次索引变化重建这张表。
 */
const uuidToRel = new Map<string, string>();

export function registerNoteIds(map: Record<string, string>): void {
  uuidToRel.clear();
  for (const [id, rel] of Object.entries(map)) {
    if (id && rel) uuidToRel.set(id, rel);
  }
}

export function relOfNoteId(id: string): string | null {
  return uuidToRel.get(id) ?? null;
}
