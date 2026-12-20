/**
 * 导出落盘：桌面端走系统保存对话框，浏览器退化成下载。
 *
 * 文本与二进制走同一条路：文本直接写字符串，二进制（.docx）先 base64 再过 Rust 落盘 ——
 * 面板只认一个 `save()`，不指望 WebView 里 `<a download>` 能弹出像样的另存为。
 */
import { toBase64 } from '@/utils/base64';

export interface SaveFilter {
  name: string;
  extensions: string[];
}

/** 分发结果：saved 落盘、shared 走了系统分享、canceled 用户取消 */
export type DeliverResult = 'saved' | 'shared' | 'canceled';

/**
 * 把批量导出的 ZIP 交给用户。
 *
 * 三条路，优先级的依据是「用户能不能立刻拿到文件」：
 *  1. 鸿蒙壳：注入了 DoNoteNative.shareFile —— 原生写沙箱临时文件、拉系统分享面板
 *     （微信 / QQ / 钉钉都在面板里），面板关闭即删临时文件，不留导出残留；
 *  2. Tauri（桌面 / Android）：桌面走系统保存对话框；Android 的 WebView 没有像样的
 *     另存为，改用 Web Share API 直接把文件交给系统分享，失败再退化成下载；
 *  3. 纯浏览器：<a download> 下载。
 */
export async function deliverFile(
  fileName: string,
  blob: Blob,
  mime = 'application/octet-stream',
): Promise<DeliverResult> {
  const { isTauriRuntime, isMobileShell } = await import('@/storage/transport');
  const file = new File([blob], fileName, { type: mime });

  // 鸿蒙：原生分享，分享完自动清理
  const harmony = (window as unknown as {
    DoNoteNative?: { shareFile?: (name: string, dataB64: string) => Promise<string> };
  }).DoNoteNative;
  if (harmony?.shareFile) {
    const { toBase64 } = await import('@/utils/base64');
    const reply = await harmony.shareFile(fileName, toBase64(await blob.arrayBuffer()));
    if (reply === 'canceled') return 'canceled';
    return 'shared';
  }

  // 安卓：原生桥直接落进系统下载目录（WebView 不实现 Web Share、<a download> 也会被忽略）
  const android = (window as unknown as {
    DoNoteAndroid?: { saveFile?: (name: string, dataB64: string) => string | Promise<string> };
  }).DoNoteAndroid;
  if (android?.saveFile) {
    const payload = toBase64(await blob.arrayBuffer());
    let reply: string;
    try {
      reply = String(await Promise.resolve(android.saveFile(fileName, payload)));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`导出失败：无法保存到下载目录${reason ? `（${reason}）` : ''}`);
    }
    if (reply === 'saved' || reply.startsWith('saved:')) return 'saved';
    if (reply === 'canceled') return 'canceled';
    if (reply.startsWith('error:')) {
      const reason = reply.slice('error:'.length).trim();
      throw new Error(`导出失败：${reason || '无法保存到下载目录'}`);
    }
    throw new Error(`导出失败：保存到下载目录失败${reply ? `（${reply}）` : ''}`);
  }

  if (isTauriRuntime()) {
    // 桌面：系统另存为，选好位置真正落盘
    if (!isMobileShell()) {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { invoke } = await import('@tauri-apps/api/core');
      const { toBase64 } = await import('@/utils/base64');
      const ext = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase() || 'bin';
      const target = await save({
        defaultPath: fileName,
        filters: [{ name: `${ext.toUpperCase()} 文件`, extensions: [ext] }],
      });
      if (typeof target !== 'string') return 'canceled';
      await invoke('write_bytes', { path: target, data: toBase64(await blob.arrayBuffer()) });
      return 'saved';
    }
    // Android（旧壳无原生桥）：Web Share 优先；系统都不支持时明确报错，不能退回被 WebView 忽略的下载再报成功
    if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return 'shared';
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return 'canceled';
        throw new Error(`导出失败：系统分享失败${(err as Error)?.message ? `（${(err as Error).message}）` : ''}`);
      }
    }
    throw new Error('导出失败：当前客户端不支持保存或分享文件，请更新应用后再试');
  }

  downloadBlob(fileName, blob);
  return 'saved';
}

export async function deliverZip(fileName: string, blob: Blob): Promise<DeliverResult> {
  return deliverFile(fileName, blob, 'application/zip');
}

function downloadBlob(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function saveFile(
  fileName: string,
  data: string | Blob,
  filter: SaveFilter,
): Promise<'saved' | 'canceled'> {
  const { isTauriRuntime } = await import('@/storage/transport');
  if (isTauriRuntime()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const { invoke } = await import('@tauri-apps/api/core');
    const target = await save({ defaultPath: fileName, filters: [filter] });
    if (typeof target !== 'string') return 'canceled';
    if (typeof data === 'string') {
      await invoke('write_text', { path: target, contents: data });
    } else {
      await invoke('write_bytes', { path: target, data: toBase64(await data.arrayBuffer()) });
    }
    return 'saved';
  }

  const blob = typeof data === 'string' ? new Blob([data], { type: 'text/plain;charset=utf-8' }) : data;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return 'saved';
}
