/**
 * 正文基础字号。
 *
 * 只影响渲染：所有标题本来就是 em 相对单位（`h1` 1.7em / `h2` 1.4em / `h3` 1.18em /
 * 行内代码 0.88em），全部挂在 `.ProseMirror` 的那一处 `font-size` 上。
 * 所以改这一个值，全篇标题等比缩放 —— 不需要动任何标题规则，也碰不到 md 内容，
 * 与落盘完全无关。
 *
 * 存在 localStorage：它是「全文基础字号」这个全局偏好，不随笔记走、不跨设备同步。
 */
import { computed, ref } from 'vue';

const KEY = 'donote.doc-font-size';

/**
 * 档位。默认区 1px 一档（微调），越过 18 之后 2px 一档 —— 上限翻到 32，
 * 也就是能把正文放到默认的两倍：手机上离得远、字要更大才看得清，
 * 只到 18 时按到底也不够用。小数步长不引入，32 之后不再往上（再大一行只放得下五六个字）。
 */
export const DOC_FONT_STEPS = [14, 15, 16, 17, 18, 20, 22, 24, 26, 28, 30, 32] as const;
/**
 * 默认 16px。
 *
 * 中文笔记产品的正文默认值：语雀《文档书写规范》定 16、飞书文档 16、Notion 16。
 * 15 偏小，且屏幕越宽越显得空 —— 列宽填满之后，一行多长就由这个值决定。
 */
export const DOC_FONT_DEFAULT = 16;

type Step = (typeof DOC_FONT_STEPS)[number];

const isStep = (n: number): n is Step => (DOC_FONT_STEPS as readonly number[]).includes(n);

function read(): Step {
  const raw = Number(localStorage.getItem(KEY));
  return isStep(raw) ? raw : DOC_FONT_DEFAULT;
}

export const docFontSize = ref<Step>(read());

/** 档位不是等差数列（18 之后每档 2px），所以进退都按下标走，不能 ±1。 */
const stepIndex = (): number => Math.max(0, DOC_FONT_STEPS.indexOf(docFontSize.value));

/** 到底了就把按钮置灰 —— 「按了没反应」比置灰更让人困惑 */
export const canShrinkFont = computed(() => stepIndex() > 0);
export const canGrowFont = computed(() => stepIndex() < DOC_FONT_STEPS.length - 1);

function set(next: number): void {
  if (!isStep(next) || next === docFontSize.value) return;
  docFontSize.value = next;
  localStorage.setItem(KEY, String(next));
}

export function shrinkDocFont(): void {
  const i = stepIndex();
  if (i > 0) set(DOC_FONT_STEPS[i - 1]);
}

export function growDocFont(): void {
  const i = stepIndex();
  if (i < DOC_FONT_STEPS.length - 1) set(DOC_FONT_STEPS[i + 1]);
}

/** 调乱了要有回头路：`Ctrl+0`（或双击字号按钮）回标准档 */
export function resetDocFont(): void {
  set(DOC_FONT_DEFAULT);
}
