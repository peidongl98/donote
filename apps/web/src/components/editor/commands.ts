/**
 * 工具栏背后的一组动作。
 *
 * 能用 Milkdown 预设里现成命令的（加粗、标题、列表、表格增删…）一律调命令，
 * 不再手写一遍 ProseMirror 事务 —— 预设里已经处理了 storedMarks、输入规则、
 * 选区回退这些边界，重写只会引入新的分歧。
 *
 * 只有三件事预设里没有，才自己写：
 * 1. 任务清单：gfm 把 list_item 扩了个 checked 属性，但没有「切换」命令
 * 2. 思维导图：插入一个 language=mermaid 的代码块
 * 3. 删除当前行 / 列：gfm 只给了「删掉选中的单元格」
 */
import type { Editor } from '@milkdown/kit/core';
import { commandsCtx, editorViewCtx } from '@milkdown/kit/core';
import { callCommand } from '@milkdown/kit/utils';
import type { Node } from '@milkdown/kit/prose/model';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { EditorState, Transaction } from '@milkdown/kit/prose/state';
import { Selection } from '@milkdown/kit/prose/state';
import { redoDepth, undoDepth } from '@milkdown/kit/prose/history';
import { redoCommand, undoCommand } from '@milkdown/kit/plugin/history';
import {
  createCodeBlockCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInHeadingCommand,
} from '@milkdown/kit/preset/commonmark';
import {
  addColAfterCommand,
  addRowAfterCommand,
  createTable,
  selectColCommand,
  selectRowCommand,
  toggleStrikethroughCommand,
} from '@milkdown/kit/preset/gfm';
import {
  CellSelection,
  TableMap,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  selectedRect,
} from '@milkdown/kit/prose/tables';
import { lift, wrapIn } from '@milkdown/kit/prose/commands';
import { liftListItem, sinkListItem, wrapInList } from '@milkdown/kit/prose/schema-list';
import { mathEdit, writeMathBlock } from './math';
import { blockRange, collectOutline, mermaidBlockNode, outlineToMermaid } from './outline';
import { FLOW_TEMPLATE, serializeFlowchart } from './flowchart';

/** 当前光标处的样式快照，工具栏据此高亮 */
export interface ToolbarSnapshot {
  /** 0 = 正文，1–6 = 对应级标题 */
  heading: number;
  strong: boolean;
  emphasis: boolean;
  inlineCode: boolean;
  strikethrough: boolean;
  bulletList: boolean;
  orderedList: boolean;
  taskList: boolean;
  blockquote: boolean;
  codeBlock: boolean;
  mermaid: boolean;
  link: string | null;
  inTable: boolean;
  /** 光标在列表里的层级：0 = 不在列表；1 = 最外层。用来显示「第 N 级」与开关升降级按钮 */
  listDepth: number;
  /** 光标所在列表的种类；不在列表里为 null */
  listKind: 'bullet' | 'ordered' | 'task' | null;
  /** 还有没有可撤销 / 可重做的历史（顶栏那对按钮据此禁用） */
  canUndo: boolean;
  canRedo: boolean;
}

export const EMPTY_SNAPSHOT: ToolbarSnapshot = {
  heading: 0,
  strong: false,
  emphasis: false,
  inlineCode: false,
  strikethrough: false,
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  codeBlock: false,
  mermaid: false,
  link: null,
  inTable: false,
  listDepth: 0,
  listKind: null,
  canUndo: false,
  canRedo: false,
};

/**
 * 取一份工具栏快照。
 *
 * `current` 是刚刚发生的那次选区：Milkdown 的 selectionUpdated 在事务 apply 阶段回调，
 * 那时 `view.state` 还是上一份，位置相关的字段（列表层级、行内标记）必须用它。
 */
export function snapshotOf(view: EditorView, current?: Selection): ToolbarSnapshot {
  const { state } = view;
  const selection = current ?? state.selection;
  /*
   * 🔴 位置要夹在当前文档的范围内。listener 的 selectionUpdated 是**在事务 apply 阶段**回调的，
   * 那一刻 view.state 还是上一份，而 `current` 的位置是按新文档算的。碰上会改变文档长度的命令
   * （例如加完列表再把相邻两张合成一张），新位置会超出旧文档末尾，
   * `doc.rangeHasMark(from, to)` 直接抛 "Cannot read properties of undefined (reading 'nodeSize')"，
   * 崩在事件处理里 —— 事务已经生效、DOM 却没重画，表现成「点了没反应」。
   */
  const size = state.doc.content.size;
  const from = Math.min(selection.from, size);
  const to = Math.min(selection.to, size);
  const { $from } = selection;

  let heading = 0;
  let bulletList = false;
  let orderedList = false;
  let taskList = false;
  let blockquote = false;
  let codeBlock = false;
  let mermaid = false;
  /** 祖先链上一共套了几层列表 —— 就是「第几级」 */
  let listDepth = 0;
  let listKind: ToolbarSnapshot['listKind'] = null;

  let inTableNow = false;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    // 表格祖先：prosemirror-tables 的 tableRole 标记（行节点是 "row"）；用新选区的 $from 判断，
    // selectionUpdated 时 view.state 还是上一份选区，isInTable(state) 会读到旧位置
    if (node.type.spec.tableRole === 'row') inTableNow = true;
    switch (node.type.name) {
      case 'heading':
        heading = Number(node.attrs.level) || 0;
        break;
      case 'bullet_list':
        bulletList = true;
        listDepth += 1;
        if (listKind === null) listKind = 'bullet';
        break;
      case 'ordered_list':
        orderedList = true;
        listDepth += 1;
        if (listKind === null) listKind = 'ordered';
        break;
      case 'list_item':
        if (node.attrs.checked != null) {
          taskList = true;
          if (listKind === 'bullet') listKind = 'task';
        }
        break;
      case 'blockquote':
        blockquote = true;
        break;
      case 'code_block':
        codeBlock = true;
        mermaid = node.attrs.language === 'mermaid';
        break;
      default:
        break;
    }
  }

  const { marks } = state.schema;
  /** 空选区看光标处标记；有选区时要求整段都带这个标记，否则不算「命中」 */
  const hasMark = (name: string): boolean => {
    const type = marks[name];
    if (!type) return false;
    if (from === to) return (state.storedMarks ?? $from.marks()).some((m) => m.type === type);
    return state.doc.rangeHasMark(from, to, type);
  };

  let link: string | null = null;
  if (marks.link) {
    const anchor =
      from === to
        ? $from.marks().find((m) => m.type === marks.link)
        : state.doc.rangeHasMark(from, to, marks.link)
          ? state.doc.resolve(from).marks().find((m) => m.type === marks.link)
          : undefined;
    if (anchor) link = String(anchor.attrs.href ?? '');
  }

  return {
    heading,
    strong: hasMark('strong'),
    emphasis: hasMark('emphasis'),
    inlineCode: hasMark('inlineCode'),
    strikethrough: hasMark('strike_through'),
    bulletList,
    orderedList,
    taskList,
    blockquote,
    codeBlock,
    mermaid,
    link,
    inTable: inTableNow,
    listDepth,
    listKind,
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
  };
}

/* ============================ 预设命令 ============================ */

type CommandKey = Parameters<typeof callCommand>[0];

function run(editor: Editor | null, key: CommandKey, payload?: unknown): void {
  if (!editor) return;
  void editor.action(callCommand(key, payload));
}

export const setHeading = (e: Editor | null, level: number): void => {
  if (level === 0) run(e, turnIntoTextCommand.key);
  else run(e, wrapInHeadingCommand.key, level);
};

export const toggleStrong = (e: Editor | null): void => run(e, toggleStrongCommand.key);
export const toggleEmphasis = (e: Editor | null): void => run(e, toggleEmphasisCommand.key);
export const toggleStrike = (e: Editor | null): void => run(e, toggleStrikethroughCommand.key);
export const toggleInlineCode = (e: Editor | null): void => run(e, toggleInlineCodeCommand.key);

/** 撤销 / 重做。能不能按由快照里的 canUndo / canRedo 决定（那对按钮据此禁用） */
export const undo = (e: Editor | null): void => run(e, undoCommand.key);
export const redo = (e: Editor | null): void => run(e, redoCommand.key);

/**
 * 插入分割线，不留多余空段落。
 *
 * 预设的 `insertHrCommand` 是 `replaceSelectionWith(hr).insert(from, paragraph)` ——
 * 它在分割线**前面**塞一个空段落，空段落序列化成 `<br />`，于是每点一次 .md 里就多一行
 * （实测见 docs/editor-audit.md P2-7）。这里改为：
 *   1. 只把分割线插进选区（与预设一致，句尾 / 段中 / 空文档都走 ProseMirror 自己的拆分）；
 *   2. 在同一个事务里找到刚插进去的那条分割线；
 *   3. **只有当它已经是文末最后一个节点时**，才在它后面补一个空段落给光标落脚 ——
 *      落在文末的空段落序列化时本来就不写成 `<br />`（证据：空文档点分割线落盘只有 `***`，
 *      末尾回车一次落盘只有那一段）。后面本来就有段落时什么都不补，光标直接落到那一段。
 *
 * 空段落既没有被删、也没有动 `preserveEmptyLine`，其余空段落逻辑一个字节没改。
 */
export const insertHr = (e: Editor | null): void => {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const hr = state.schema.nodes.hr;
    const paragraph = state.schema.nodes.paragraph;
    if (!hr || !paragraph) return;

    const { from } = state.selection;
    const tr = state.tr.replaceSelectionWith(hr.create());

    // 同一次事务只插了一条分割线，取离原光标最近的那条（父节点的拆分会让位置前后挪）
    let at = -1;
    tr.doc.descendants((node, pos) => {
      if (node.type !== hr) return;
      if (at < 0 || Math.abs(pos - from) < Math.abs(at - from)) at = pos;
    });
    if (at < 0) return;

    const filler = at + 1 >= tr.doc.content.size;
    if (filler) tr.insert(at + 1, paragraph.create());
    tr.setSelection(Selection.near(tr.doc.resolve(at + (filler ? 2 : 1)), 1));
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });
};

/** 当前选区是否落在名为 name 的祖先块里（不看自己那一层之下的兄弟） */
function insideOf(view: EditorView, name: string): boolean {
  const { $from } = view.state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === name) return true;
  }
  return false;
}

/**
 * 从 pos 处的节点往里钻，返回第一个「能落光标」的文本位置（pos 处的节点不是块级节点就返回 null）。
 *
 * 表格是 table → row → cell → paragraph 这样的嵌套，光标要落进最里层那段；
 * `Selection.findFrom` 不看这一层，所以才要自己走。
 */
function firstTextPosIn(doc: Node, pos: number): number | null {
  let at = pos;
  for (let depth = 0; depth < 8; depth += 1) {
    const node = doc.resolve(at).nodeAfter;
    if (!node) return null;
    if (node.isTextblock) return at + 1;
    at += 1;
  }
  return null;
}

/**
 * 引用开关。
 *
 * 预设的 `wrapInBlockquoteCommand` 就是 ProseMirror 的 `wrapIn` —— **只包不切**：
 * 连点 3 次会一路嵌套成 `> > >`，而且没有任何退路（实测见 docs/editor-audit.md P0-2）。
 * 这里补上另一半：已经在引用里就 `lift` 出来，不在才包。`lift` 会把只剩空壳的引用块一并收走。
 */
export const toggleBlockquote = (e: Editor | null): void => {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const blockquote = view.state.schema.nodes.blockquote;
    if (!blockquote) return;
    const command = insideOf(view, 'blockquote') ? lift : wrapIn(blockquote);
    command(view.state, view.dispatch, view);
    view.focus();
  });
};

/**
 * 列表开关（无序 / 有序共用一个）。
 *
 * 三个坑，都是实测出来的：
 *
 * 1. 预设的 `wrapInBulletList` / `wrapInOrderedList` 用的是 `wrapIn` —— 它只处理
 *    **一个**文本块。选中三段一起点，`findWrapping` 直接失败，**什么都不发生**。
 *    这里改用 `wrapInList`：整段选区包成一张列表，三条就是 1. 2. 3.。
 * 2. 已经在列表里时 `wrapIn` 也失败（`findWrappingOutside` 返回 null），第 2 次点击
 *    毫无反应，用户以为按钮坏了。补上另一半：`liftListItem` 把选中的条目提出来。
 * 3. 分几次给相邻段落加列表，会得到**好几张** `ol` —— 每张各自从 1 开始编号，
 *    看起来就是「加了列表却不接着排」。包装完把顶层相邻的同类型列表合成一张。
 *
 * 判据是「在任意列表里」而不是「在这一种列表里」，这样任何一次点击都不会再往里套一层。
 */
function toggleList(e: Editor | null, name: 'bullet_list' | 'ordered_list'): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const list = state.schema.nodes[name];
    const item = state.schema.nodes.list_item;
    if (!list || !item) return;

    const inList = insideOf(view, 'bullet_list') || insideOf(view, 'ordered_list');
    const command = inList ? liftListItem(item) : wrapInList(list);
    const applied = command(state, (tr) => {
      // 取消列表时不需要合并；加上列表才可能造出「两张挨着的 ol」
      if (!inList) joinSiblingLists(tr);
      view.dispatch(tr);
    }, view);
    if (applied) view.focus();
  });
}

/**
 * 把顶层相邻的同类型列表合成一张。
 *
 * 为什么必须做：Markdown 里 `1. / 2. / 3.` 连着写就是**一张**列表；而分两次操作
 * 得到的两张 `ol` 在 HTML 里各自从 1 编号，视觉上就成了 1. 1. 1.。
 * 合并之后编号才连续，也才和落盘的 Markdown 一致（否则存回去是两张表，下次打开还是断的）。
 */
function joinSiblingLists(tr: Transaction): void {
  const isList = (node: Node): boolean => node.type.name === 'bullet_list' || node.type.name === 'ordered_list';
  const spots: number[] = [];
  let prev: Node | null = null;
  tr.doc.forEach((child, offset) => {
    if (prev && isList(prev) && child.type.name === prev.type.name) spots.push(offset);
    prev = child;
  });
  // 从后往前 join：先并后面的，前面的位置就不会被前一次的合并挪掉
  for (let i = spots.length - 1; i >= 0; i -= 1) tr.join(spots[i]);
}

export const toggleBulletList = (e: Editor | null): void => toggleList(e, 'bullet_list');
export const toggleOrderedList = (e: Editor | null): void => toggleList(e, 'ordered_list');

/* ---------------------------- 列表层级 ---------------------------- */

/**
 * 列表最多 9 级（与 Word 一致）。第 10 级 Tab 不再生效 —— 再缩下去行宽就没了，
 * 也不会有任何新的视觉区分（样式最多只画到第 9 层，见 styles/list-style.css）。
 */
export const MAX_LIST_DEPTH = 9;

/** 光标在列表里的层数：0 = 不在列表里，1 = 最外层 */
export function listDepthOf(state: EditorState): number {
  const { $from } = state.selection;
  let depth = 0;
  for (let d = $from.depth; d > 0; d -= 1) {
    const name = $from.node(d).type.name;
    if (name === 'bullet_list' || name === 'ordered_list') depth += 1;
  }
  return depth;
}

/** Tab：降一级。不在列表里返回 false（把 Tab 让回去做它本来该做的事） */
export function sinkListCmd(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const item = state.schema.nodes.list_item;
  if (!item) return false;
  const depth = listDepthOf(state);
  if (depth === 0) return false;
  // 到顶了：吃掉这次按键但什么都不做，免得 Tab 跑出去切焦点
  if (depth >= MAX_LIST_DEPTH) return true;
  if (sinkListItem(item)(state, dispatch)) return true;
  /*
   * 条目前面没有兄弟时 `sinkListItem` 会失败（它得挂到前一条底下，没有前一条就无处可挂）。
   * 这时**不能把 Tab 漏出去** —— 漏出去焦点就跑到工具栏 / 块手柄上，看着像「按 Tab 跳走了」。
   * 吃掉按键、什么都不做，和 Word 里在首条按 Tab 的表现一致。
   */
  return dispatch !== undefined;
}

/** Shift+Tab：升一级（第 1 级时整条退出列表，这是 ProseMirror 的既有行为） */
export function liftListCmd(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const item = state.schema.nodes.list_item;
  if (!item) return false;
  if (listDepthOf(state) === 0) return false;
  return liftListItem(item)(state, dispatch);
}

/**
 * 整条上下移动（含它的子级）。
 *
 * 「整条」= 光标所在的那个 `list_item` 连同它下面的子列表一起，在**同一个父列表**里
 * 与前 / 后一个兄弟交换。到顶或到底时吃掉按键不动 —— 不在这一层里跨父级搬运，
 * 那是另一种操作（改变层级），交给 Tab / Shift+Tab。
 */
export function moveListCmd(dir: -1 | 1) {
  return (state: EditorState, dispatch?: (tr: Transaction) => void): boolean => {
    const { $from } = state.selection;
    let depth = -1;
    for (let d = $from.depth; d > 0; d -= 1) {
      if ($from.node(d).type.name === 'list_item') {
        depth = d;
        break;
      }
    }
    if (depth < 1) return false;

    const parentIndex = depth - 1;
    const parent = $from.node(parentIndex);
    const index = $from.index(parentIndex);
    const pos = $from.before(depth);
    const node = state.doc.nodeAt(pos);
    if (!node) return false;

    const target = index + dir;
    if (target < 0 || target >= parent.childCount) return true; // 已经在头 / 尾
    if (!dispatch) return true;

    // 光标在条目内的相对位置，移动后落回同一处，不用重新点
    const offset = $from.pos - pos;
    const tr = state.tr;
    let landed: number;
    if (dir < 0) {
      const prev = parent.child(index - 1);
      const start = pos - prev.nodeSize;
      tr.replaceWith(start, pos + node.nodeSize, [node, prev]);
      landed = start + offset;
    } else {
      const next = parent.child(index + 1);
      tr.replaceWith(pos, pos + node.nodeSize + next.nodeSize, [next, node]);
      landed = pos + next.nodeSize + offset;
    }
    tr.setSelection(Selection.near(tr.doc.resolve(landed), 1));
    dispatch(tr.scrollIntoView());
    return true;
  };
}

/** 工具栏 / 斜杠菜单调用的版本（只是把 cmd 包一层，动作仍然只有一份） */
function runOnView(e: Editor | null, cmd: (state: EditorState, dispatch: (tr: Transaction) => void) => boolean): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    if (cmd(view.state, view.dispatch)) view.focus();
  });
}

export const sinkList = (e: Editor | null): void => runOnView(e, sinkListCmd);
export const liftList = (e: Editor | null): void => runOnView(e, liftListCmd);
export const moveListUp = (e: Editor | null): void => runOnView(e, moveListCmd(-1));
export const moveListDown = (e: Editor | null): void => runOnView(e, moveListCmd(1));

/**
 * 起一个三级骨架（斜杠菜单的「多级列表」）。
 *
 * 只造结构、不写字：空条目的 Markdown 是合法的（`1.` 后面没有内容），
 * 用户在光标处接着输入就是在第 1 级。
 */
export function insertMultiList(e: Editor | null): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { ordered_list: list, list_item: item, paragraph: para } = state.schema.nodes;
    if (!list || !item || !para) return;

    const empty = () => para.create();
    const third = list.create(null, [item.create(null, [empty()])]);
    const second = list.create(null, [item.create(null, [empty(), third])]);
    const first = list.create(null, [item.create(null, [empty(), second])]);

    const tr = state.tr.replaceSelectionWith(first).scrollIntoView();
    // 光标落到第一条的文字上（`replaceSelectionWith` 之后位置就是插入点 +1）
    const at = tr.selection.from;
    tr.setSelection(Selection.near(tr.doc.resolve(Math.min(at, tr.doc.content.size)), 1));
    view.dispatch(tr);
    view.focus();
  });
}

/** 代码块开关。预设里只有「转成代码块」，转回来要自己判断当前在不在里面 */
export const toggleCodeBlock = (e: Editor | null, inCodeBlock: boolean): void => {
  if (inCodeBlock) run(e, turnIntoTextCommand.key);
  else run(e, createCodeBlockCommand.key);
};

/**
 * 插入表格，并把光标放进**第一个单元格**。
 *
 * 预设的 `insertTableCommand` 用 `Selection.findFrom(resolve(from), 1, true)` 找落点；
 * 前面还有段落时那个位置本身就是合法的文本位置，于是光标被留在前一段里，
 * `state.inTable` 为 false → 工具栏的表格操作整行不渲染 → 用户以为「增删行列不能用」
 * （见 docs/editor-audit.md P0-3）。命令本身没错，是落点不对，所以这里自己放光标。
 *
 * 表格节点用预设的 `createTable` 造（它需要 ctx），行列结构、对齐属性都跟预设一致。
 */
export const insertTable = (e: Editor | null, row = 3, col = 3): void => {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { from } = state.selection;
    const tr = state.tr.replaceSelectionWith(createTable(ctx, row, col));
    const pos = firstTextPosIn(tr.doc, from);
    if (pos !== null) tr.setSelection(Selection.near(tr.doc.resolve(pos), 1));
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });
};
export const addRowAfter = (e: Editor | null): void => run(e, addRowAfterCommand.key);
export const addColAfter = (e: Editor | null): void => run(e, addColAfterCommand.key);
export const strike = (e: Editor | null): void => run(e, toggleStrikethroughCommand.key);

/* ============================ 自写命令 ============================ */

/** 把选区或光标处的所有文本节点换成普通文本，用于「清除格式」 */
export const clearFormat = (e: Editor | null): void => {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { from, to, empty } = state.selection;
    if (empty) {
      // 空选区：清掉「接下来要输入的字符」的待定标记
      view.dispatch(state.tr.setStoredMarks([]));
      return;
    }
    view.dispatch(state.tr.removeMark(from, to));
  });
};

/**
 * 任务清单开关。
 *
 * gfm 里任务项就是 list_item 的 checked 属性（null = 普通项）。三种情形：
 * 已在任务项里 → 整条 `liftListItem` 提出列表（回正文）；在普通列表项里 → 改成任务项；
 * 不在列表里 → 先包成无序列表再改。
 *
 * 🔴 「已在任务项里」不能只把 checked 清成 null —— 那样条目还留在列表里，
 * 用户看到的是「点第二次没回到正文」，等于没有取消路径（实测见 docs/editor-audit.md P1-6）。
 */
export function toggleTaskList(e: Editor | null): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const listItem = view.state.schema.nodes.list_item;
    const bulletList = view.state.schema.nodes.bullet_list;
    if (!listItem || !bulletList) return;

    const findItem = (): { pos: number; checked: unknown } | null => {
      const { $from } = view.state.selection;
      for (let depth = $from.depth; depth > 0; depth -= 1) {
        const node = $from.node(depth);
        if (node.type === listItem) return { pos: $from.before(depth), checked: node.attrs.checked };
      }
      return null;
    };

    const current = findItem();
    if (current && current.checked != null) {
      liftListItem(listItem)(view.state, view.dispatch, view);
      view.focus();
      return;
    }

    let item = current;
    if (!item) {
      if (!wrapInList(bulletList)(view.state, view.dispatch)) return;
      item = findItem();
      if (!item) return;
    }

    const node = view.state.doc.nodeAt(item.pos);
    if (!node) return;
    view.dispatch(view.state.tr.setNodeMarkup(item.pos, undefined, { ...node.attrs, checked: false }));
    view.focus();
  });
}

/** 思维导图的初始骨架：先给一份能直接看到效果的模板，再让用户改 */
export const MERMAID_TEMPLATE = `mindmap
  root((中心主题))
    分支一
      子项
    分支二
    分支三`;

/** 在当前光标处插入一个 language=mermaid 的围栏代码块 */
export function insertMermaid(e: Editor | null): void {
  writeMermaidBlock(e, MERMAID_TEMPLATE);
}

/**
 * 插入一张流程图（`flowchart`）。
 *
 * 和思维导图是两种图：导图只表达从属，流程图能任意两个节点连线。模板直接给三个节点两条边，
 * 打开面板就能看到「摆好的样子」，不用先读语法。
 */
export function insertFlowchart(e: Editor | null): void {
  writeMermaidBlock(e, serializeFlowchart(FLOW_TEMPLATE));
}

function writeMermaidBlock(e: Editor | null, text: string): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const codeBlock = state.schema.nodes.code_block;
    if (!codeBlock) return;
    const node = codeBlock.create({ language: 'mermaid' }, state.schema.text(text));
    view.dispatch(state.tr.replaceSelectionWith(node).scrollIntoView());
    view.focus();
  });
}

/** 一次「转成另一种形态」的结果。`empty` 与 `none` 要分开，好给用户不同的说明 */
export type ConvertResult = 'ok' | 'empty' | 'none';

/**
 * 把光标 / 选区覆盖的**列表或标题**整块换成一张思维导图。
 *
 * 这是「内容 → 导图」的唯一入口：用户的笔记本来是一份大纲，不想手抄一遍到导图里。
 * 换过去之后仍然是一个 ```mermaid 代码块，跟手点「思维导图」插入的东西没有任何区别 ——
 * 点开就是可视化编辑器，改完再转回列表也行得通（见 convertToList）。
 */
export function convertToMindmap(e: Editor | null): ConvertResult {
  if (!e) return 'none';
  return e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { from, to } = blockRange(state);
    const items = collectOutline(state, from, to);
    if (!items) return 'empty';

    const node = mermaidBlockNode(state.schema, outlineToMermaid(items));
    if (!node) return 'none';
    view.dispatch(state.tr.replaceWith(from, to, node).scrollIntoView());
    view.focus();
    return 'ok';
  });
}

/**
 * 在当前光标处插入一个空的块级公式，并把编辑面板打开。
 *
 * 与「思维导图」不同的是这里多开一步面板：思维导图自带模板，插完就有图看；
 * 空公式在正文里只有一行「点击输入公式」，不直接把面板推出来，用户得先猜一下要点它。
 */
export function insertMath(e: Editor | null): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const block = view.state.schema.nodes.math_block;
    const empty = block?.createAndFill();
    if (!block || !empty) return;

    const tr = view.state.tr.replaceSelectionWith(empty).scrollIntoView();
    view.dispatch(tr);
    view.focus();

    // 插入后从新文档里把自己的那一块找回来。不走位置映射：块级节点插进段落中间时会把段落
    // 劈成两半，闭合标签也要占位，映射出来的下标会偏一格；`replaceSelectionWith` 是原样搬运，
    // 节点对象还是同一个引用，直接认它最稳。
    let pos = -1;
    tr.doc.nodesBetween(0, tr.doc.content.size, (node, at) => {
      if (node !== empty) return undefined;
      pos = at;
      return false;
    });
    if (pos < 0) return;

    mathEdit.value = { latex: '', display: true, apply: (next) => writeMathBlock(view, pos, next) };
  });
}

/**
 * 光标所在单元格：单元格节点位置、它所在的行列号、以及表格自己的映射表。
 *
 * 按 `$from`（光标那一头）走，不看选区另一头 —— 「删除本行 / 本列」的「本」是**光标**，
 * 选区被拉成整列 / 整表时也照样锚在光标那一格。
 */
function cursorCell(state: EditorState): { pos: number; map: TableMap; row: number } | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 1; depth -= 1) {
    const node = $from.node(depth);
    const role = node.type.spec.tableRole;
    // 单元格 → 行 → 表：三层都认 tableRole，不靠名字（gfm 的行有两种节点类型）
    if (role !== 'cell' && role !== 'header_cell') continue;
    const table = $from.node(depth - 2);
    const tableStart = $from.start(depth - 2);
    const map = TableMap.get(table);
    const pos = $from.before(depth);
    return { pos, map, row: map.findCell(pos - tableStart).top };
  }
  return null;
}

/**
 * 删行 / 删列的结果。「不行」的两种原因要分开，好给用户一句人话。
 */
export type RemoveResult =
  /** 删掉了 */
  | 'ok'
  /** 光标不在表格里（或整篇被全选） */
  | 'none'
  /** 光标在表头行：gfm 的表必须有一行表头，删了表就不成立 */
  | 'header'
  /** 只剩这一行 / 这一列了，再删表格结构不成立 */
  | 'last';

/**
 * 删除**光标所在的那一行**（「删除本行」）。
 *
 * 🔴 不能直接 `deleteRow(state, dispatch)` —— 两处会坏：
 *
 * 1. **表头行**。gfm 的表格是 `table_header_row table_row+`：表头行是**独立节点类型**、
 *    而且内容表达式要求它必须存在且在前面。prosemirror-tables 不认识这个类型，
 *    删表头行等于拼出一个 schema 不成立的文档，实测结果是**表头被清空、表格凭空多出一行**
 *    （插入表格后光标本来就落在第一个单元格 = 表头行，所以一插完就点「删除本行」必现）。
 * 2. **最后一行正文**。正文行也至少留一行，删光了同样只剩一个表头行。
 *
 * 「本行」的语义就是光标那一行，所以先把选区收成光标所在的那一格：
 * 选区被拉成整列 / 整表时，`selectedRect` 的 top 与光标所在行不是一回事。
 */
export function removeRow(e: Editor | null): RemoveResult {
  if (!e) return 'none';
  return e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    if (!isInTable(state)) return 'none';
    const at = cursorCell(state);
    if (!at) return 'none';
    if (at.row === 0) return 'header';
    if (at.map.height < 3) return 'last';

    // 只把选区挪到光标那一格，文档一个字节没动
    const anchored = state.apply(state.tr.setSelection(CellSelection.create(state.doc, at.pos)));
    if (!deleteRow(anchored, view.dispatch)) return 'none';
    view.focus();
    return 'ok';
  });
}

/** 删除**光标所在的那一列**（「删除本列」）。表头行上的划列是合法的，只有「一列也不能再少」要挡。 */
export function removeCol(e: Editor | null): RemoveResult {
  if (!e) return 'none';
  return e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    if (!isInTable(state)) return 'none';
    const at = cursorCell(state);
    if (!at) return 'none';
    if (at.map.width < 2) return 'last';

    const anchored = state.apply(state.tr.setSelection(CellSelection.create(state.doc, at.pos)));
    if (!deleteColumn(anchored, view.dispatch)) return 'none';
    view.focus();
    return 'ok';
  });
}

export function dropTable(e: Editor | null): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    if (isInTable(view.state)) deleteTable(view.state, view.dispatch);
  });
}

/** 光标所在单元格的表格位置：表格节点、表内容起点、第几行第几列 */
function cellAt(state: EditorState): { table: Node; tableStart: number; col: number; row: number } | null {
  if (!isInTable(state)) return null;
  // 用 prosemirror-tables 自己的换算（selectionCell + findCell），单元格选区也认。
  // 别自己拿 $from.pos 减去内容起点去查 findCell —— 那要求「单元格节点的起点」，
  // 传任意正文位置会直接抛 RangeError: No cell with offset N found。
  const rect = selectedRect(state);
  return { table: rect.table, tableStart: rect.tableStart, col: rect.left, row: rect.top };
}

export type ColumnAlign = 'left' | 'center' | 'right';

/**
 * 把光标所在的那一列整体设为对齐。
 *
 * 🔴 不能只设当前单元格：.md 里的对齐记号（`:---:`）取自**表头行**的 alignment ——
 * `@milkdown/preset-gfm` 的 `table.toMarkdown` 只读第一行单元格。只改正文单元格会
 * 「看着变了、存下来没变」。整列一起设，既跟 Notion 一致，也保证落盘正确。
 */
export function alignColumn(e: Editor | null, alignment: ColumnAlign): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const at = cellAt(state);
    if (!at) return;

    const map = TableMap.get(at.table);
    const tr = state.tr;
    for (let row = 0; row < map.height; row += 1) {
      const pos = at.tableStart + map.positionAt(row, at.col, at.table);
      const cell = tr.doc.nodeAt(pos);
      if (!cell) continue;
      tr.setNodeMarkup(pos, undefined, { ...cell.attrs, alignment });
    }
    view.dispatch(tr);
    view.focus();
  });
}

/** 选中光标所在的整行 / 整列（选中后「对齐」会作用于整行，也方便整行删除） */
export const selectRowAt = (e: Editor | null): void => {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    if (!isInTable(view.state)) return;
    const at = cellAt(view.state);
    if (!at) return;
    ctx.get(commandsCtx).call(selectRowCommand.key, { index: at.row });
    view.focus();
  });
};

export const selectColAt = (e: Editor | null): void => {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    if (!isInTable(view.state)) return;
    const at = cellAt(view.state);
    if (!at) return;
    ctx.get(commandsCtx).call(selectColCommand.key, { index: at.col });
    view.focus();
  });
};

/** 插入链接：先给选区套上链接标记；没有选区就先插入链接文字再选中它 */
export function applyLink(e: Editor | null, href: string): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const link = state.schema.marks.link;
    if (!link) return;
    const { from, to, empty } = state.selection;
    const text = empty ? href : state.doc.textBetween(from, to);
    const mark = link.create({ href });
    const tr = empty
      ? state.tr.replaceSelectionWith(state.schema.text(text, [mark]))
      : state.tr.removeMark(from, to, link).addMark(from, to, mark);
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });
}

export function removeLink(e: Editor | null): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const link = state.schema.marks.link;
    if (!link) return;
    const { from, to, empty } = state.selection;
    if (empty) return;
    view.dispatch(state.tr.removeMark(from, to, link));
    view.focus();
  });
}

/**
 * 插入一条 `[[笔记名]]` 链接（工具栏的「链接到笔记」）。
 *
 * 选中文字时把那串文字当作笔记名（`选中「框架笔记」→ 点一下 → [[框架笔记]]`），
 * 没选区时插入完整的一对括号并把光标停在正中间，接着打字就是补全。
 *
 * 🔴 落盘只写名字、不写路径；并且**必须清掉插入范围内的行内标记** ——
 *    选区上带着 link / 加粗标记时，插进去的是 `[[[文字](url)]]` 或 `[[**文字**]]`，
 *    正则认不出、序列化也把 `[[…]]` 拆散，等于把链接写坏。
 */
export function insertWikilink(e: Editor | null, name: string): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { from, to, empty } = state.selection;
    // 填了名字就用名字；没填且选中了文字，就把选中的那串文字当名字
    const label = name.trim() || (empty ? '' : state.doc.textBetween(from, to).trim());
    if (!label) {
      /*
       * 没名字也没选区：只插入开头的 `[[`，光标停在它后面，接着打字就是补全查询。
       * 不能预先补上闭合的 `]]` —— 每敲一个字文档都形如 `[[查询|]]`，会被当成
       * 「已经写完的链接」，补全菜单按“不在旧链接里弹菜单”的规则立刻收起。
       * 选中候选时，查询词连同 `[[` 一起换成 `[[名字]]`（见 WikilinkMenu.confirm）。
       */
      const text = '[[';
      const tr = state.tr.insertText(text, from, to);
      if (!empty) tr.removeMark(from, from + text.length);
      tr.setSelection(Selection.near(tr.doc.resolve(from + text.length)));
      view.dispatch(tr.scrollIntoView());
      view.focus();
      return;
    }
    const text = `[[${label}]]`;
    const tr = state.tr.insertText(text, from, to);
    // 插入会沿用原位置的标记（加粗 / 链接），必须清掉，否则 `[[**文字**]]` 认不出来
    tr.removeMark(from, from + text.length);
    /*
     * 有名字时把光标放在闭合括号**之后**。
     * 放到 `[[` 后面（`[[|名字]]`）会让补全菜单立刻弹出来，要求再手动选一次；
     * 选了之后 `[[名字]]` 还会被替换成 `[[新名]]名字]]`，显示从页面块退化成蓝色行内链接。
     */
    tr.setSelection(Selection.near(tr.doc.resolve(from + text.length)));
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });
}

/**
 * 在光标处插入一张图片（阶段 5 上传完成后调用）。
 *
 * 返回 Promise：派发文档变更是一次异步 action，调用方要等它落地才能读到新正文
 * （插图之后紧接着上报 / 保存，见 NoteEditor.placeImage）。
 */
export async function insertImage(e: Editor | null, src: string, alt: string): Promise<void> {
  if (!e || !src) return;
  await e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const image = state.schema.nodes.image;
    if (!image) return;
    const node = image.create({ src, alt });
    view.dispatch(state.tr.replaceSelectionWith(node).scrollIntoView());
    view.focus();
  });
}

/* ============================ 块级操作（左侧 ⋮⋮ 手柄用） ============================ */

/**
 * 顶层的块。`start` 一定是 `doc` 直接子节点的起点（手柄用 `$pos.before(1)` 算出来的），
 * 所以这里直接 `nodeAt` 就能拿到那一段。
 */
function blockAt(state: EditorState, start: number): Node | null {
  const node = state.doc.nodeAt(start);
  return node ?? null;
}

/** 删除整块。只剩一块时换成空段落 —— doc 的内容约束是 block+，不能真的删空 */
export function deleteBlockAt(e: Editor | null, start: number): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const node = blockAt(state, start);
    if (!node) return;
    const tr = state.tr;
    if (state.doc.childCount === 1) {
      const paragraph = state.schema.nodes.paragraph;
      if (!paragraph) return;
      tr.replaceWith(start, start + node.nodeSize, paragraph.create());
    } else {
      tr.delete(start, start + node.nodeSize);
    }
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });
}

/** 在整块之后插入一份副本 */
export function duplicateBlockAt(e: Editor | null, start: number): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const node = blockAt(state, start);
    if (!node) return;
    const copy = node.type.create(node.attrs, node.content, node.marks);
    view.dispatch(state.tr.insert(start + node.nodeSize, copy).scrollIntoView());
    view.focus();
  });
}

/** 「转为」的目标类型 */
export type BlockKind =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'blockquote'
  | 'codeBlock'
  | 'bullet'
  | 'ordered';

/**
 * 把整块转成另一种块。
 *
 * 文本块（段落 / 标题）保留行内内容与标记；其余（引用 / 列表 / 表格 / 分割线）拍平成纯文本
 * —— 「转为」是结构转换，不是格式转换，拍平之后落盘一定是对应的标准写法。
 */
export function convertBlockAt(e: Editor | null, start: number, kind: BlockKind): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const nodes = state.schema.nodes;
    const node = blockAt(state, start);
    if (!node || !nodes.paragraph) return;

    const text = node.textBetween(0, node.content.size, '\n', '\n');
    const inline = node.isTextblock ? node.content : text ? state.schema.text(text) : null;
    const para = () => nodes.paragraph!.create(null, inline);

    let next: Node;
    switch (kind) {
      case 'h1':
      case 'h2':
      case 'h3':
        if (!nodes.heading) return;
        next = nodes.heading.create({ level: Number(kind.slice(1)) }, inline);
        break;
      case 'blockquote':
        if (!nodes.blockquote) return;
        next = nodes.blockquote.create(null, para());
        break;
      case 'codeBlock':
        if (!nodes.code_block) return;
        next = nodes.code_block.create(null, text ? state.schema.text(text) : null);
        break;
      case 'bullet':
      case 'ordered': {
        const list = kind === 'bullet' ? nodes.bullet_list : nodes.ordered_list;
        if (!list || !nodes.list_item) return;
        next = list.create(null, nodes.list_item.create(null, para()));
        break;
      }
      default:
        next = para();
    }

    view.dispatch(state.tr.replaceWith(start, start + node.nodeSize, next).scrollIntoView());
    view.focus();
  });
}

/**
 * 把一整块挪到另一个块边界上（块级手柄拖动排序用）。
 *
 * `target` 是**当前文档**里的一个顶层块边界（0 = 最前，`doc.content.size` = 最后），
 * 由调用方从 `posAtCoords` 换算出来。落点在自己内部或原地 → 不动作。
 *
 * 删 + 插放在**同一个事务**里：中间那一瞬文档是空的也不会有别的东西看到它；
 * 撤销一次就整体退回原位，不会留下「删掉了但没插回去」的中间态。
 */
export function moveBlock(e: Editor | null, start: number, target: number): void {
  if (!e) return;
  void e.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const node = blockAt(state, start);
    if (!node) return;
    const end = start + node.nodeSize;
    if (target > start && target < end) return; // 落在自己身上
    if (target === start || target === end) return; // 原地

    const tr = state.tr.delete(start, end);
    // 删掉之后，后面的位置整体前移了 nodeSize
    tr.insert(target > end ? target - node.nodeSize : target, node);
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });
}
