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
    H.mock.mkdir('归档');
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

    /* ─────── 6 侧栏可见入口（纯鼠标完成多选） ─────── */
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    const rows = page.locator('.tree-row:not(.is-branch)');
    const rowLinks = rows.locator('.tree-link');
    const menu = page.locator('.menu');

    // 6a 顶部「多选笔记」按钮
    const pickToggle = page.locator('.pick-toggle');
    check('6 侧栏顶部有多选按钮', await pickToggle.isVisible());
    await pickToggle.click();
    await page.waitForTimeout(350);
    check('6a 点按钮进入侧栏多选并默认勾一条', (await bars.count()) === 1 && (await selBox.count()) === 1);
    check('6b 按钮切到退出态', (await pickToggle.getAttribute('aria-pressed')) === 'true');

    // 6c 多选态左键点另一行：只切换、不跳转（RouterLink 不能抢先导航）
    const urlBefore = page.url();
    await rowLinks.nth(1).click();
    await page.waitForTimeout(300);
    check('6c 多选态点笔记行不跳转', page.url() === urlBefore, page.url());
    check('6d 多选态点笔记行切换选中', (await selBox.count()) === 2, `sel=${await selBox.count()}`);

    // 6e Shift+点整段选中：锚点在第 2 行（甲），Shift 点第 3 行（乙）→ 甲、乙，丙被排除
    await rowLinks.nth(2).click({ modifiers: ['Shift'] });
    await page.waitForTimeout(300);
    const rangeTexts = await page.locator('.tree-row:not(.is-branch):has(.sel-box.on)').allInnerTexts();
    check(
      '6e Shift+点整段选中',
      rangeTexts.length === 2 && rangeTexts.every((t) => !t.includes('丙')),
      rangeTexts.join('|'),
    );

    // 6f 行内悬停勾选框
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    await rows.nth(0).hover();
    await page.waitForTimeout(200);
    await rows.nth(0).locator('.act.pick').click();
    await page.waitForTimeout(300);
    check('6f 悬停勾选框进入多选', (await bars.count()) === 1 && (await selBox.count()) === 1);

    // 6g 右键菜单「选择」
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    await rows.filter({ hasText: '乙' }).click({ button: 'right' });
    await page.waitForTimeout(250);
    const pickItem = menu.getByRole('button', { name: '选择', exact: true });
    check('6g 行右键菜单有「选择」', await pickItem.isVisible().catch(() => false));
    await pickItem.click();
    await page.waitForTimeout(300);
    const menuPicked = await page.locator('.tree-row:not(.is-branch):has(.sel-box.on)').allInnerTexts();
    check(
      '6h 菜单「选择」从该条开始多选',
      (await bars.count()) === 1 && menuPicked.length === 1 && menuPicked[0].includes('乙'),
      menuPicked.join('|'),
    );

    // 6i 树空白处右键「多选笔记」
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    const treeBox = await page.locator('.tree').boundingBox();
    const lastRowBox = await rows.last().boundingBox();
    const blankY = Math.round(lastRowBox.y + lastRowBox.height + 40);
    await page.mouse.click(Math.round(treeBox.x + treeBox.width / 2), blankY, { button: 'right' });
    await page.waitForTimeout(250);
    const blankItem = menu.getByRole('button', { name: '多选笔记', exact: true });
    check('6i 树空白处右键有「多选笔记」', await blankItem.isVisible().catch(() => false));
    await blankItem.click();
    await page.waitForTimeout(300);
    check('6j 空白区菜单进入多选并默认勾一条', (await bars.count()) === 1 && (await selBox.count()) === 1);

    /* ─────── 7 取消后恢复正常 ─────── */
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    check('7 取消后批量栏消失', (await bars.count()) === 0);
    check('7b 取消后勾选标记消失', (await page.locator('.sel-box').count()) === 0);

    /* ─────── 8 文件夹页同样有可见「选择」入口 ─────── */
    await page.locator('.nav-item', { hasText: '文件夹' }).click();
    await page.waitForSelector('.folder-row', { timeout: 10000 });
    const folderToggle = page.locator('.select-btn');
    check('8 文件夹页顶栏有「选择」按钮', await folderToggle.isVisible());
    await folderToggle.click();
    await page.waitForTimeout(350);
    check('8b 点它进入多选并默认选一个', (await page.locator('.folder-row.is-selected').count()) === 1);
    await page.locator('.bar').getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForTimeout(300);
    check('8c 取消后批量栏消失', (await bars.count()) === 0);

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
