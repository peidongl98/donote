/**
 * 编辑页保存前的正文三路合并（走 utils/merge3，与数据层同一套「空行分段独立改动」规则）。
 *
 * merge3 吃的是落盘全文（frontmatter + 正文）；这里包一层固定 frontmatter 只合并正文：
 * 标题 / 标签等元信息由数据层与调用方各自处理，避免把标题差异误判成正文冲突。
 * 用途：后台已把「另一端改的 B 段」自动合并进本地副本后，编辑器里还是旧的本地文本；
 * 若下一次保存直接整篇 update，会把已合并进来的 B 段盖掉 —— 保存前用
 * (我们编辑所基于的基线, 编辑器当前文本, 最新本地副本) 三路合并一次，合得上就发合并版。
 */
import { merge3 } from '@/utils/merge3';

function wrap(body: string): string {
  return ['---', 'title: "__merge__"', 'created: 1', 'updated: 1', 'tags: []', '---', body].join('\n');
}

function unwrap(raw: string): string {
  const lines = raw.split('\n');
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    if (end > 0) return lines.slice(end + 1).join('\n');
  }
  return raw;
}

/**
 * 尾随换行差异（编辑器序列化常带末尾 \n，旧文件 / API 写入可能不带）会变成一个相邻 hunk，
 * 把「各自改不同段落」误判成冲突：合并前统一去掉末尾换行，合并后沿用 local 的尾随换行风格。
 */
function stripTail(text: string): string {
  return text.replace(/\n+$/g, '');
}

export function mergeNoteContent(
  base: string,
  local: string,
  remote: string,
): { clean: true; text: string } | { clean: false } {
  try {
    const tail = /\n+$/.exec(local)?.[0] ?? '';
    const res = merge3(wrap(stripTail(base)), wrap(stripTail(local)), wrap(stripTail(remote)));
    if (!res.clean) return { clean: false };
    return { clean: true, text: unwrap(res.text) + tail };
  } catch {
    return { clean: false };
  }
}
