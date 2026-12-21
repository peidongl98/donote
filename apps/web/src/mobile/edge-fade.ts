/**
 * 移动端边缘文字渐隐。
 *
 * 给可滚动容器按溢出/滚动位置打状态类：
 *   纵向：is-fade-top / is-fade-bottom（.m-body / .m-share-sheet）—— 底部菜单（.m-sheet）不做渐隐
 *   横向：is-fade-left / is-fade-right（.m-pathbar / .m-tools）
 * 无溢出或滚到边界时该侧不加类（不淡出）。CSS 在 mobile.css 里按
 * `.m-edge-v` / `.m-edge-h` + 状态类画 12–16px mask-image。
 *
 * 不动各页面模板：全局观察新增节点并自动绑定，滚动/尺寸变化只做 rAF 合批。
 */
type Axis = 'v' | 'h';

const RULES: ReadonlyArray<{ selector: string; axis: Axis }> = [
  { selector: '.m-body', axis: 'v' },
  { selector: '.m-share-sheet', axis: 'v' },
  { selector: '.m-pathbar', axis: 'h' },
  { selector: '.m-tools', axis: 'h' },
];

const bound = new WeakMap<Element, Axis>();
const tracked = new Set<Element>();
const dirty = new Set<Element>();
let installed = false;
let raf = 0;
let observer: MutationObserver | null = null;
let resizeObserver: ResizeObserver | null = null;

function apply(el: Element, axis: Axis): void {
  const vertical = axis === 'v';
  const total = vertical ? (el as HTMLElement).scrollHeight : (el as HTMLElement).scrollWidth;
  const view = vertical ? (el as HTMLElement).clientHeight : (el as HTMLElement).clientWidth;
  const pos = vertical ? (el as HTMLElement).scrollTop : (el as HTMLElement).scrollLeft;
  const overflow = total - view > 1;
  const startClass = vertical ? 'is-fade-top' : 'is-fade-left';
  const endClass = vertical ? 'is-fade-bottom' : 'is-fade-right';
  el.classList.toggle(startClass, overflow && pos > 1);
  el.classList.toggle(endClass, overflow && pos + view < total - 1);
}

function schedule(el?: Element): void {
  if (el) dirty.add(el);
  else for (const item of tracked) dirty.add(item);
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    for (const item of dirty) {
      const axis = bound.get(item);
      if (!axis) continue;
      if (!item.isConnected) {
        tracked.delete(item);
        continue;
      }
      apply(item, axis);
    }
    dirty.clear();
  });
}

function onScroll(event: Event): void {
  const target = event.currentTarget;
  if (target instanceof Element) schedule(target);
}

function bind(el: Element, axis: Axis): void {
  if (bound.has(el)) return;
  bound.set(el, axis);
  tracked.add(el);
  el.classList.add(axis === 'v' ? 'm-edge-v' : 'm-edge-h');
  el.addEventListener('scroll', onScroll, { passive: true });
  resizeObserver?.observe(el);
  apply(el, axis);
}

function bindTree(node: Node): void {
  if (node instanceof Element) {
    for (const rule of RULES) {
      if (node.matches(rule.selector)) bind(node, rule.axis);
      node.querySelectorAll(rule.selector).forEach((el) => bind(el, rule.axis));
    }
    return;
  }
  if (!(node instanceof Document || node instanceof DocumentFragment)) return;
  for (const rule of RULES) {
    node.querySelectorAll(rule.selector).forEach((el) => bind(el, rule.axis));
  }
}

/** 启动一次（幂等）；移动端入口调用 */
export function installEdgeFade(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return;
  installed = true;

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) schedule(entry.target);
    });
  }

  bindTree(document);
  schedule();

  observer = new MutationObserver((records) => {
    let touched = false;
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element) {
          bindTree(node);
          touched = true;
        } else if (node.nodeType === Node.TEXT_NODE) {
          touched = true;
        }
      }
      if (record.type === 'characterData') touched = true;
      if (record.removedNodes.length) touched = true;
    }
    if (touched) schedule();
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  window.addEventListener('resize', () => schedule(), { passive: true });
  window.addEventListener('orientationchange', () => schedule(), { passive: true });
  // 正文里的图片加载完成后高度才变，补一次测量
  document.addEventListener(
    'load',
    (event) => {
      if (event.target instanceof HTMLImageElement) schedule();
    },
    true,
  );
}
