/**
 * 0.4.29 同步状态 / 搜索冷缓存补齐 / 手动重试的适配层。
 * 数据层（eng-core）：notesApi.hydrateSearchBodies / syncStatus / retrySync。
 */
import { notesApi } from '@/storage/notes';

export interface SyncStatus {
  pending: number;
  draining: boolean;
  /** 0 / null = 本次会话还没有成功同步过 */
  lastSyncedAt: number | null;
}

export function hasSyncStatusApi(): boolean {
  return typeof notesApi.syncStatus === 'function';
}

export async function readSyncStatus(): Promise<SyncStatus | null> {
  try {
    const res = await notesApi.syncStatus();
    if (!res || typeof res !== 'object') return null;
    return {
      pending: Number(res.pending ?? 0) || 0,
      draining: Boolean(res.draining),
      lastSyncedAt: res.lastSyncedAt || null,
    };
  } catch {
    return null;
  }
}

export async function retrySyncNow(): Promise<boolean> {
  try {
    await notesApi.retrySync();
    return true;
  } catch {
    return false;
  }
}

export async function hydrateSearchBodiesOnce(): Promise<number | null> {
  try {
    const n = await notesApi.hydrateSearchBodies();
    return typeof n === 'number' ? n : 0;
  } catch {
    return null;
  }
}
