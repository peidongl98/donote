/**
 * 「只认最后一次」的小工具：给异步重载配一个序号。
 *
 * 同一份数据可能被连续触发多次重取（乐观删除先藏、落地后再对齐；后台校验、用户连点……），
 * 异步返回不保证按发起顺序到 —— 早发起的那次若更晚返回，会把新结果盖回旧快照。
 * 每次发起时 `begin()` 拿一个号，写回状态前 `isLatest(token)` 核一下，过期的直接丢弃。
 */
export interface Latest {
  begin(): number;
  isLatest(token: number): boolean;
}

export function createLatest(): Latest {
  let seq = 0;
  return {
    begin: () => ++seq,
    isLatest: (token: number) => token === seq,
  };
}
