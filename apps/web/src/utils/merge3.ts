/**
 * 笔记的三路合并（纯函数，不依赖任何模块 / 网络 / DOM）。
 *
 * 输入是落盘的完整 Markdown 文本（frontmatter + 正文）：
 *   base  上一次与云端一致时的版本（共同基线）
 *   ours  本地当前版本
 *   theirs 云端新版本
 *
 * 规则：
 *   - 任何一边完全没改（与 base 逐字相同）→ 直接取另一边；
 *   - frontmatter：title 仅一边改取改的一边、两边改成不同 → 冲突；tags 取并集；
 *     created 取最早、updated 取最晚；id / deleted_* 保守保留；
 *   - 正文按行做三路合并：两边改到重叠 / 相邻（之间没有空行隔开的同段）且结果不同 → 冲突；
 *     以空行分隔的独立段落各自修改可以自动合并。
 *
 * 能合就返回 { clean: true, text }（可直接落盘的完整文本）；合不了返回 { clean: false }，
 * 由调用方决定保留哪一版并另存快照 —— 这里不替用户挑版本、也不丢任何一边。
 */
export type Merge3Result = { clean: true; text: string } | { clean: false };

interface Doc {
  title: string;
  id?: string;
  created: number;
  updated: number;
  tags: string[];
  deleted_from?: string;
  deleted_at?: number;
  body: string;
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1);
  }
  return text;
}

function parseTags(value: string): string[] {
  const text = value.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!text.trim()) return [];
  return text
    .split(',')
    .map((tag) => unquote(tag))
    .filter(Boolean);
}

function toNumber(value: string | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseDoc(raw: string): Doc {
  const lines = raw.split(/\r?\n/);
  const fields = new Map<string, string>();
  let body = raw;

  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const at = line.indexOf(':');
        if (at <= 0) continue;
        fields.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
      }
      body = lines.slice(end + 1).join('\n');
    }
  }

  const deletedAtRaw = fields.get('deleted_at');
  return {
    title: fields.has('title') ? unquote(fields.get('title') as string) : '',
    id: fields.has('id') ? unquote(fields.get('id') as string) : undefined,
    created: toNumber(fields.get('created')),
    updated: toNumber(fields.get('updated')),
    tags: fields.has('tags') ? parseTags(fields.get('tags') as string) : [],
    deleted_from: fields.has('deleted_from') ? unquote(fields.get('deleted_from') as string) : undefined,
    deleted_at: deletedAtRaw ? toNumber(deletedAtRaw) || undefined : undefined,
    body,
  };
}

function serializeDoc(doc: Doc): string {
  const lines = ['---', `title: ${JSON.stringify(doc.title)}`];
  if (doc.id) lines.push(`id: ${JSON.stringify(doc.id)}`);
  lines.push(`created: ${doc.created}`, `updated: ${doc.updated}`, `tags: [${doc.tags.map((tag) => JSON.stringify(tag)).join(', ')}]`);
  if (doc.deleted_from) lines.push(`deleted_from: ${JSON.stringify(doc.deleted_from)}`);
  if (doc.deleted_at) lines.push(`deleted_at: ${doc.deleted_at}`);
  lines.push('---');
  return `${lines.join('\n')}\n${doc.body}`;
}

interface Hunk {
  /** 替换 base[start..end) */
  start: number;
  end: number;
  lines: string[];
}

/**
 * 以 base 为基准给 side 做行级 diff，得到若干「把 base[start..end) 换成 lines」的 hunk。
 * 超过 DP 上限（超大文档）返回 null，由调用方保守判冲突。
 */
function diffHunks(base: string[], side: string[]): Hunk[] | null {
  const n = base.length;
  const m = side.length;
  if (n * m > 4_000_000) return null;

  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = 1; i <= n; i += 1) {
    const baseLine = base[i - 1];
    const row = i * width;
    const prev = (i - 1) * width;
    for (let j = 1; j <= m; j += 1) {
      if (baseLine === side[j - 1]) {
        dp[row + j] = dp[prev + j - 1] + 1;
      } else {
        const up = dp[prev + j];
        const left = dp[row + j - 1];
        dp[row + j] = up >= left ? up : left;
      }
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (base[i - 1] === side[j - 1]) {
      pairs.push([i - 1, j - 1]);
      i -= 1;
      j -= 1;
    } else if (dp[(i - 1) * width + j] >= dp[i * width + j - 1]) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  pairs.reverse();

  const hunks: Hunk[] = [];
  let bi = 0;
  let si = 0;
  for (const [mb, ms] of pairs) {
    if (mb > bi || ms > si) hunks.push({ start: bi, end: mb, lines: side.slice(si, ms) });
    bi = mb + 1;
    si = ms + 1;
  }
  if (bi < n || si < m) hunks.push({ start: bi, end: n, lines: side.slice(si, m) });
  return hunks;
}

function sameHunk(a: Hunk, b: Hunk): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.lines.length === b.lines.length &&
    a.lines.every((line, index) => line === b.lines[index])
  );
}

/**
 * 两边的 hunk 能不能独立落盘。
 * 只有中间隔着**至少一个空行**（不同段落）才算独立；同一段里即使行不重叠也判冲突。
 */
function separatedByBlank(base: string[], left: Hunk, right: Hunk): boolean {
  if (left.end >= right.start) return false;
  return base.slice(left.end, right.start).some((line) => line.trim() === '');
}

function mergeBody(baseText: string, oursText: string, theirsText: string): string | null {
  if (oursText === theirsText) return oursText;
  if (oursText === baseText) return theirsText;
  if (theirsText === baseText) return oursText;

  const base = baseText.split('\n');
  const ours = oursText.split('\n');
  const theirs = theirsText.split('\n');
  const ah = diffHunks(base, ours);
  const bh = diffHunks(base, theirs);
  if (!ah || !bh) return null;

  const out: string[] = [];
  let cursor = 0;
  const emit = (hunk: Hunk): void => {
    for (let k = cursor; k < hunk.start; k += 1) out.push(base[k]);
    out.push(...hunk.lines);
    cursor = hunk.end;
  };

  let ia = 0;
  let ib = 0;
  while (ia < ah.length || ib < bh.length) {
    const a = ah[ia];
    const b = bh[ib];
    if (!b) {
      emit(a);
      ia += 1;
      continue;
    }
    if (!a) {
      emit(b);
      ib += 1;
      continue;
    }
    if (sameHunk(a, b)) {
      emit(a);
      ia += 1;
      ib += 1;
      continue;
    }
    if (separatedByBlank(base, a, b)) {
      emit(a);
      ia += 1;
      continue;
    }
    if (separatedByBlank(base, b, a)) {
      emit(b);
      ib += 1;
      continue;
    }
    return null;
  }
  for (let k = cursor; k < base.length; k += 1) out.push(base[k]);
  return out.join('\n');
}

function mergeFrontmatter(base: Doc, ours: Doc, theirs: Doc): Doc | null {
  let title: string;
  if (ours.title === theirs.title) title = ours.title;
  else if (ours.title === base.title) title = theirs.title;
  else if (theirs.title === base.title) title = ours.title;
  else return null;

  const tags: string[] = [];
  for (const tag of [...base.tags, ...ours.tags, ...theirs.tags]) {
    if (!tags.includes(tag)) tags.push(tag);
  }

  const createdValues = [base.created, ours.created, theirs.created].filter((n) => n > 0);
  const updatedValues = [base.updated, ours.updated, theirs.updated].filter((n) => n > 0);
  const deletedValues = [base.deleted_at, ours.deleted_at, theirs.deleted_at].filter(
    (n): n is number => typeof n === 'number' && n > 0,
  );

  return {
    title,
    id: base.id ?? ours.id ?? theirs.id,
    created: createdValues.length ? Math.min(...createdValues) : 0,
    updated: updatedValues.length ? Math.max(...updatedValues) : 0,
    tags,
    deleted_from: base.deleted_from ?? ours.deleted_from ?? theirs.deleted_from,
    deleted_at: deletedValues.length ? Math.max(...deletedValues) : undefined,
    body: '',
  };
}

/** 拆出正文末尾的换行（可能多个）：末尾换行只是排版差异，不该和最后一段的改动粘成同一 hunk */
function splitTrailingNewlines(text: string): { core: string; tail: string } {
  const match = /(?:\r?\n)+$/.exec(text);
  if (!match) return { core: text, tail: '' };
  return { core: text.slice(0, match.index), tail: match[0] };
}

export function merge3(base: string, ours: string, theirs: string): Merge3Result {
  // 快速路径：一边完全没改（逐字相同）直接取另一边的原样文本，不做规范化
  if (ours === theirs) return { clean: true, text: ours };
  if (ours === base) return { clean: true, text: theirs };
  if (theirs === base) return { clean: true, text: ours };

  const b = parseDoc(base);
  const o = parseDoc(ours);
  const t = parseDoc(theirs);
  const meta = mergeFrontmatter(b, o, t);
  if (!meta) return { clean: false };

  // 合并正文前统一去掉尾随换行，合并后沿用本地版本的尾随换行（编辑器序列化常带 \n）
  const oursSplit = splitTrailingNewlines(o.body);
  const body = mergeBody(
    splitTrailingNewlines(b.body).core,
    oursSplit.core,
    splitTrailingNewlines(t.body).core,
  );
  if (body === null) return { clean: false };

  meta.body = body + oursSplit.tail;
  return { clean: true, text: serializeDoc(meta) };
}
