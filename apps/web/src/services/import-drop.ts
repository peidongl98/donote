/**
 * 拖放导入：把本机 `.md`（或装着 `.md` 的文件夹）拖进窗口，导入成笔记。
 *
 * 两条路，交给上层分环境选：
 * - 桌面端：Tauri 的拖放事件给的是**绝对路径**，列目录 / 读文件走 Rust 侧的
 *   `list_dir` / `read_text`（std::fs，没引 fs 插件）。
 * - 浏览器（只有开发调试走这条）：`dataTransfer.files`，直接 `File.text()`。
 *
 * 两边最后都汇成同一份 `ImportItem[]`，导入流程只有一份 —— 串行、逐个建，
 * 免得一串并发撞上坚果云的限流。
 *
 * 「重名加后缀」不在这里做：`notesApi.create` / `foldersApi.create` 本来就查重
 * （`uniqueRel`），这里再补一套只会出现两个口径。
 */
import { foldersApi, invalidateTree, notesApi } from '@/storage/notes';
import { sanitizeTitle } from '@/utils/note-title';

export interface ImportItem {
  /** 相对路径，`/` 分隔，例如 `课程/第一课.md` */
  rel: string;
  read: () => Promise<string>;
}

export interface ImportResult {
  /** 新建的笔记数 */
  notes: number;
  /** 新建的文件夹数 */
  folders: number;
  /** 跳过的文件（不是 .md） */
  skipped: string[];
  /** 因同名已存在而跳过的标题（默认策略：索引里找到就不新增） */
  duplicateTitles: string[];
  /** 同批重名 / 标题归一后被系统改名的笔记（原名 → 实际落盘标题） */
  renamed: Array<{ from: string; to: string }>;
  /** 导入成某篇笔记的子笔记后，那篇笔记（可能已静默升级）的最终 id */
  parentId?: string;
  /** 父笔记这次是否从单文件静默升级成了页面目录（调用方要同步当前路由） */
  upgraded?: boolean;
}

export interface ImportOptions {
  /** 进度回调（给「3/10」这种提示用） */
  onProgress?: (done: number, total: number) => void;
  /** 都导到哪个文件夹下；null / 省略 = 同步根 */
  baseFolderId?: string | null;
  /**
   * 拖到某篇笔记上 / 拖进笔记详情页时给的父笔记 id：这些 .md 各变成那篇笔记的**子笔记**
   * （`notesApi.createChild`，普通笔记会由数据层静默升级）。`null` / 省略 = 按文件夹/根目录落。
   */
  asChildOfNoteId?: string | null;
}

interface DirEntryDto {
  path: string;
  name: string;
  is_dir: boolean;
}

const MARKDOWN = /\.(md|markdown)$/i;

/** 剥掉 frontmatter：正文进笔记正文，title 优先用它（没有就用文件名） */
function splitFrontmatter(text: string): { title?: string; body: string } {
  const hit = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!hit) return { body: text };
  const title = /(?:^|\n)title:\s*"?([^"\n]+?)"?\s*(?:\n|$)/.exec(hit[1])?.[1];
  return { title: title?.trim() || undefined, body: text.slice(hit[0].length) };
}

/** 桌面端：绝对路径 → 条目（目录递归展开，子目录保留成相对路径） */
export async function itemsFromPaths(paths: string[]): Promise<ImportItem[]> {
  const { invoke } = await import('@tauri-apps/api/core');
  const out: ImportItem[] = [];

  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await invoke<DirEntryDto[]>('list_dir', { path: dir });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.is_dir) {
        await walk(entry.path, rel);
      } else if (MARKDOWN.test(entry.name)) {
        out.push({ rel, read: () => invoke<string>('read_text', { path: entry.path }) });
      }
    }
  };

  for (const path of paths) {
    const name = path.split(/[\\/]/).pop() || path;
    try {
      // 先当目录试；打不开就当单个文件
      await walk(path, '');
    } catch {
      if (MARKDOWN.test(name)) {
        out.push({ rel: name, read: () => invoke<string>('read_text', { path }) });
      }
    }
  }
  return out;
}

/** 浏览器：只能拿到 File 列表（`webkitRelativePath` 有值就保留相对路径） */
export function itemsFromFiles(files: File[]): ImportItem[] {
  return files
    .filter((file) => MARKDOWN.test(file.name))
    .map((file) => ({
      rel: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
      read: () => file.text(),
    }));
}

/**
 * 串行导入。返回建了多少，进度按条回调（给「3/10」这种提示用）。
 *
 * 文件夹按需建：同一次导入里出现过的相对目录缓存成 id，避免重复建。
 * 撞名交给 `foldersApi.create` 自己补后缀。
 * 非 .md 在这里统一挡掉（两条取数路径各自也会先筛一遍，这里兜底）。
 *
 * `baseFolderId` 给了就把整包导到那个文件夹下（侧栏「在此导入」）；
 * 它是这棵「导入树」的根，`item.rel` 里的目录一层层建在它下面。
 */
export async function importItems(
  items: ImportItem[],
  options: ImportOptions = {},
): Promise<ImportResult> {
  const { onProgress, baseFolderId = null, asChildOfNoteId = null } = options;
  const folderIds = new Map<string, string | null>([['', baseFolderId]]);
  const pending = items.filter((item) => MARKDOWN.test(item.rel));
  const skipped = items.filter((item) => !MARKDOWN.test(item.rel)).map((item) => item.rel);
  const duplicateTitles: string[] = [];
  const renamed: Array<{ from: string; to: string }> = [];
  let folders = 0;
  let notes = 0;
  let done = 0;

  // 一次性同步最新标题索引（权威）：已有同名跳过，绝不静默新建同名副本；取不到索引则整批中止
  let existingTitles: Set<string>;
  try {
    existingTitles = new Set(Object.keys(await notesApi.titleIndex()));
  } catch {
    throw new Error('无法确认现有笔记索引，本次未导入，请稍后重试');
  }

  /**
   * 拖到某篇笔记下 / 笔记详情页：每篇 .md 变成那篇笔记的子笔记。这一路**不建中间目录** ——
   * 拖进来的散文件都挂在同一个父笔记下（拖文件夹进来也是全放平）。
   * 父笔记第一次有子项时 `createChild` 会静默升级并把 id 换掉，后续条目跟着新 id 走。
   */
  if (asChildOfNoteId !== null) {
    let parentId = asChildOfNoteId;
    let upgraded = false;
    for (const item of pending) {
      const file = item.rel.split('/').pop() as string;
      const { title, body } = splitFrontmatter(await item.read());
      const wanted = sanitizeTitle(title ?? file.replace(MARKDOWN, ''));
      if (existingTitles.has(wanted)) {
        duplicateTitles.push(wanted);
        done += 1;
        onProgress?.(done, pending.length);
        continue;
      }
      const res = await notesApi.createChild(parentId, { title: wanted, content: body });
      if (res.parent.upgraded) upgraded = true;
      parentId = res.parent.id;
      if (res.note.title !== wanted) renamed.push({ from: wanted, to: res.note.title });
      existingTitles.add(res.note.title);
      notes += 1;
      done += 1;
      onProgress?.(done, pending.length);
    }
    return { notes, folders, skipped, duplicateTitles, renamed, parentId, upgraded };
  }

  const ensureFolder = async (rel: string): Promise<string | null> => {
    const cached = folderIds.get(rel);
    if (cached !== undefined) return cached;
    const parts = rel.split('/');
    const name = parts.pop() as string;
    const parent = await ensureFolder(parts.join('/'));
    const { folder } = await foldersApi.create({ name, parent_id: parent });
    folderIds.set(rel, folder.id);
    folders += 1;
    return folder.id;
  };

  for (const item of pending) {
    const parts = item.rel.split('/');
    const file = parts.pop() as string;
    const { title, body } = splitFrontmatter(await item.read());
    const wanted = sanitizeTitle(title ?? file.replace(MARKDOWN, ''));
    // 索引里已经有同名笔记：跳过；不建空目录、不新建副本
    if (existingTitles.has(wanted)) {
      duplicateTitles.push(wanted);
      done += 1;
      onProgress?.(done, pending.length);
      continue;
    }
    // 没有目录层时落到 baseFolderId（侧栏「在此导入」指定的那一层），不是根目录
    const folder = parts.length ? await ensureFolder(parts.join('/')) : baseFolderId;
    const res = await notesApi.create({ title: wanted, content: body, folder_id: folder }, { deferTree: true });
    if (res.note.title !== wanted) renamed.push({ from: wanted, to: res.note.title });
    existingTitles.add(res.note.title);
    notes += 1;
    done += 1;
    onProgress?.(done, pending.length);
  }

  if (notes > 0) invalidateTree();
  return { notes, folders, skipped, duplicateTitles, renamed };
}
