/**
 * 同步状态。界面上的那一个点、以及冲突清单都由它出。
 *
 * 三态：
 *   online   绿 —— 连着，且没有待推的改动
 *   pending  黄 —— 有本地改动没推上去，或存在冲突
 *   offline  灰 —— 连不上，正在用本地缓存
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { CachedStorage } from '@/services/cache/cached-adapter';
import { BackgroundWork } from '@/services/cache/background';
import { cacheStore } from '@/services/cache/store';
import { decodeId, invalidateTree, notesApi } from '@/storage/notes';

export interface Conflict {
  path: string;
  localMtime: number;
  remoteMtime: number;
}

export const useSyncStore = defineStore('sync', () => {
  const cache = ref<CachedStorage | null>(null);
  const work = ref<BackgroundWork | null>(null);
  const offline = ref(false);
  const dirty = ref(0);
  const cached = ref(0);
  const conflicts = ref<Conflict[]>([]);
  /** 本次会话里自动生成的冲突副本标题（标题自带时间戳），给界面提示用 */
  const forked = ref<string[]>([]);
  /** 已经尝试过自动处置的路径，避免每轮重试都多生成一个副本 */
  const attempted = new Set<string>();
  const dir = ref('');
  const fallback = ref(false);
  /** 每次缓存层有变化就 +1，用来让下面那些 computed 重新算 */
  const version = ref(0);
  /**
   * 后台校验对出差异才 +1。视图监听它重取一次数据。
   * 和 version 分开是必要的：status 的翻转（每次读都可能触发）不能带着列表一起刷，
   * 否则 load → list → notify → load 会成环。
   */
  const dataVersion = ref(0);

  const usable = computed(() => cache.value !== null);

  const tone = computed<'online' | 'pending' | 'offline'>(() => {
    void version.value;
    if (conflicts.value.length || dirty.value) return 'pending';
    return offline.value ? 'offline' : 'online';
  });

  const label = computed(() => {
    void version.value;
    if (conflicts.value.length) return `有 ${conflicts.value.length} 篇内容冲突，需要你选一个版本`;
    if (dirty.value) return `有 ${dirty.value} 篇改动还没同步`;
    if (offline.value) return '连不上网盘，正在用本地缓存';
    // 没有缓存层 = 本地目录模式（文件本身就是原件，见 webdav.ts 的 startLocal）。
    // 这时不能说「已同步」—— 没有远端可同步；那个「已存 N 篇」也只能是 0，因为数的是副本。
    if (!cache.value) return '本地目录 · 不与网盘同步';
    return `已同步 · 本地已存 ${cached.value} 篇`;
  });

  function refresh(): void {
    const store = cache.value;
    if (!store) return;
    offline.value = store.isOffline();
    dirty.value = store.dirtyCount() + store.outboxCount();
    cached.value = store.cachedCount();
    version.value++;
  }

  /** 作废遍历缓存并让在屏视图重取一次（本地改动后 / 乐观删除占位变化时用） */
  function bumpData(): void {
    invalidateTree();
    dataVersion.value++;
  }

  function attach(next: CachedStorage): void {
    if (cache.value) return;
    cache.value = next;
    next.subscribe(refresh);
    // 后台校验发现云端变了：作废遍历缓存，并让在屏的视图重取一次
    next.subscribeData(bumpData);
    void cacheStore()
      .location()
      .then((info) => {
        if (info) {
          dir.value = info.dir;
          fallback.value = info.fallback;
        }
      })
      .catch(() => undefined);

    const worker = new BackgroundWork(next, {
      async listNotes() {
        // 只拿普通笔记：不带 trash，且 `.trash` / `.assets` 都以 `.` 开头、走不进这个列表。
        // 预拉取不该给回收站和附件目录烧额度 —— 这条不变量别改（见 sync-concurrency-plan.md §5-C）。
        const result = await notesApi.list({ limit: 100_000 });
        return result.items.map((item) => decodeId(item.id));
      },
      backfillId: () => notesApi.backfillOneNoteId(),
      onConflict(path, localMtime, remoteMtime) {
        if (!conflicts.value.some((item) => item.path === path)) {
          conflicts.value = [...conflicts.value, { path, localMtime, remoteMtime }];
        }
        adopt(path);
      },
    });
    work.value = worker;
    worker.start();
    refresh();
  }

  function detach(): void {
    work.value?.stop();
    work.value = null;
    cache.value = null;
    conflicts.value = [];
    offline.value = false;
    dirty.value = 0;
    cached.value = 0;
    forked.value = [];
    attempted.clear();
    version.value++;
  }

  /**
   * 冲突的处置：把本地这一版另存为「冲突副本」，原文改为跟云端。
   *
   * 定这个策略的依据是同类同步工具的通行做法 —— Nextcloud、Dropbox、Syncthing 都是
   * 「原文保留远端版，本地版存成带时间戳的冲突副本」，谁都不要求用户当场选一边。
   * 理由也适用于这里：断网时用户根本不知道另一台设备改了什么，选不出来；手机上更是
   * 连冲突清单都没有，要选也没处点。留两份，事后想合并时两篇都打开看。
   *
   * 顺序不能反：先把本地版落成新笔记（这一步失败就什么都不做），再拉云端覆盖原文。
   * 只尝试一次 —— 每次重试都会再生成一个副本，那会变成文件爆炸。
   */
  function adopt(path: string): void {
    const store = cache.value;
    if (!store || attempted.has(path)) return;
    attempted.add(path);
    void (async () => {
      try {
        const raw = await store.localCopy(path);
        if (raw === null) return;
        const made = await notesApi.forkConflictCopy(path, raw);
        forked.value = [...forked.value, made.title];
        dataVersion.value++;
        // 副本已经落盘（或进了待推队列），本地这版就不会丢了，原文可以放心跟云端
        try {
          await store.acceptRemote(path);
          conflicts.value = conflicts.value.filter((item) => item.path !== path);
        } catch {
          /* 原文还是本地版，留 dirty 下一轮继续推；副本已在 */
        }
        version.value++;
        // dirty / cached 是普通 ref，不是 computed —— 不重新读一次，界面会一直停在旧数字
        refresh();
      } catch {
        /* 副本都没保住，留在 conflicts 里让用户在桌面端手动选 */
      }
    })();
  }

  /**
   * 这篇笔记有没有本地副本。列表里没副本的显示成浅灰。
   * 没有缓存层（浏览器）时一律返回 true —— 不画灰，免得给出假的离线承诺。
   */
  function hasCopy(id: string): boolean {
    void version.value;
    if (!cache.value) return true;
    return cache.value.hasCopy(decodeId(id));
  }

  async function openDir(): Promise<void> {
    await cacheStore().openDir();
  }

  /**
   * 在文件管理器里定位 `notes/` 下的一条路径（笔记或文件夹）。
   * `rel` 是相对同步根的路径 —— 调用方自己 `decodeId`，这里不猜 id 的形状。
   */
  async function reveal(rel: string): Promise<void> {
    await cacheStore().reveal(rel);
  }

  async function syncNow(): Promise<void> {
    await work.value?.runNow();
    // 校验时间已被 runNow 作废，作废遍历缓存并让在屏视图重取一次，整棵树重新对账
    invalidateTree();
    dataVersion.value++;
    refresh();
  }

  /** 冲突处理：keep 决定用哪边的正文覆盖另一边 */
  async function resolve(conflict: Conflict, keep: 'local' | 'remote'): Promise<void> {
    const store = cache.value;
    if (!store) return;
    if (keep === 'local') await store.keepLocal(conflict.path);
    else await store.acceptRemote(conflict.path);
    conflicts.value = conflicts.value.filter((item) => item.path !== conflict.path);
    refresh();
  }

  return {
    usable,
    tone,
    label,
    offline,
    dirty,
    cached,
    conflicts,
    forked,
    dir,
    fallback,
    dataVersion,
    bumpData,
    attach,
    detach,
    hasCopy,
    openDir,
    reveal,
    syncNow,
    resolve,
    refresh,
  };
});
