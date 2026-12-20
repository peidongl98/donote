/**
 * 乐观更新执行器：界面先到位，网盘的读改写放后台慢慢跑。
 *
 * 坚果云免费版按 3.2 秒一个请求排队，删一篇笔记要「读正文 → 写回收站副本 → 删原文 → 搬附件」，
 * 删文件夹还要先列一遍 `.trash` 避重名 —— 串行下来要等十几秒，期间界面没有任何反馈。
 * 这里把顺序反过来：
 *   1. 立刻把目标路径记进占位表并触发一次重载，数据层会把它们从所有列表里过滤掉 —— 条目瞬间消失；
 *   2. 真正的请求在后台照旧跑；
 *   3. 跑完（成功或失败）摘掉占位再重载：成功时数据里已经没了；失败时条目回到列表。
 * 成功 / 失败各给一句提示，失败时带上原因（被限流 503 与代码坏了对用户是两件事）。
 */
import { DavError } from '@/storage/notes';
import { clearRemoval, markRemoval } from '@/storage/pending-removal';
import { useSyncStore } from '@/stores/sync';
import { useUiStore } from '@/stores/ui';

export interface BackgroundTask {
  /** 要立刻从界面藏起来的路径（解码后的 rel；文件夹就是目录路径） */
  paths: string[];
  /** 整棵子树一起藏（删文件夹） */
  tree?: boolean;
  /** 真正的动作，后台执行（删除 / 彻底删除 / 恢复） */
  run: () => Promise<unknown>;
  /** 成功提示（不给就不弹） */
  done?: string;
  /** 成功后提供「撤销」动作（显示 5s 的 toast 按钮） */
  undo?: () => Promise<unknown> | unknown;
  /** 失败提示前缀，默认「删除失败，已恢复」 */
  fail?: string;
}

/** 立刻隐藏目标，后台执行；结束（无论成败）后自动让界面与数据重新对齐 */
export function runOptimistic(job: BackgroundTask): void {
  const sync = useSyncStore();
  const ui = useUiStore();
  for (const path of job.paths) markRemoval(path, job.tree);
  sync.bumpData();
  void (async () => {
    try {
      await job.run();
      if (job.done) {
        if (job.undo) {
          const undo = job.undo;
          ui.toast(job.done, 5000, {
            label: '撤销',
            run: () => {
              void (async () => {
                try {
                  await undo();
                  sync.bumpData();
                  ui.toast('已撤销', 2200);
                } catch (undoErr) {
                  const reason = undoErr instanceof DavError ? undoErr.message : undoErr instanceof Error ? undoErr.message : '';
                  ui.toast(reason ? `撤销失败：${reason}` : '撤销失败', 3600);
                }
              })();
            },
          });
        } else {
          ui.toast(job.done, 2400);
        }
      }
    } catch (err) {
      const prefix = job.fail ?? '删除失败，已恢复';
      const reason = err instanceof DavError ? err.message : '';
      ui.toast(reason ? `${prefix}：${reason}` : prefix, 3600);
    } finally {
      for (const path of job.paths) clearRemoval(path);
      sync.bumpData();
    }
  })();
}
