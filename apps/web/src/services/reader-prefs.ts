/**
 * 阅读偏好（0.4.29）：字号 / 行距 / 正文字体。
 *
 * 与移动端同结构，存 localStorage `donote.reader.prefs`：
 *   { fontSize: 's' | 'm' | 'l', lineHeight: 'tight' | 'normal' | 'loose', fontFamily: 'sans' | 'serif' }
 *
 * 界面只需把 `readerCssVars(prefs)` 绑到正文容器（或根元素）上，编辑器与只读预览共用同一组变量。
 */
export type ReaderFontSize = 's' | 'm' | 'l';
export type ReaderLineHeight = 'tight' | 'normal' | 'loose';
export type ReaderFontFamily = 'sans' | 'serif';

export interface ReaderPrefs {
  fontSize: ReaderFontSize;
  lineHeight: ReaderLineHeight;
  fontFamily: ReaderFontFamily;
}

export const READER_PREFS_KEY = 'donote.reader.prefs';

export const DEFAULT_READER_PREFS: ReaderPrefs = {
  fontSize: 'm',
  lineHeight: 'normal',
  fontFamily: 'sans',
};

export function readReaderPrefs(): ReaderPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(READER_PREFS_KEY) || 'null') as Partial<ReaderPrefs> | null;
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_READER_PREFS };
    return {
      fontSize: raw.fontSize === 's' || raw.fontSize === 'l' ? raw.fontSize : 'm',
      lineHeight: raw.lineHeight === 'tight' || raw.lineHeight === 'loose' ? raw.lineHeight : 'normal',
      fontFamily: raw.fontFamily === 'serif' ? 'serif' : 'sans',
    };
  } catch {
    return { ...DEFAULT_READER_PREFS };
  }
}

export function writeReaderPrefs(prefs: ReaderPrefs): void {
  try {
    localStorage.setItem(READER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 无痕模式忽略 */
  }
}

const FONT_SIZE: Record<ReaderFontSize, string> = { s: '14px', m: '16px', l: '18px' };
const FONT_SCALE: Record<ReaderFontSize, string> = { s: '0.875', m: '1', l: '1.125' };
const LINE_HEIGHT: Record<ReaderLineHeight, string> = { tight: '1.55', normal: '1.75', loose: '2' };
const FONT_FAMILY: Record<ReaderFontFamily, string> = {
  sans: 'var(--font-sans)',
  serif: "Georgia, 'Songti SC', 'Noto Serif SC', 'Source Han Serif SC', 'SimSun', serif",
};

export function readerCssVars(prefs: ReaderPrefs): Record<string, string> {
  return {
    '--reader-font-size': FONT_SIZE[prefs.fontSize],
    '--reader-font-scale': FONT_SCALE[prefs.fontSize],
    '--reader-line-height': LINE_HEIGHT[prefs.lineHeight],
    '--reader-font-family': FONT_FAMILY[prefs.fontFamily],
  };
}
