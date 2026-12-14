/**
 * 多选态。只保存三件事：在不在多选、选了谁、在哪一类列表里选。
 *
 * 具体操作（删除 / 移动 / 恢复 / 彻底删除）**不在这里**，由各视图交给
 * `BatchToolbar` 调 `services/batch`。这样 store 保持成一个纯状态容器，
 * 也不需要为了「笔记列表 / 文件夹 / 回收站」三套操作各写一遍分支。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

export type SelectionContext = 'notes' | 'folders' | 'trash';
/** 多选从哪发起。侧栏树与列表视图各自挂一个批量栏，靠它互斥，避免同时出现两个 */
export type SelectionSource = 'list' | 'sidebar';

export const useSelectionStore = defineStore('selection', () => {
  const mode = ref<'idle' | 'selecting'>('idle');
  const context = ref<SelectionContext>('notes');
  const source = ref<SelectionSource>('list');
  /** 每次改动都换一个新 Set：Vue 靠引用变化触发更新 */
  const selectedIds = ref<Set<string>>(new Set());
  /**
   * 范围选的锚点：最近一次单击 / 长按的那条。
   * Shift+点击从这里拉到目标位置，语义与资源管理器一致（替换成整段）。
   */
  const anchor = ref<string | null>(null);

  const selecting = computed(() => mode.value === 'selecting');
  const count = computed(() => selectedIds.value.size);
  const ids = computed(() => [...selectedIds.value]);

  function enterSelecting(next: SelectionContext, from: SelectionSource = 'list'): void {
    context.value = next;
    source.value = from;
    mode.value = 'selecting';
    selectedIds.value = new Set();
    anchor.value = null;
  }

  function exitSelecting(): void {
    mode.value = 'idle';
    selectedIds.value = new Set();
    anchor.value = null;
  }

  function toggle(id: string): void {
    const next = new Set(selectedIds.value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selectedIds.value = next;
    anchor.value = id;
  }

  /**
   * Shift+点击：把锚点到目标之间的这一段整段选中。
   *
   * 没有锚点（刚进多选、还没点过任何一条）时退化成单选那一条 —— 比什么都不做更像
   * 「我确实点了」。跨越列表顺序由调用方传进来的 `all` 决定，store 不猜。
   */
  function selectRange(all: string[], id: string): void {
    const from = anchor.value ? all.indexOf(anchor.value) : -1;
    const to = all.indexOf(id);
    if (from < 0 || to < 0) {
      toggle(id);
      return;
    }
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    selectedIds.value = new Set(all.slice(start, end + 1));
  }

  function selectAll(all: string[]): void {
    selectedIds.value = new Set(all);
  }

  function clear(): void {
    selectedIds.value = new Set();
  }

  /**
   * 只留仍然存在的 id。批量操作跑完之后列表会刷新，
   * 已经不在列表里的（被删掉、被移走的）要从选中集合里摘出去，
   * 否则工具栏会显示一个点不动的「已选 3 项」。
   */
  function retain(alive: string[]): void {
    const keep = new Set(alive);
    selectedIds.value = new Set([...selectedIds.value].filter((id) => keep.has(id)));
  }

  function has(id: string): boolean {
    return selectedIds.value.has(id);
  }

  return {
    mode,
    context,
    source,
    selectedIds,
    anchor,
    selecting,
    count,
    ids,
    enterSelecting,
    exitSelecting,
    toggle,
    selectRange,
    selectAll,
    clear,
    retain,
    has,
  };
});
