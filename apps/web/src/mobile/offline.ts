/**
 * 打开笔记失败时的离线判定。
 *
 * 请求根本没发出去（断网 / WebView 无网络）是 `unreachable`；
 * 出网闸门退避期直接拒绝是 `rate_limited` —— 两者都打不开没缓存过的笔记，按离线占位处理。
 * 404 / 403 之类的错误不是离线，由调用方展示另一种说明。
 */
import { DavError } from '@/storage/notes';

export function isOfflineError(error: unknown): boolean {
  return error instanceof DavError && (error.code === 'unreachable' || error.code === 'rate_limited');
}
