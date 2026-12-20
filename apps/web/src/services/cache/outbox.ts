/**
 * 结构变更出站队列（本地先改、后台按序补发）。
 *
 * 为什么需要：rename / move / delete / mkdir 以前都是「等云端确认了才改本地索引」，
 * 坚果云免费版一个请求平均排 3.2 秒，于是重命名、移动、新建文件夹在界面上都要等。
 * 现在存储层先把本地索引与副本改到位（界面立刻反映），把云端动作记进这个队列，
 * 由后台按入队顺序逐条补发 —— 同一路径的先后依赖（先建目录再写文件、先建后改名）自然成立。
 *
 * 写正文不走这里：正文本来就有本地副本 + dirty 位（见 CachedStorage 的 pushWrite）。
 */
export interface OutboxMove {
  seq: number;
  kind: 'move';
  from: string;
  to: string;
  at: number;
  /** 入队时本地是否真的知道源路径存在（不存在的附件目录不必在云端补发，也不该被当成已存在） */
  sourceKnown?: boolean;
}

export interface OutboxDelete {
  seq: number;
  kind: 'delete';
  path: string;
  at: number;
}

export interface OutboxMkdir {
  seq: number;
  kind: 'mkdir';
  path: string;
  at: number;
}

/**
 * 附件（二进制）补传：内容已经在本地缓存里（见 store.ts 的 readBytes / writeBytes），
 * 出站时按 path 读回字节再 PUT 到云端。断网 / 弱网时插图走这条，不再直接失败。
 */
export interface OutboxPut {
  seq: number;
  kind: 'put';
  path: string;
  at: number;
}

/**
 * 普通笔记首次加子项时的「升级为页面形态」复合出站操作。
 *
 * 云端要多步连续完成：建目录 → MOVE 笔记 → MOVE 附件目录 → 可选 PUT 新正文；
 * 不能拆成多个独立 op（其中一步永久失败被跳过会留下云上半升级状态）。
 * 执行必须幂等：源不存在按「已经做过/本来没上过云」跳过，可反复重试直到收敛。
 */
export interface OutboxUpgrade {
  seq: number;
  kind: 'upgrade';
  /** 原单文件笔记（dir/X.md） */
  from: string;
  /** 升级后的页面文件（dir/X/index.md） */
  to: string;
  /** 原附件目录（dir/X.assets） */
  assetsFrom: string;
  /** 页面附件目录（dir/X/index.assets） */
  assetsTo: string;
  /** 是否需要把本地缓存正文 PUT 到新路径（正文被改写或本地有未推改动） */
  pushBody: boolean;
  at: number;
}

export type OutboxOp = OutboxMove | OutboxDelete | OutboxMkdir | OutboxPut | OutboxUpgrade;
