/**
 * 标题归一与 `[[标题]]` 查表 —— 编辑器 / 读出视图 / 数据层共用同一套口径。
 *
 * 笔记的显示标题就是文件名（页面是目录名）：落盘时标题里的非法文件名字符会被替换、
 * 连续空白被压成一个空格、过长被截断。以前 frontmatter 里的 `title` 存的是用户输入的原名，
 * 于是同一篇笔记在列表里叫「A-B 测试」、打开后输入框叫「A/B 测试」、`[[A/B 测试]]`
 * 却查不到（索引的键是文件名）—— 点红链又会按原名建出一篇新笔记，重名越堆越多。
 * 所以现在标题一律以落盘名字为准，这里再留一个查表兜底：
 * 旧链接里若还写着未归一的原名，按归一后的名字也能找到同一篇笔记。
 */

/** 文件名里不能出现的字符换掉；给用户看的标题不受影响 */
export function sanitizeTitle(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f]/g, ' ')
    .replace(/[/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 60)
    .trim();
  return cleaned || '未命名';
}

/**
 * 标题 → 笔记 id。
 *
 * 先按原名精确查（绝大多数情况一次命中）；查不到再把名字按文件名规则归一后查一次 ——
 * 兼容正文里按「未归一的原标题」写的旧链接，避免它们被误判成目标不存在。
 */
export function lookupTitle(index: Record<string, string>, raw: string): string | null {
  const name = raw.trim();
  if (!name) return null;
  if (index[name]) return index[name];
  const key = sanitizeTitle(name);
  return key !== name && index[key] ? index[key] : null;
}
