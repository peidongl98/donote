/**
 * 阅读偏好（移动端包装层）。
 *
 * 读写与 CSS 变量生成复用桌面共用的 `@/services/reader-prefs`（同一个 localStorage key
 * `donote.reader.prefs`、同一套 `--reader-*` 变量），这里只加一层响应式状态与移动端交互
 * （三档步进 / 双指缩放切档）供 MMe / MNote / MEdit 共用。
 */
import { computed, ref, type CSSProperties } from 'vue';
import {
  DEFAULT_READER_PREFS,
  READER_PREFS_KEY,
  readReaderPrefs,
  readerCssVars,
  writeReaderPrefs,
  type ReaderFontFamily,
  type ReaderFontSize,
  type ReaderLineHeight,
  type ReaderPrefs,
} from '@/services/reader-prefs';

export { READER_PREFS_KEY, DEFAULT_READER_PREFS };
export type { ReaderFontFamily, ReaderFontSize, ReaderLineHeight, ReaderPrefs };

export const READER_SIZE_OPTIONS: Array<{ key: ReaderFontSize; label: string }> = [
  { key: 's', label: '小' },
  { key: 'm', label: '标准' },
  { key: 'l', label: '大' },
];
export const READER_LINE_OPTIONS: Array<{ key: ReaderLineHeight; label: string }> = [
  { key: 'tight', label: '紧凑' },
  { key: 'normal', label: '标准' },
  { key: 'loose', label: '宽松' },
];
export const READER_FONT_OPTIONS: Array<{ key: ReaderFontFamily; label: string }> = [
  { key: 'sans', label: '系统' },
  { key: 'serif', label: '衬线' },
];

const SIZES: ReaderFontSize[] = ['s', 'm', 'l'];

/** 当前阅读偏好（响应式）；初值同步读 localStorage，模块加载即生效 */
export const readerPrefs = ref<ReaderPrefs>(readReaderPrefs());

/** 其它页面 / 桌面端改过同一 key 后，进入阅读或编辑页时重读一次 */
export function reloadReaderPrefs(): void {
  readerPrefs.value = readReaderPrefs();
}

export function setReaderPrefs(patch: Partial<ReaderPrefs>): ReaderPrefs {
  const next: ReaderPrefs = { ...readerPrefs.value, ...patch };
  readerPrefs.value = next;
  writeReaderPrefs(next);
  return next;
}

/** 一键恢复默认阅读偏好（标准字号 / 标准行距 / 系统字体）并持久化 */
export function resetReaderPrefs(): ReaderPrefs {
  return setReaderPrefs({ ...DEFAULT_READER_PREFS });
}

/** 当前是否就是默认阅读偏好（供设置页展示/判断） */
export const isDefaultReaderPrefs = computed(
  () =>
    readerPrefs.value.fontSize === DEFAULT_READER_PREFS.fontSize &&
    readerPrefs.value.lineHeight === DEFAULT_READER_PREFS.lineHeight &&
    readerPrefs.value.fontFamily === DEFAULT_READER_PREFS.fontFamily,
);

/** 双指缩放：在 小 → 标准 → 大 之间走一档；已到尽头返回 changed=false */
export function stepReaderFont(dir: 1 | -1): { prefs: ReaderPrefs; changed: boolean } {
  const cur = SIZES.indexOf(readerPrefs.value.fontSize);
  const next = Math.min(SIZES.length - 1, Math.max(0, cur + dir));
  if (next === cur) return { prefs: readerPrefs.value, changed: false };
  return { prefs: setReaderPrefs({ fontSize: SIZES[next] }), changed: true };
}

export function readerFontLabel(size: ReaderFontSize = readerPrefs.value.fontSize): string {
  return READER_SIZE_OPTIONS.find((o) => o.key === size)?.label ?? '标准';
}

/** 根元素绑定的 CSS 变量（--reader-font-size / --reader-font-scale / --reader-line-height / --reader-font-family） */
export const readerVars = computed(() => readerCssVars(readerPrefs.value) as CSSProperties);
