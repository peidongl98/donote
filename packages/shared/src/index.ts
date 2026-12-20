/**
 * 前端与桌面壳共享的类型与常量。
 * 该包不走构建：main/types/exports 直接指向 TS 源码。
 *
 * ⚠️ BYOS 架构（数据存用户自己的坚果云）下没有服务端，这里只保留笔记与文件夹的数据形状。
 */

/* ------------------------------ 笔记 ------------------------------ */

export interface NoteDTO {
  id: string;
  /**
   * 隐藏的唯一 id（frontmatter 的 `id`）：和文件名 / 标题无关，改名、搬家都不变。
   * 旧笔记还没补到 id 时缺省。
   */
  note_id?: string;
  folder_id: string | null;
  title: string;
  content: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  version: number;
  /** frontmatter 里的 tags，没有就是空数组 */
  tags: string[];
}

/** 列表项不含正文，只带摘要 */
export interface NoteSummaryDTO {
  id: string;
  folder_id: string | null;
  title: string;
  excerpt: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  /** 来自摘要缓存（后台补齐时顺手解析的 frontmatter） */
  tags: string[];
  /**
   * 层级路径（`框架笔记 / 子笔记B`），在顶层则是空串。
   * 搜索结果与卡片上用它回答「这篇在哪」——同名笔记一眼分得清。
   */
  path_label: string;
  /**
   * 层级上的直接父笔记 id（嵌套在某篇笔记的页面目录下时为该笔记 id）；
   * 在根目录 / 普通文件夹下为 null。与存储层的 folder_id 分开：folder_id 是存储所在目录，
   * 页面笔记自身和它页面目录里的子项都可能指向同一个存储目录 id。
   */
  parent_note_id?: string | null;
  /** 直系子笔记数（普通单文件笔记为 0；页面形态笔记为其页面目录下直系笔记/子页面数） */
  child_note_count?: number;
  /** 直系子文件夹数（普通单文件笔记为 0） */
  child_folder_count?: number;
}

export interface NoteListResult {
  items: NoteSummaryDTO[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * 冲突快照：冲突时云端那一版被完整保存在本机，作为「某一方」的对照。
 * 当前笔记仍是本地主版本；快照不再自动生成冲突副本笔记。
 */
export interface ConflictSnapshotDTO {
  /** 快照 id（resolveConflict / getConflict 用） */
  id: string;
  /** 冲突所属笔记的当前 id（路径 base64url，与 notesApi.get 的 id 一致） */
  note_id: string;
  /** 冲突所属笔记的标题（按当前落盘名） */
  note_title: string;
  /** 快照生成时间（ms） */
  created_at: number;
  /** 对方（云端）那一版的标题 / 正文 */
  title: string;
  content: string;
}

/* ----------------------------- 文件夹 ----------------------------- */

export interface FolderDTO {
  id: string;
  parent_id: string | null;
  name: string;
  created_at: number;
  updated_at: number;
  /** 直系笔记数（不含子文件夹）；带 index.md 的子目录算 1 篇 */
  note_count: number;
  /**
   * 目录里有 index.md 时，该目录是一个**页面**，这里是那篇笔记的 id（= `目录/index.md` 的
   * base64url）；没有 index.md 的目录是纯文件夹，值为 null。
   *
   * 用「一个字段」而不是给节点分基类：扁平清单已被 8 个视图消费，加一个可空字段
   * 只影响侧栏与文件夹页两处，见 docs/index-md-design.md §3.1。
   */
  page_id: string | null;
  /**
   * 层级上的直接父笔记 id：这个文件夹/目录位于某篇笔记的页面目录下时，指向那篇笔记；
   * 根目录 / 普通文件夹下为 null。前端统一按它（和 parent_id）组树，不再靠 page_id 区分笔记与文件夹。
   */
  parent_note_id?: string | null;
}

export const NOTE_LIMITS = {
  /** 单篇笔记正文上限（字符） */
  maxContent: 200_000,
  maxTitle: 200,
  maxFolderName: 60,
  defaultPageSize: 50,
  maxPageSize: 200,
} as const;
