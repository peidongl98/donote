/**
 * 行级 diff（冲突对比弹窗用）：LCS 对齐两侧行，返回并排渲染所需的行表。
 * 内容极大时退回逐行比较，避免 O(n*m) 内存爆炸。
 */
export interface DiffLine {
  text: string;
  /** 行号（1 起）；为空行/占位时为 null */
  no: number | null;
  kind: 'same' | 'add' | 'del' | 'empty';
}

export interface SideBySideDiff {
  left: DiffLine[];
  right: DiffLine[];
  added: number;
  removed: number;
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split('\n');
}

export function diffLines(before: string, after: string): SideBySideDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  const left: DiffLine[] = [];
  const right: DiffLine[] = [];
  let added = 0;
  let removed = 0;

  const pushSame = (text: string, ai: number, bi: number) => {
    left.push({ text, no: ai + 1, kind: 'same' });
    right.push({ text, no: bi + 1, kind: 'same' });
  };
  const pushDel = (text: string, ai: number) => {
    left.push({ text, no: ai + 1, kind: 'del' });
    right.push({ text: '', no: null, kind: 'empty' });
    removed++;
  };
  const pushAdd = (text: string, bi: number) => {
    left.push({ text: '', no: null, kind: 'empty' });
    right.push({ text, no: bi + 1, kind: 'add' });
    added++;
  };

  // 内存保护：超过 8M 单元就不建 LCS 表
  if (a.length * b.length > 8_000_000) {
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i++) {
      if (i < a.length && i < b.length && a[i] === b[i]) pushSame(a[i], i, i);
      else {
        if (i < a.length) pushDel(a[i], i);
        if (i < b.length) pushAdd(b[i], i);
      }
    }
    return { left, right, added, removed };
  }

  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pushSame(a[i], i, j);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushDel(a[i], i);
      i++;
    } else {
      pushAdd(b[j], j);
      j++;
    }
  }
  while (i < n) {
    pushDel(a[i], i);
    i++;
  }
  while (j < m) {
    pushAdd(b[j], j);
    j++;
  }
  return { left, right, added, removed };
}
