#!/usr/bin/env node
/**
 * 视觉基线（0.4.29 §7）：桌面（5173）+ 移动（5174）关键页面 × 亮/暗 截图，防外观回退。
 *
 * 用法：
 *   node scripts/regression/visual-baseline.cjs --update   # 重新生成基线到 scripts/regression/baselines/
 *   node scripts/regression/visual-baseline.cjs --check    # 与基线比较：字节相同直接过；字节不同交给 img-close.py 容差判定
 *                                                          # （容忍字体抗锯齿噪声；位移/改色/圆角等真实回退仍失败并退出 1）
 *   可选：--target=desktop|mobile  --base-desktop=http://localhost:5173  --base-mobile=http://localhost:5174
 *
 * 依赖：playwright-core + 假 DAV harness（与其它回归套件同源，不耗坚果云额度、不需要新依赖）。
 * 基线使用固定种子数据、关闭动画/过渡（reduced-motion 风格注入），保证同机可复现。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * 两张图是否“肉眼一致”：有 PIL 时按字体抗锯齿容差判定（见 img-close.py：
 * 整图均差 ≤1.5/255、通道差 >24 像素 ≤0.5%、显著差异最大连通块 ≤16px、2× BOX 缩图同阈值）；
 * 没有 PIL 就回退严格字节比较（这里只在字节已经不同时才会被调用）。
 */
function imagesClose(a, b) {
  const imgClose = path.join(__dirname, 'img-close.py');
  if (!fs.existsSync(imgClose)) return false;
  try {
    const r = spawnSync('python', [imgClose, a, b], { stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

const REPO = path.resolve(__dirname, '..', '..');
const localPath = path.join(__dirname, 'local.json');
let local = {};
try {
  local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
} catch {
  local = {};
}

function loadPlaywright() {
  try {
    return require('playwright-core');
  } catch {
    const nodePath = process.env.DONOTE_NODE_PATH || local.nodePath;
    if (!nodePath) throw new Error('找不到 playwright-core（可设 DONOTE_NODE_PATH 或在 scripts/regression/local.json 写 nodePath）');
    return require(path.join(nodePath, 'playwright-core'));
  }
}
const { chromium } = loadPlaywright();
const H = require('./harness/davmode.cjs');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const MODE = flag('update') ? 'update' : 'check';
const TARGET = opt('target', 'all');
const BASE_DESKTOP = opt('base-desktop', 'http://localhost:5173');
const BASE_MOBILE = opt('base-mobile', 'http://localhost:5174');
const BASE_DIR = path.join(__dirname, 'baselines');
const DIFF_DIR = path.join(os.tmpdir(), 'donote-visual-diff');

const encodeId = (rel) => Buffer.from(rel, 'utf8').toString('base64url');

/** 固定种子：与 mock 时间无关的稳定内容（mtime 用固定时间戳，显示稳定） */
function seedMock() {
  const fixed = Date.UTC(2026, 0, 15, 8, 0, 0);
  const note = (rel, title, tags, body) => {
    const text = [
      '---',
      `title: ${JSON.stringify(title)}`,
      `created: ${fixed}`,
      `updated: ${fixed}`,
      `tags: ${JSON.stringify(tags)}`,
      '---',
      '',
      body,
      '',
    ].join('\n');
    H.mock.mkfile(`${rel}.md`, text, fixed);
  };
  H.mock.mkdir('工作');
  H.mock.mkdir('工作/项目');
  H.mock.mkdir('工作/项目/子文件夹');
  H.mock.mkdir('生活');
  note(
    '笔记A',
    '笔记A',
    ['设计', '周报'],
    [
      '# 笔记A',
      '',
      '这是用于视觉基线的固定正文。包含 **加粗**、*斜体* 与 `行内代码`。',
      '',
      '## 小节标题',
      '',
      '> 引用块：圆角、左条与底色统一。',
      '',
      '- 列表项一',
      '- 列表项二',
      '',
      '```js',
      'const hello = "world";',
      '```',
      '',
      '| 列一 | 列二 |',
      '| --- | --- |',
      '| 值一 | 值二 |',
    ].join('\n'),
  );
  note('工作/周报', '周报', ['周报'], '本周完成：命令面板、键盘导航与备份恢复。');
  note('工作/项目/方案', '方案', ['项目'], '项目方案正文，第一行摘要。');
  note('生活/购物清单', '购物清单', ['生活'], '牛奶、面包、咖啡豆。');
}

const themeInit = (theme) => {
  const enc = (rel) => {
    const bytes = new TextEncoder().encode(rel);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  localStorage.setItem('donote.theme-follow', '0');
  localStorage.setItem('donote.theme', theme);
  localStorage.setItem('donote.sidebar.expanded', JSON.stringify(['工作', 'n:' + enc('工作/项目/方案.md')]));
};

/** 关掉所有动画/过渡/光标，保证截图确定性 */
const freezeCss = `
*, *::before, *::after {
  animation: none !important;
  transition: none !important;
  caret-color: transparent !important;
  scroll-behavior: auto !important;
}
::-webkit-scrollbar { width: 0 !important; height: 0 !important; }
`;

async function prepare(page, ctx, base, { mobile, theme }) {
  await ctx.addInitScript(
    ({ theme, css, mobile, initSrc, fixedNow }) => {
      // 固定时钟：相对时间（刚刚 / N 分钟前）与默认时间戳在两次运行之间保持一致
      try {
        const RealDate = Date;
        class FixedDate extends RealDate {
          constructor(...args) {
            if (args.length === 0) super(fixedNow);
            else super(...args);
          }
          static now() {
            return fixedNow;
          }
        }
        window.Date = FixedDate;
      } catch {
        /* ignore */
      }
      // 在应用脚本之前写入主题与折叠状态
      try {
        // eslint-disable-next-line no-new-func
        new Function(`(${initSrc})(${JSON.stringify(theme)})`)();
      } catch {
        /* ignore */
      }
      const inject = () => {
        const st = document.createElement('style');
        st.setAttribute('data-visual-freeze', '1');
        st.textContent = css;
        document.head.appendChild(st);
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', inject);
      } else {
        inject();
      }
    },
    { theme, css: freezeCss, mobile, initSrc: themeInit.toString(), fixedNow: Date.UTC(2026, 0, 15, 9, 0, 0) },
  );

  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(mobile ? '.login, .m-list' : '.login, .rail', { timeout: 25000 });
  if (await page.locator('.login').count()) {
    const password = H.appPassword();
    await page.getByPlaceholder('https://dav.example.com/dav').fill(H.SERVER);
    await page.getByPlaceholder('你的账号').fill(H.ACCOUNT);
    await page.getByPlaceholder('应用密码').fill(password);
    await page.getByRole('button', { name: '连接' }).first().click();
    await page.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 30000 });
    await page.waitForTimeout(1000);
  }
  await page.waitForSelector(mobile ? '.m-list' : '.rail', { timeout: 25000 });
  // 统一再写一次主题（登录后 store 已初始化）
  await page.evaluate((t) => {
    localStorage.setItem('donote.theme-follow', '0');
    localStorage.setItem('donote.theme', t);
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
  await page.waitForTimeout(400);
}

async function gotoAndSettle(page, url, selector) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(selector, { timeout: 25000 });
  // 等后台摘要补齐 / 缓存对账落定，避免截到半途状态
  await page.waitForTimeout(1800);
}

const DESKTOP_PAGES = [
  { name: 'desktop-home', path: () => '/', ready: '.stack .card, .onboard' },
  { name: 'desktop-folders', path: () => '/folders', ready: '.folder-row' },
  { name: 'desktop-folder-detail', path: () => `/folders/${encodeId('工作')}`, ready: '.stack .card, .stack .subfolder-row' },
  { name: 'desktop-note', path: () => `/notes/${encodeId('笔记A.md')}`, ready: '.ProseMirror' },
  { name: 'desktop-settings', path: () => '/settings', ready: '[data-testid="sync-status-card"]' },
  { name: 'desktop-trash', path: () => '/trash', ready: '.empty, .trash-page .stack' },
  {
    name: 'desktop-palette',
    path: () => '/',
    ready: '.stack .card',
    after: async (page) => {
      await page.keyboard.press('Control+k');
      await page.waitForSelector('.palette', { timeout: 8000 });
      await page.waitForTimeout(500);
    },
  },
];

const MOBILE_PAGES = [
  { name: 'mobile-notes', path: () => '/m', ready: '.m-list' },
  { name: 'mobile-folders', path: () => '/m/folders', ready: '.m-folders' },
  { name: 'mobile-me', path: () => '/m/me', ready: '.m-me' },
  { name: 'mobile-note', path: () => `/m/note/${encodeId('笔记A.md')}`, ready: '.m-note, .m-reader, .m-note-body' },
];

async function captureTarget(browser, { base, mobile, pages, prefix }) {
  const shots = [];
  const ctx = await browser.newContext(
    mobile
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 }
      : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  );
  const page = await ctx.newPage();
  // 直接用 mock.install（不调 davmode.attach：它首次会 seed 清空我们固定的种子）
  await H.mock.install(page, ctx);
  for (const theme of ['light', 'dark']) {
    await prepare(page, ctx, base, { mobile, theme });
    for (const item of pages) {
      try {
        await gotoAndSettle(page, base + item.path(), item.ready);
        if (item.after) await item.after(page);
        const key = `${prefix}-${item.name.replace(new RegExp(`^${prefix}-`), '')}-${theme}`;
        const file = path.join(BASE_DIR, `${key}.png`);
        const buffer = await page.screenshot({ fullPage: false, animations: 'disabled' });
        shots.push({ key, file, buffer });
      } catch (err) {
        const urlNow = page.url();
        console.log(`  !! ${prefix}/${item.name}/${theme} 截图失败（${urlNow}）：${err.message.split('\n')[0]}`);
        shots.push({ key: `${prefix}-${item.name}-${theme}`, file: '', buffer: null, error: err.message });
      }
    }
  }
  await ctx.close();
  return shots;
}

(async () => {
  if (MODE === 'update') fs.mkdirSync(BASE_DIR, { recursive: true });
  if (MODE === 'check') fs.mkdirSync(DIFF_DIR, { recursive: true });

  // 固定一份种子；attach 首次会 seed()，随后我们再写确定性内容
  H.mock.seed();
  seedMock();

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  let shots = [];
  try {
    const targets = [];
    if (TARGET === 'all' || TARGET === 'desktop') {
      targets.push({ base: BASE_DESKTOP, mobile: false, pages: DESKTOP_PAGES, prefix: 'desktop' });
    }
    if (TARGET === 'all' || TARGET === 'mobile') {
      targets.push({ base: BASE_MOBILE, mobile: true, pages: MOBILE_PAGES, prefix: 'mobile' });
    }
    for (const target of targets) {
      // H.attach 内部只在首次调用时 mock.seed()；后续目标保持同一份确定性数据
      shots.push(...(await captureTarget(browser, target)));
    }
  } finally {
    await browser.close();
  }

  const failed = [];
  let tolerated = 0;
  let written = 0;
  let compared = 0;
  for (const shot of shots) {
    if (!shot.buffer) {
      failed.push({ key: shot.key, reason: 'capture-failed', detail: shot.error });
      continue;
    }
    if (MODE === 'update') {
      fs.writeFileSync(shot.file, shot.buffer);
      written++;
      continue;
    }
    if (!fs.existsSync(shot.file)) {
      failed.push({ key: shot.key, reason: 'missing-baseline' });
      fs.writeFileSync(path.join(DIFF_DIR, `${shot.key}.actual.png`), shot.buffer);
      continue;
    }
    compared++;
    const expected = fs.readFileSync(shot.file);
    if (!expected.equals(shot.buffer)) {
      const actualPath = path.join(DIFF_DIR, `${shot.key}.actual.png`);
      fs.writeFileSync(actualPath, shot.buffer);
      if (imagesClose(shot.file, actualPath)) {
        tolerated++;
      } else {
        failed.push({ key: shot.key, reason: 'changed' });
        fs.writeFileSync(path.join(DIFF_DIR, `${shot.key}.expected.png`), expected);
      }
    }
  }

  // H.attach 的 seeded 状态只在首次记录；这里不再调 H.finish 以免影响日志格式
  if (MODE === 'update') {
    const ok = shots.filter((s) => s.buffer).length;
    console.log(`视觉基线已更新：${ok} 张（共 ${shots.length} 个页面状态）→ ${path.relative(REPO, BASE_DIR)}`);
    if (failed.length) {
      console.log(`有 ${failed.length} 个页面截图失败：`);
      for (const f of failed) console.log(`  - ${f.key}: ${f.reason}${f.detail ? ' ' + f.detail.split('\n')[0] : ''}`);
      process.exit(1);
    }
    process.exit(0);
  }
  const tolNote = tolerated ? `（其中 ${tolerated} 张为字体抗锯齿噪声，按容差通过）` : '';
  if (failed.length) {
    console.log(`视觉基线对比：${compared}/${shots.length} 通过，${failed.length} 个不一致/缺失${tolNote}（diff 存于 ${DIFF_DIR}）`);
    for (const f of failed) console.log(`  - ${f.key}: ${f.reason}`);
    process.exit(1);
  }
  console.log(`视觉基线对比：${compared}/${shots.length} 全部一致${tolNote}`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(2);
});
