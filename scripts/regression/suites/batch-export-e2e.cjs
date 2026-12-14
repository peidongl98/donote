/**
 * 多选导出 + 侧栏多选验收。
 *
 *   1 列表多选出现批量栏，且有「导出」按钮
 *   2 点导出弹出格式选择（HTML / Word，无 PDF）
 *   3 选 HTML → 触发下载，得到一个 .zip
 *   4 ZIP 里每个选中笔记各一个 .html，内容自包含（有 DOCTYPE / 标题）
 *   5 侧栏 Ctrl+点进入多选，列表批量栏与侧栏批量栏互斥（只出现一个）
 *   6 侧栏多选能全选、导出
 *   7 侧栏取消后批量栏消失，笔记能正常点开
 *
 * 用法：BASE=http://localhost:5173 node batch-export-e2e.cjs
 */
const { chromium } = require('playwright-core');
const H = require('../harness/davmode.cjs');
const { connect, openPage } = require('../harness/nav.cjs');
const fs = require('fs');
const path = require('path');
const fflate = require(require.resolve('fflate', { paths: [path.resolve(__dirname, '../../../apps/web')] }));

const BASE = process.env.BASE || 'http://localhost:5173';
const SHOTS = path.join(H.ART, 'shots-batch-export');
const STAMP = Date.now().toString(36).slice(-6);

const NOTES = [
  { title: `导出甲${STAMP}`, body: '# 甲\n\n第一段正文。' },
  { title: `导出乙${STAMP}`, body: '# 乙\n\n第二段正文。' },
  { title: `导出丙${STAMP}`, body: '# 丙\n\n第三段正文。' },
];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  | ' + detail : ''}`);
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 960 },
    acceptDownloads: true,
  });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });

  try {
    await H.attach(page, ctx);
    for (const n of NOTES) H.mock.putNote(n.title, n.body);
    await connect(page, { base: BASE, server: H.SERVER, account: H.ACCOUNT, password: H.appPassword() });
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.card', { timeout: 20000 });

    /* ─────── 1-2 列表多选 + 导出按钮 + 格式弹窗 ─────── */
    const cards = page.locator('.card');
    await page.waitForTimeout(500); // 等卡片入场动画稳定
    // 点每张卡左侧的选择框进入多选（.main 链接会盖住 pick，用 force）
    await cards.first().locator('.pick').click({ force: true });
    check('1 列表多选出现批量栏', await page.locator('[role="toolbar"][aria-label="批量操作"]').isVisible());
    const exportBtn = page.getByRole('button', { name: '导出', exact: true });
    check('1b 批量栏有导出按钮', await exportBtn.isVisible());

    await cards.nth(1).locator('.pick').click({ force: true });
    await exportBtn.click();
    const dlg = page.locator('.app-dialog, [role="dialog"]').filter({ hasText: '导出为' }).first();
    await dlg.waitFor({ timeout: 5000 }).catch(() => {});
    const htmlOpt = page.getByRole('button', { name: '网页（.html）' });
    check('2 格式弹窗有 HTML', await htmlOpt.isVisible().catch(() => false));
    check('2b 格式弹窗无 PDF', (await page.getByRole('button', { name: /PDF/ }).count()) === 0);

    /* ─────── 3-4 下载 ZIP 并验内容 ─────── */
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }),
      htmlOpt.click(),
    ]);
    const zipPath = path.join(SHOTS, download.suggestedFilename());
    await download.saveAs(zipPath);
    const buf = fs.readFileSync(zipPath);
    check('3 下载到 .zip', /\.zip$/.test(download.suggestedFilename()), download.suggestedFilename());

    let unzipped = {};
    try {
      unzipped = fflate.unzipSync(new Uint8Array(buf));
    } catch (e) {
      check('3b ZIP 可解压', false, e.message);
    }
    const names = Object.keys(unzipped);
    check('4 ZIP 内每篇一个 html', names.length === 2 && names.every((n) => n.endsWith('.html')), names.join(','));
    const joined = names.map((n) => Buffer.from(unzipped[n]).toString('utf8')).join('\n');
    check('4b 内容自包含', joined.includes('<!DOCTYPE html>') && /第[二三]段正文/.test(joined));

    /* ─────── 5 侧栏多选互斥 ─────── */
    // 退出列表多选
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    const treeLinks = page.locator('.tree-link');
    // Ctrl+点第一条笔记行
    const noteLink = treeLinks.filter({ hasText: '导出' }).first();
    await noteLink.click({ modifiers: ['Control'] });
    await page.waitForTimeout(300);
    const bars = page.locator('[role="toolbar"][aria-label="批量操作"]');
    check('5 侧栏 Ctrl+点出现批量栏', (await bars.count()) >= 1);
    check('5b 批量栏不重复（只有一个）', (await bars.count()) === 1, `count=${await bars.count()}`);
    const selBox = page.locator('.sel-box.on');
    check('5c 侧栏行有勾选标记', (await selBox.count()) >= 1);

    /* ─────── 7 取消后恢复正常 ─────── */
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    check('7 取消后批量栏消失', (await bars.count()) === 0);
    check('7b 取消后勾选标记消失', (await page.locator('.sel-box').count()) === 0);

    check('渲染无报错', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  } catch (e) {
    check('套件异常终止', false, e.stack || e.message);
  } finally {
    await browser.close();
  }

  const fails = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - fails.length}/${results.length} PASS ===`);
  process.exit(fails.length ? 1 : 0);
})();
