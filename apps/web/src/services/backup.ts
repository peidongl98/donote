/**
 * 全库备份 / 恢复（Markdown + 附件 + 文件夹结构）。
 *
 * 导出：把同步根下所有笔记（含页面 index.md）、文件夹（空文件夹也记入清单与目录项）、
 * `.assets` 附件原样打成一个 ZIP，并带 manifest.json（版本 / 导出时间 / 文件清单）；
 * `.trash` 与隐藏内部文件不导出。
 *
 * 恢复：校验 manifest 与 ZIP 条目路径（拒绝 `..` / 绝对路径 / 盘符 / 控制字符，防越界），
 *   - merge    只补缺失；同名（不同或缺）一律跳过并计入 skipped，绝不覆盖现有内容；
 *   - overwrite 同名覆盖（内容不同才写）并补齐缺失；**不删除**现有额外笔记/文件夹。
 * 写入全部走存储层原语（storage.write / ensureDir），缓存层会把它们排进 dirty/outbox，
 * 离线同样可恢复，联网后自动补发。恢复完成后作废遍历缓存并通知界面重取。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { getStorage, StorageError } from '@/services/storage';
import { isAssetsDir } from '@/services/attachments';
import { invalidateTree } from '@/storage/notes';

export interface VaultManifest {
  version: 1;
  app: 'DoNote';
  exportedAt: number;
  files: {
    notes: string[];
    folders: string[];
    assets: string[];
  };
}

export interface ExportVaultResult {
  blob: Blob;
  filename: string;
  notes: number;
  folders: number;
  assets: number;
}

export interface RestoreVaultOptions {
  mode: 'merge' | 'overwrite';
}

export interface RestoreVaultResult {
  created: number;
  updated: number;
  skipped: number;
  /** 这次确保存在的文件夹条目数（含本来就存在的） */
  folders: number;
  /** 真正写回的附件文件数 */
  assets: number;
}

const MANIFEST_FILE = 'manifest.json';

function badPackage(reason: string): StorageError {
  return new StorageError('other', `备份包无法恢复：${reason}`, 400);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function backupFileName(now = new Date()): string {
  return (
    `DoNote-Backup-${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}` +
    `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}.zip`
  );
}

function isHiddenSegment(segment: string): boolean {
  return segment.startsWith('.');
}

/**
 * 校验并规范化 ZIP 内相对路径。允许 `\\` 分隔（统一成 `/`），但任何 `..`、`.` 之外的空段、
 * 绝对路径、盘符、控制字符/空字节一律拒绝；隐藏内部路径（.trash / .donote-* 等）拒绝。
 * 返回去掉首尾 `/` 的规范相对路径；空串或纯目录标识返回 null。
 */
function safeRelativePath(input: string, trailingSlash: boolean): string | null {
  if (input.includes('\0')) throw badPackage('路径含非法字符');
  let rel = input.replace(/\\/g, '/');
  if (trailingSlash) rel = rel.replace(/\/+$/, '');
  if (!rel) return null;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw badPackage(`路径不能是绝对路径：${input}`);
  const parts: string[] = [];
  for (const part of rel.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') throw badPackage(`路径不能越出同步根：${input}`);
    if (/[\u0000-\u001f]/.test(part)) throw badPackage(`路径含非法字符：${input}`);
    if (isHiddenSegment(part)) throw badPackage(`备份里包含隐藏路径：${input}`);
    parts.push(part);
  }
  if (!parts.length) return null;
  return parts.join('/');
}

function parentOf(rel: string): string {
  const at = rel.lastIndexOf('/');
  return at < 0 ? '' : rel.slice(0, at);
}

function parseManifest(raw: Uint8Array): VaultManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(raw));
  } catch {
    throw badPackage('manifest.json 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw badPackage('manifest.json 格式不对');
  const obj = parsed as { version?: unknown; app?: unknown; exportedAt?: unknown; files?: unknown };
  if (obj.version !== 1 || obj.app !== 'DoNote') throw badPackage('manifest 版本或应用标识不匹配');
  const files = obj.files as { notes?: unknown; folders?: unknown; assets?: unknown } | undefined;
  if (!files || !Array.isArray(files.notes) || !Array.isArray(files.folders) || !Array.isArray(files.assets)) {
    throw badPackage('manifest 文件清单不完整');
  }
  const strings = (value: unknown[]): string[] => {
    return value.map((item) => {
      if (typeof item !== 'string') throw badPackage('manifest 文件清单含非字符串路径');
      const clean = safeRelativePath(item, false);
      if (!clean) throw badPackage('manifest 文件清单含空路径');
      return clean;
    });
  };
  const manifest: VaultManifest = {
    version: 1,
    app: 'DoNote',
    exportedAt: typeof obj.exportedAt === 'number' ? obj.exportedAt : 0,
    files: {
      notes: strings(files.notes),
      folders: strings(files.folders),
      assets: strings(files.assets),
    },
  };
  return manifest;
}

function isNotFound(error: unknown): boolean {
  return error instanceof StorageError && (error.code === 'not_found' || error.status === 404);
}

function isOfflineError(error: unknown): boolean {
  return error instanceof StorageError && error.code === 'unreachable';
}

/** 导出全库为 ZIP（跳过 .trash 与隐藏内部文件；空文件夹也写目录项与清单） */
export async function exportVaultZip(): Promise<ExportVaultResult> {
  const storage = getStorage();
  const notes: string[] = [];
  const folders: string[] = [];
  const assets: string[] = [];
  const files: Record<string, Uint8Array> = {};

  const walkAssets = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await storage.list(dir, { fresh: true });
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory) {
        if (entry.name.startsWith('.')) continue;
        await walkAssets(entry.path);
        continue;
      }
      if (entry.name.startsWith('.')) continue;
      const buf = await storage.readBytes(entry.path);
      assets.push(entry.path);
      files[entry.path] = new Uint8Array(buf);
    }
  };

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await storage.list(dir, { fresh: true });
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory) {
        if (entry.name.startsWith('.') && !isAssetsDir(entry.name)) continue;
        if (isAssetsDir(entry.name)) {
          await walkAssets(entry.path);
          continue;
        }
        folders.push(entry.path);
        await walk(entry.path);
        continue;
      }
      if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
      let raw: string;
      try {
        raw = await storage.read(entry.path, { preferCache: true });
      } catch (error) {
        // 列目录到读取之间被远端删了：不计入备份
        if (isNotFound(error)) continue;
        throw error;
      }
      notes.push(entry.path);
      files[entry.path] = strToU8(raw);
    }
  };

  await walk('');
  notes.sort((a, b) => a.localeCompare(b, 'zh'));
  folders.sort((a, b) => a.localeCompare(b, 'zh'));
  assets.sort((a, b) => a.localeCompare(b, 'zh'));

  // 空文件夹保留目录项（ZIP 中以 `/` 结尾的 0 字节条目 + manifest.folders 清单双保险）
  for (const folder of folders) files[`${folder}/`] = new Uint8Array(0);

  const manifest: VaultManifest = {
    version: 1,
    app: 'DoNote',
    exportedAt: Date.now(),
    files: { notes, folders, assets },
  };
  files[MANIFEST_FILE] = strToU8(JSON.stringify(manifest, null, 2));

  const zipped = zipSync(files, { level: 6 });
  const blob = new Blob([zipped as BlobPart], { type: 'application/zip' });
  return {
    blob,
    filename: backupFileName(),
    notes: notes.length,
    folders: folders.length,
    assets: assets.length,
  };
}

/** 读现有文件内容：不存在 null；离线且本地没有副本时也当 null（随后的写入会进队列） */
async function readExistingText(storage: ReturnType<typeof getStorage>, rel: string): Promise<string | null> {
  try {
    return await storage.read(rel);
  } catch (error) {
    if (isNotFound(error)) return null;
    if (isOfflineError(error)) {
      const extras = storage as ReturnType<typeof getStorage> & {
        localExists?: (p: string) => boolean;
        hasCopy?: (p: string) => boolean;
      };
      const known = typeof extras.localExists === 'function' ? extras.localExists.call(storage, rel) : false;
      if (!known) return null;
      try {
        return await storage.read(rel, { preferCache: true });
      } catch {
        return null;
      }
    }
    throw error;
  }
}

async function readExistingBytes(
  storage: ReturnType<typeof getStorage>,
  rel: string,
): Promise<Uint8Array | null> {
  try {
    const buf = await storage.readBytes(rel);
    return new Uint8Array(buf);
  } catch (error) {
    if (isNotFound(error)) return null;
    if (isOfflineError(error)) {
      const extras = storage as ReturnType<typeof getStorage> & {
        localExists?: (p: string) => boolean;
        hasCopy?: (p: string) => boolean;
      };
      const known =
        typeof extras.localExists === 'function' && extras.localExists.call(storage, rel);
      if (!known) return null;
      if (typeof extras.hasCopy === 'function' && !extras.hasCopy.call(storage, rel)) return null;
      try {
        return new Uint8Array(await storage.readBytes(rel));
      } catch {
        return null;
      }
    }
    throw error;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 从 ZIP 恢复全库。
 * 先完整校验包结构 / manifest / 所有路径（任何越界立即抛错、不写半截），再按模式写入。
 */
export async function restoreVaultZip(
  data: Blob | ArrayBuffer | File,
  opts: RestoreVaultOptions,
): Promise<RestoreVaultResult> {
  const mode = opts?.mode;
  if (mode !== 'merge' && mode !== 'overwrite') {
    throw new StorageError('other', '恢复模式只能是 merge 或 overwrite', 400);
  }

  let bytes: Uint8Array;
  try {
    if (data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
    else bytes = new Uint8Array(data);
  } catch {
    throw badPackage('读取备份文件失败');
  }

  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch {
    throw badPackage('不是有效的 ZIP 文件');
  }

  // 1) 全量校验 ZIP 条目路径（先校验再写，越界包零副作用）
  const zipNotes = new Map<string, Uint8Array>();
  const zipAssets = new Map<string, Uint8Array>();
  const zipFolders = new Set<string>();

  for (const [rawName, content] of Object.entries(entries)) {
    if (rawName === MANIFEST_FILE) continue;
    const isDir = rawName.endsWith('/');
    const rel = safeRelativePath(rawName, isDir);
    if (!rel) continue;
    if (isDir) {
      if (!isAssetsDir(rel.slice(rel.lastIndexOf('/') + 1))) zipFolders.add(rel);
      continue;
    }
    if (rel.toLowerCase().endsWith('.md')) {
      zipNotes.set(rel, content);
    } else {
      const parts = rel.split('/');
      if (parts.some((part) => isAssetsDir(part))) zipAssets.set(rel, content);
      // 其它未知文件（README 等）忽略
    }
  }

  const manifestBytes = entries[MANIFEST_FILE];
  if (!manifestBytes) throw badPackage('缺少 manifest.json');
  const manifest = parseManifest(manifestBytes);

  // manifest 声明的文件必须在 ZIP 里真实存在（目录项可省略，由清单兜底）
  const manifestNotes = new Map<string, Uint8Array>();
  for (const rel of new Set(manifest.files.notes)) {
    const content = zipNotes.get(rel);
    if (!content) throw badPackage(`清单里的笔记文件缺失：${rel}`);
    manifestNotes.set(rel, content);
  }
  const manifestAssets = new Map<string, Uint8Array>();
  for (const rel of new Set(manifest.files.assets)) {
    const content = zipAssets.get(rel);
    if (!content) throw badPackage(`清单里的附件文件缺失：${rel}`);
    manifestAssets.set(rel, content);
  }
  const manifestFolders = new Set<string>();
  for (const rel of manifest.files.folders) {
    if (!isAssetsDir(rel.slice(rel.lastIndexOf('/') + 1))) manifestFolders.add(rel);
  }
  for (const rel of zipFolders) manifestFolders.add(rel);
  // 笔记路径隐含的父目录也纳入建目录清单（兼容只有文件清单的外部包）；
  // 附件路径只补「用户文件夹」祖先，`.assets` 目录本身在写附件前 ensureDir，不算用户文件夹数
  const addAncestors = (rel: string): void => {
    let parent = parentOf(rel);
    while (parent) {
      if (!isAssetsDir(parent.slice(parent.lastIndexOf('/') + 1))) manifestFolders.add(parent);
      parent = parentOf(parent);
    }
  };
  for (const rel of manifestNotes.keys()) addAncestors(rel);
  for (const rel of manifestAssets.keys()) addAncestors(rel);

  const storage = getStorage();
  const extras = storage as ReturnType<typeof getStorage> & { bumpData?: () => void };
  let created = 0;
  let updated = 0;
  let skipped = 0;
  let assetsWritten = 0;

  // 2) 文件夹：按层级从浅到深 ensureDir（manifest 里的空文件夹也建出来）
  const sortedFolders = [...manifestFolders].sort(
    (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b, 'zh'),
  );
  for (const folder of sortedFolders) await storage.ensureDir(folder);

  // 3) 笔记：merge 只补缺失；overwrite 同名不同内容覆盖，不删现有额外条目
  const notePaths = [...manifestNotes.keys()].sort((a, b) => a.localeCompare(b, 'zh'));
  for (const rel of notePaths) {
    const text = strFromU8(manifestNotes.get(rel) as Uint8Array);
    const existing = await readExistingText(storage, rel);
    if (existing === null) {
      const parent = parentOf(rel);
      if (parent) await storage.ensureDir(parent);
      await storage.write(rel, text);
      created += 1;
    } else if (mode === 'overwrite' && existing !== text) {
      await storage.write(rel, text);
      updated += 1;
    } else {
      skipped += 1;
    }
  }

  // 4) 附件：同样按模式写入二进制
  const assetPaths = [...manifestAssets.keys()].sort((a, b) => a.localeCompare(b, 'zh'));
  for (const rel of assetPaths) {
    const incoming = manifestAssets.get(rel) as Uint8Array;
    const existing = await readExistingBytes(storage, rel);
    if (existing === null) {
      const parent = parentOf(rel);
      if (parent) await storage.ensureDir(parent);
      const buf = incoming.buffer.slice(
        incoming.byteOffset,
        incoming.byteOffset + incoming.byteLength,
      ) as ArrayBuffer;
      await storage.write(rel, buf);
      assetsWritten += 1;
    } else if (mode === 'overwrite' && !sameBytes(existing, incoming)) {
      const parent = parentOf(rel);
      if (parent) await storage.ensureDir(parent);
      const buf = incoming.buffer.slice(
        incoming.byteOffset,
        incoming.byteOffset + incoming.byteLength,
      ) as ArrayBuffer;
      await storage.write(rel, buf);
      assetsWritten += 1;
    }
  }

  invalidateTree();
  extras.bumpData?.();
  return {
    created,
    updated,
    skipped,
    folders: sortedFolders.length,
    assets: assetsWritten,
  };
}
