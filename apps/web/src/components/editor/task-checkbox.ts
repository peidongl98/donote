/**
 * 任务清单的勾选框。
 *
 * Milkdown 7 的 gfm 里，任务项就是 `list_item` 带一个 checked 属性：
 * toDOM 只输出 `li[data-item-type="task"][data-checked]`，**不会生成 input**。
 * 原来 editor.css 里那条 `li > input` 从来没命中过 —— 用户看到的就是「点了没反应」。
 *
 * 这里不碰 schema：方框用 CSS 伪元素画在 li 左侧的 marker 位置（见 list-style.css），
 * 点击命中区按同一组 em 偏移算，命中就 dispatch 一次 setNodeMarkup 翻转 checked。
 * checked 是节点属性，翻转后照常走 markdownUpdated，落盘就是 `- [ ]` / `- [x]`。
 */
import { Plugin } from '@milkdown/kit/prose/state';

/* 与 list-style.css 里 ::before 的位置一致，单位 em */
const HIT_LEFT = -1.4;
const HIT_RIGHT = -0.35;
const HIT_TOP = 0.05;
const HIT_BOTTOM = 1.15;

export function taskCheckboxPlugin(): Plugin {
  return new Plugin({
    props: {
      handleDOMEvents: {
        // 用 pointerdown 而不是 click：连点两次不会被浏览器当成双击吞掉第二次，
        // 触屏也走同一条路径。
        pointerdown(view, event) {
          if (event.button !== 0) return false;
          const em = parseFloat(getComputedStyle(view.dom).fontSize) || 16;
          const items = (view.dom as HTMLElement).querySelectorAll<HTMLElement>(
            'li[data-item-type="task"]',
          );
          let target: HTMLElement | null = null;
          for (const li of items) {
            const rect = li.getBoundingClientRect();
            if (
              event.clientX >= rect.left + HIT_LEFT * em &&
              event.clientX <= rect.left + HIT_RIGHT * em &&
              event.clientY >= rect.top + HIT_TOP * em &&
              event.clientY <= rect.top + HIT_BOTTOM * em
            ) {
              target = li;
              break;
            }
          }
          if (!target) return false;

          const pos = Math.min(view.posAtDOM(target, 0), view.state.doc.content.size);
          const $pos = view.state.doc.resolve(pos);
          for (let depth = $pos.depth; depth > 0; depth -= 1) {
            const node = $pos.node(depth);
            if (node.type.name !== 'list_item' || node.attrs.checked == null) continue;
            const nodePos = $pos.before(depth);
            const current = view.state.doc.nodeAt(nodePos);
            if (!current) return false;
            view.dispatch(
              view.state.tr.setNodeMarkup(nodePos, undefined, {
                ...current.attrs,
                checked: !node.attrs.checked,
              }),
            );
            view.focus();
            return true;
          }
          return false;
        },
      },
    },
  });
}
