/**
 * 正文（纯文本 body）的三路合并助手（0.4.29 桌面远端合并落 UI 防回退）。
 *
 * 规则与 `utils/merge3.ts` 的正文部分一致：以空行分隔的独立段落各改各的可以自动合并；
 * 同一段内两边都改且结果不同判冲突（返回 null）。只处理正文，不碰 frontmatter。
 */
interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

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
      if (baseLine === side[j - 1]) dp[row + j] = dp[prev + j - 1] + 1;
      else dp[row + j] = Math.max(dp[prev + j], dp[row + j - 1]);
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
    } else if (dp[(i - 1) * width + j] >= dp[i * width + j - 1]) i -= 1;
    else j -= 1;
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

function separatedByBlank(base: string[], left: Hunk, right: Hunk): boolean {
  if (left.end >= right.start) return false;
  return base.slice(left.end, right.start).some((line) => line.trim() === '');
}

/** 干净合并返回合并后的正文；同一段两边改冲突 / 过大文档返回 null */
export function mergeBodyText(baseText: string, oursText: string, theirsText: string): string | null {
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
