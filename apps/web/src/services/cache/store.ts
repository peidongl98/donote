/**
 * 缓存文件的落盘层。
 *
 * 端上走 Rust 的 `cache_*` 命令，落在安装目录的 `data/cache/`；
 * 浏览器里没有「安装目录」这回事，退化成 localStorage —— 只为让 dev 与静态站点
 * 跑得起来，不报错、也不假装有离线能力（`location()` 返回 null，状态点保持在线）。
 */
import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '@/storage/transport';
import { toBase64 } from '@/utils/base64';

export interface CacheLocation {
  /** 缓存根目录的绝对路径 */
  dir: string;
  /** true = 安装目录不可写，回落到了应用数据目录 */
  fallback: boolean;
}

export interface CacheStore {
  /** 缓存根位置；浏览器下为 null */
  location(): Promise<CacheLocation | null>;
  read(rel: string): Promise<string | null>;
  write(rel: string, content: string): Promise<void>;
  remove(rel: string): Promise<void>;
  /** 读附件等二进制缓存；不存在返回 null */
  readBytes(rel: string): Promise<ArrayBuffer | null>;
  writeBytes(rel: string, data: ArrayBuffer): Promise<void>;
  removeBytes(rel: string): Promise<void>;
  /** 列某个目录下的文件，返回相对缓存根的路径 */
  list(rel: string): Promise<string[]>;
  openDir(): Promise<void>;
  /** 在文件管理器里定位 `notes/` 下的一条路径（笔记或文件夹）；浏览器下没有可打开的目录，静默跳过 */
  reveal(rel: string): Promise<void>;
}

const LS_PREFIX = 'donote.cache:';

/**
 * 浏览器里二进制（附件）走 IndexedDB。
 *
 * 不能用 localStorage：它只存字符串（二进制得再 base64 膨胀 1/3），配额也只有几 MB，
 * 一张图就可能写不进去 —— 离线插图要「先落本地」就落不住。IDB 直接存 ArrayBuffer。
 */
const BIN_DB = 'donote-cache-files';
const BIN_STORE = 'files';

function openBinDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(BIN_DB, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(BIN_STORE)) db.createObjectStore(BIN_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** 一次事务做完就关连接：长期挂着会挡住版本升级 */
async function withBinStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  const db = await openBinDb();
  if (!db) return undefined;
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(BIN_STORE, mode);
      const request = run(tx.objectStore(BIN_STORE));
      let result: T | undefined;
      request.onsuccess = () => {
        result = request.result;
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function idbGetBin(key: string): Promise<ArrayBuffer | null> {
  try {
    const value = await withBinStore<unknown>('readonly', (store) => store.get(key));
    if (value instanceof ArrayBuffer) return value;
    if (ArrayBuffer.isView(value)) {
      const view = value as ArrayBufferView;
      return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
    }
    return null;
  } catch {
    return null;
  }
}

async function idbPutBin(key: string, data: ArrayBuffer): Promise<void> {
  try {
    await withBinStore('readwrite', (store) => store.put(data, key));
  } catch {
    // 配额满等情况放弃缓存，交给上层决定是否还能排进补传队列
  }
}

async function idbDelBin(key: string): Promise<void> {
  try {
    await withBinStore('readwrite', (store) => store.delete(key));
  } catch {
    // 删不掉不影响主流程
  }
}

/** 浏览器兜底。只为让 dev / 静态站跑通，不承诺容量与持久性。 */
function createWebStore(): CacheStore {
  const key = (rel: string) => `${LS_PREFIX}${rel}`;
  return {
    async location() {
      return null;
    },
    async read(rel) {
      try {
        return localStorage.getItem(key(rel));
      } catch {
        return null;
      }
    },
    async write(rel, content) {
      try {
        localStorage.setItem(key(rel), content);
      } catch {
        // 配额满了就放弃缓存，不影响主流程
      }
    },
    async remove(rel) {
      try {
        localStorage.removeItem(key(rel));
      } catch {
        // 同上
      }
    },
    async readBytes(rel) {
      return idbGetBin(rel);
    },
    async writeBytes(rel, data) {
      await idbPutBin(rel, data);
    },
    async removeBytes(rel) {
      await idbDelBin(rel);
    },
    async list(prefix) {
      const head = `${LS_PREFIX}${prefix.replace(/\/+$/, '')}`;
      const out: string[] = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const raw = localStorage.key(i);
          if (raw && raw.startsWith(head)) out.push(raw.slice(LS_PREFIX.length));
        }
      } catch {
        // 读不到就当空
      }
      return out;
    },
    async openDir() {
      // 浏览器下没有可以打开的目录，静默跳过
    },
    async reveal() {
      // 同上：本地缓存只存在于端上
    },
  };
}

function fromBase64(text: string): ArrayBuffer {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function createTauriStore(): CacheStore {
  return {
    location: () => invoke<CacheLocation>('cache_dir'),
    read: (rel) => invoke<string | null>('cache_read', { path: rel }),
    write: (rel, content) => invoke<void>('cache_write', { path: rel, content }),
    remove: (rel) => invoke<void>('cache_remove', { path: rel }),
    // 端上缓存目录是真实文件系统；二进制经现有 cache_read / cache_write 以 base64 落盘，
    // 不为附件再加一对 Rust 命令（少一处要跟着壳重新构建的接口）。
    async readBytes(rel) {
      const b64 = await invoke<string | null>('cache_read', { path: rel });
      if (b64 === null || b64 === undefined) return null;
      return fromBase64(b64);
    },
    async writeBytes(rel, data) {
      await invoke<void>('cache_write', { path: rel, content: toBase64(data) });
    },
    removeBytes: (rel) => invoke<void>('cache_remove', { path: rel }),
    list: (rel) => invoke<string[]>('cache_list', { path: rel }),
    openDir: () => invoke<void>('cache_open_dir'),
    reveal: (rel) => invoke<void>('cache_reveal', { rel }),
  };
}

let current: CacheStore | null = null;

export function cacheStore(): CacheStore {
  if (!current) current = isTauriRuntime() ? createTauriStore() : createWebStore();
  return current;
}
