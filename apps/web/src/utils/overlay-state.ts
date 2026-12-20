/**
 * 共享浮层状态（0.4.29）：快捷键总览与命令面板。
 *
 * 放在模块级 reactive 里，侧栏入口、全局快捷键、命令面板命令都改同一份状态，不用层层传事件。
 */
import { reactive } from 'vue';

export const helpState = reactive({ open: false });
export const paletteState = reactive({ open: false });

/**
 * 指针当前所在的区域：主内容 / 侧栏。
 * ↑/↓ 列表导航同时存在于主列表与侧栏，靠它决定由哪一边接管（指针悬停或焦点在侧栏时归侧栏）。
 */
export const navArea = reactive<{ current: 'main' | 'sidebar' }>({ current: 'main' });
