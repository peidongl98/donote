import { defineStore } from 'pinia';
import { ref } from 'vue';

export interface ToastAction {
  label: string;
  run: () => void;
}

/** 极简全局提示：同一时刻只显示一条，新消息直接顶掉旧的；可带一个操作按钮（如「撤销」） */
export const useUiStore = defineStore('ui', () => {
  const message = ref('');
  const actionLabel = ref('');
  let actionRun: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function toast(text: string, duration = 2200, action?: ToastAction): void {
    message.value = text;
    actionLabel.value = action?.label ?? '';
    actionRun = action?.run ?? null;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      message.value = '';
      actionLabel.value = '';
      actionRun = null;
      timer = null;
    }, duration);
  }

  /** 点 toast 上的操作按钮（例如「撤销」）后执行并立即收起 */
  function runToastAction(): void {
    const run = actionRun;
    clear();
    if (run) run();
  }

  function clear(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    message.value = '';
    actionLabel.value = '';
    actionRun = null;
  }

  return { message, actionLabel, toast, runToastAction, clear };
});
