#!/usr/bin/env node
/**
 * 设计令牌 lint（0.4.29 §7.2 防回退）
 *
 * 扫描 apps/web/src/**\/*.{vue,css}：
 *   1) 禁止裸圆角数值：`border-radius: 8px` / `50%` / `999px` / `0` —— 一律走 tokens.css 的 --r-*；
 *      （`0` / `50%` / `999px` 标为 hint：不阻断，但提示换成 --r-pill 等令牌；裸 px/rem/em 为 error）
 *   2) 禁止散落色值：`#rgb/#rrggbb/#rrggbbaa` 与 `rgb()/rgba()` —— 走 tokens.css 变量
 *      （tokens.css 本身是令牌来源，默认白名单；`data:` / `url(...)` 行内嵌资源跳过）
 *
 * 用法：
 *   node scripts/lint-design-tokens.cjs                 # 扫全仓（桌面 + 移动）
 *   node scripts/lint-design-tokens.cjs --scope=desktop # 只扫桌面端（不含 src/mobile 与 styles/mobile.css）
 *   node scripts/lint-design-tokens.cjs --json          # 机器可读输出
 *   node scripts/lint-design-tokens.cjs --allow=foo.css,bar/*  # 追加文件白名单（glob 简单匹配）
 *
 * 例外：
 *   - 文件级：在文件任意位置写 `/* token-lint-allow-file *\/`（tokens.css 自带白名单，不依赖注释）
 *   - 行级：在违规行或上一行写 `/* token-lint-allow *\/`（或 `// token-lint-allow`）
 *
 * 退出码：有 error = 1；只有 hint = 0。
 */
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const SRC_ROOT = path.resolve(REPO, opt('root', 'apps/web/src'));
const SCOPE = opt('scope', 'all');
const EXTRA_ALLOW = opt('allow', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const JSON_OUT = flag('json');

const DEFAULT_ALLOW = ['**/styles/tokens.css', '**/tokens.css'];
const HINT_RADIUS = /^(0(px)?|50%|999px)$/i;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(vue|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function globToRe(glob) {
  const re = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '§§')
    .replace(/\*/g, '[^/]*')
    .replace(/§§/g, '.*');
  return new RegExp(`(^|/)${re}$`);
}

const allowRes = [...DEFAULT_ALLOW, ...EXTRA_ALLOW].map(globToRe);

function isAllowed(rel) {
  if (SCOPE === 'desktop' && (rel.includes('/mobile/') || rel.endsWith('/styles/mobile.css'))) return true;
  return allowRes.some((re) => re.test(rel));
}

/** 把注释与内嵌资源替换成等长空白（保留行号/列号）；返回清洗后的文本 */
function sanitize(text, isVue) {
  let out = text;
  out = out.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  if (isVue) {
    // 模板里的 // 不算注释，但 style 里的 // 很少见；这里只清行注释（http:// 除外）
    out = out.replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
  } else {
    out = out.replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
  }
  return out;
}

function rawLinesOf(text) {
  return text.split(/\r?\n/);
}

function lineAllowed(rawLines, lineNo) {
  const check = (i) => i >= 1 && i <= rawLines.length && /token-lint-allow(?!-file)/.test(rawLines[i - 1]);
  return check(lineNo) || check(lineNo - 1);
}

const violations = [];
let scanned = 0;

for (const file of walk(SRC_ROOT)) {
  const rel = toPosix(path.relative(REPO, file));
  if (isAllowed(rel)) continue;
  scanned++;
  const text = fs.readFileSync(file, 'utf8');
  if (/token-lint-allow-file/.test(text)) continue;
  const rawLines = rawLinesOf(text);
  const clean = sanitize(text, file.endsWith('.vue'));
  const lines = clean.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (lineAllowed(rawLines, lineNo)) continue;
    // 跳过内嵌 data: / url(...) 资源所在行（SVG/背景图里允许编码色值）
    if (/data:|url\(/i.test(rawLines[i] ?? '')) continue;

    // 1) 圆角
    const radiusRe = /border(?:-(?:top|bottom)-(?:left|right)|-top-left|-top-right|-bottom-left|-bottom-right)?-radius\s*:\s*([^;{}]+)/gi;
    let m;
    while ((m = radiusRe.exec(line))) {
      const value = m[1].trim();
      // 只看裸数值 token：允许 var(...) / inherit / initial / unset
      const tokens = value.split(/\s+/).filter(Boolean);
      const seenHint = new Set();
      for (const tk of tokens) {
        if (/^var\(/.test(tk) || /^(inherit|initial|unset|revert)$/.test(tk)) continue;
        const cleanTk = tk.replace(/[;,]+$/, '');
        if (!/^[0-9.]+(px|rem|em|%|vh|vw)?$/.test(cleanTk)) continue;
        if (seenHint.has(cleanTk)) continue;
        seenHint.add(cleanTk);
        const col = (rawLines[i] ?? line).indexOf(tk) + 1;
        const isHint = HINT_RADIUS.test(cleanTk);
        violations.push({
          file: rel,
          line: lineNo,
          col: Math.max(col, 1),
          rule: 'radius',
          severity: isHint ? 'hint' : 'error',
          text: rawLines[i]?.trim() ?? '',
          message: isHint
            ? `圆角「${cleanTk}」请改用 --r-pill（或对应 --r-* 令牌）`
            : `禁止裸圆角「${cleanTk}」，请改用 tokens.css 的 --r-xs/sm/md/lg/xl/pill`,
        });
      }
    }

    // 2) 颜色
    const colorRe = /(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\()/g;
    while ((m = colorRe.exec(line))) {
      // 跳过选择器里的 id 选择器（如 #app）与 CSS 片段中的 # 仅跟合法 hex 的已由正则约束
      const idx = m.index;
      const before = line.slice(0, idx);
      // 跳过 var(--token, #fallback) 里的令牌兜底值（仍是在引用令牌，不是散落色值）
      const prefix = line.slice(0, idx);
      const opens = (prefix.match(/var\(/g) || []).length;
      const closes = (prefix.match(/\)/g) || []).length;
      if (opens > closes) continue;
      if (m[0].startsWith('#') && /[a-zA-Z0-9_-]$/.test(before)) continue;
      const rest = line.slice(idx);
      if (/^#[0-9a-fA-F]{3,8}\b/.test(rest)) {
        // 纯数字开头且后面跟非 hex 的忽略（已由 \b 处理）
        const hex = rest.match(/^#[0-9a-fA-F]{3,8}/)[0];
        if (![4, 5, 7, 9].includes(hex.length)) continue;
      }
      violations.push({
        file: rel,
        line: lineNo,
        col: idx + 1,
        rule: 'color',
        severity: 'error',
        text: rawLines[i]?.trim() ?? '',
        message: `禁止散落色值「${m[0].startsWith('#') ? rest.match(/^#[0-9a-fA-F]{3,8}/)?.[0] : m[0] + '…'}」，请改用 tokens.css 变量（或在行尾加 token-lint-allow 说明例外）`,
      });
    }
  }
}

const errors = violations.filter((v) => v.severity === 'error');
const hints = violations.filter((v) => v.severity === 'hint');

if (JSON_OUT) {
  console.log(JSON.stringify({ root: toPosix(path.relative(REPO, SRC_ROOT)), scope: SCOPE, scanned, errors: errors.length, hints: hints.length, violations }, null, 2));
} else {
  const byFile = new Map();
  for (const v of violations) {
    if (!byFile.has(v.file)) byFile.set(v.file, []);
    byFile.get(v.file).push(v);
  }
  for (const [file, list] of byFile) {
    for (const v of list) {
      const tag = v.severity === 'error' ? 'ERROR' : 'hint ';
      console.log(`${tag} ${v.file}:${v.line}:${v.col}  [${v.rule}] ${v.message}`);
      if (v.text) console.log(`      ${v.text}`);
    }
  }
  console.log(`\n令牌 lint：扫描 ${scanned} 个文件（scope=${SCOPE}）｜error ${errors.length}｜hint ${hints.length}`);
  if (errors.length === 0) console.log('通过：无裸圆角/散落色值违规' + (hints.length ? `（有 ${hints.length} 条提示）` : ''));
}

process.exit(errors.length > 0 ? 1 : 0);
