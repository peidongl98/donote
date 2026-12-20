const { chromium } = require('playwright-core');
const H = require('./harness/davmode.cjs');
const BASE = process.env.BASE || 'http://localhost:5174';
const path = require('path');
const SHOTS = path.join(H.ART, 'shots-mobile');
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' | ' + detail : ''}`);
}

(async () => {
  const password = H.appPassword();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) errs.push(m.text()); });
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await H.attach(page, ctx);
  H.mock.mkdir('课程');
  H.mock.mkdir('课程/期中');
  H.mock.mkdir('课程/期末');
  H.mock.mkdir('课程/期末/试题');
  H.mock.mkdir('课程/空');
  H.mock.putNote('课程/期中/周报', '周报正文内容，记录这一周的事情。');
  H.mock.putNote('顶层笔记', '顶层笔记的摘要内容。');
  // 统一笔记模型：旧「目录 + index.md」形态也是普通笔记，可带子笔记/子文件夹
  H.mock.mkdir('老目录笔记');
  H.mock.mkdir('老目录笔记/子书本');
  H.mock.mkdir('老目录笔记/子夹');
  H.mock.putNote('老目录笔记/index', '老目录笔记的正文。');
  H.mock.putNote('老目录笔记/子书本/index', '子书本正文。');
  H.mock.putNote('老目录笔记/子笔记一', '子笔记一正文。');
  require('fs').mkdirSync(SHOTS, { recursive: true });
  console.log('  移动端套件需要先在另一个终端起 DONOTE_WEB_MOBILE=1 pnpm --filter @donote/web exec vite --port 5174');

  try {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.login, .m-list', { timeout: 20000 });
    if (await page.locator('.login').count()) {
      await page.getByPlaceholder('https://dav.example.com/dav').fill(H.SERVER);
      await page.getByPlaceholder('你的账号').fill(H.ACCOUNT);
      await page.getByPlaceholder('应用密码').fill(password);
      await page.getByRole('button', { name: '连接' }).first().click();
      await page.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 30000 });
      await page.waitForTimeout(1200);
    }
    await page.waitForSelector('.m-list', { timeout: 20000 });
    await page.waitForTimeout(600);

    // 1) 列表视觉：分组卡片 + 新 FAB
    check('移动端首页用分组卡片包住列表行', (await page.locator('.m-card .m-row').count()) >= 2, `${await page.locator('.m-card .m-row').count()} 行`);
    check('底部 Tab 有胶囊指示', (await page.locator('.m-tab-pill').count()) === 4);
    await page.screenshot({ path: SHOTS + '/01-list.png' });

    // 2) FAB 展开两枚胶囊
    await page.locator('.m-fab-wrap .m-fab').click();
    await page.waitForTimeout(350);
    const pills = await page.locator('.m-fab-pill').allInnerTexts();
    check('FAB 展开浮现新建笔记 / 新建文件夹', pills.length === 2 && pills.join('|').includes('新建笔记') && pills.join('|').includes('新建文件夹'), pills.join(' | '));
    await page.screenshot({ path: SHOTS + '/02-fab.png' });
    await page.locator('.m-fab-wrap .m-fab').click();
    await page.waitForTimeout(250);

    // 3) 多选图标条 + 单篇分享
    await page.locator('.m-bar .m-action', { hasText: '选择' }).click();
    await page.waitForTimeout(300);
    const batchBtns = await page.locator('.m-batch button').allInnerTexts();
    check('多选底栏为四等分图标按钮（移动/分享/删除/更多）', batchBtns.length === 4 && batchBtns.join('|').includes('移动') && batchBtns.join('|').includes('分享'), batchBtns.join('|'));
    await page.locator('.m-batch button').filter({ hasText: '取消' }).count();
    await page.locator('.m-row').first().click();
    await page.waitForTimeout(250);
    await page.locator('.m-batch button').filter({ hasText: '分享' }).click();
    await page.waitForSelector('.m-share-sheet', { timeout: 6000 });
    const shareItems = await page.locator('.m-share-item strong').allInnerTexts();
    check('分享面板有 5 个动作（文本/复制/Markdown/网页/Word）', shareItems.length === 5 && shareItems.join('|').includes('导出 Markdown') && shareItems.join('|').includes('导出 Word'), shareItems.join(' | '));
    await page.waitForTimeout(420);
    await page.screenshot({ path: SHOTS + '/03-share.png' });
    // 拖拽关闭分享面板？分享面板用取消
    await page.locator('.m-share-cancel').click();
    await page.waitForTimeout(350);

    // 4) 文件夹页：路径条 / 分组 / 色块图标 / 子文件夹预览
    await page.locator('.m-tab').filter({ hasText: '文件夹' }).click();
    await page.waitForSelector('.m-folders', { timeout: 10000 });
    await page.waitForTimeout(800);
    check('文件夹行使用色块图标（无 emoji）', (await page.locator('.m-folder-row .folder-badge').count()) >= 1);
    const preview = await page.locator('.m-folder-row .folder-preview').first().innerText().catch(() => '');
    check('文件夹行显示子文件夹预览', preview.includes('期中') && preview.includes('期末'), preview);
    await page.screenshot({ path: SHOTS + '/04-folders.png' });
    await page.locator('.m-folder-row').filter({ hasText: '课程' }).first().click();
    await page.waitForSelector('.m-pathbar', { timeout: 6000 });
    await page.waitForTimeout(500);
    const chips1 = await page.locator('.m-pathbar .m-path-chip').allInnerTexts();
    check('进入文件夹显示路径条（全部 / 课程）', chips1.join('/') === '全部/课程', chips1.join('/'));
    const heads = await page.locator('.m-section-head .label').allInnerTexts();
    check('文件夹内容按「文件夹 / 笔记」分组', heads.includes('文件夹') && !heads.includes('子文件夹'), heads.join('|'));
    await page.screenshot({ path: SHOTS + '/05-folder-open.png' });
    await page.locator('.m-folder-row').filter({ hasText: '期中' }).first().click();
    await page.waitForTimeout(700);
    const chips2 = await page.locator('.m-pathbar .m-path-chip').allInnerTexts();
    check('嵌套路径条显示三层（全部 / 课程 / 期中）', chips2.join('/') === '全部/课程/期中', chips2.join('/'));
    const hasNoteSection = (await page.locator('.m-section-head .label').allInnerTexts()).includes('笔记');
    check('进入深层文件夹分「文件夹 / 笔记」两组', hasNoteSection);
    await page.locator('.m-pathbar .m-path-chip').filter({ hasText: '课程' }).click();
    await page.waitForTimeout(600);
    const chips3 = await page.locator('.m-pathbar .m-path-chip').allInnerTexts();
    check('路径条祖先层可一步跳回', chips3.join('/') === '全部/课程', chips3.join('/'));

    // 5) 空文件夹空态 + 主按钮
    await page.locator('.m-folder-row').filter({ hasText: '空' }).first().click();
    await page.waitForTimeout(700);
    check('空文件夹有空态主按钮「新建笔记」', (await page.locator('.m-empty-btn').innerText().catch(() => '')).includes('新建笔记'));
    await page.screenshot({ path: SHOTS + '/06-empty.png' });

    // 6) 阅读页底部操作条 + 分享 + 更多
    await page.locator('.m-tab').filter({ hasText: '笔记' }).click();
    await page.waitForSelector('.m-list', { timeout: 8000 });
    await page.waitForTimeout(500);
    await page.locator('.m-row').filter({ hasText: '顶层笔记' }).first().click();
    await page.waitForURL(/\/m\/note\//, { timeout: 10000 });
    await page.waitForSelector('.m-reader-bar', { timeout: 10000 });
    const barBtns = await page.locator('.m-reader-bar .bar-btn').allInnerTexts();
    check('阅读页底部有 分享 / 编辑 / 更多 操作条', barBtns.join('|').includes('分享') && barBtns.join('|').includes('编辑') && barBtns.join('|').includes('更多'), barBtns.join('|'));
    check('阅读页顶栏不再放编辑按钮', (await page.locator('.m-bar .m-action').count()) === 0);
    await page.screenshot({ path: SHOTS + '/07-reader.png' });
    await page.locator('.m-reader-bar .bar-btn', { hasText: '分享' }).click();
    await page.waitForSelector('.m-share-sheet', { timeout: 5000 });
    await page.waitForTimeout(350);
    const previewTxt = await page.locator('.m-share-preview').innerText();
    check('分享面板顶部显示正文预览', previewTxt.includes('顶层笔记'), previewTxt.slice(0, 30));
    // 拖拽关闭更多抽屉
    await page.locator('.m-share-cancel').click();
    await page.waitForTimeout(300);
    await page.locator('.m-reader-bar .bar-btn', { hasText: '更多' }).click();
    await page.waitForSelector('.m-sheet', { timeout: 5000 });
    await page.waitForTimeout(300);
    const grip = await page.locator('.m-sheet-grip').boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + 180, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    check('底部抽屉支持跟手下拉关闭', (await page.locator('.m-sheet').count()) === 0);

    // 6b) 删除 / 恢复 / 改名的列表一致性（乐观更新后不允许旧快照盖回来）
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list', { timeout: 15000 });
    await page.waitForTimeout(700);
    const beforeRows = await page.locator('.m-list .m-row').count();
    const swipeRow = page.locator('.m-list .m-row').filter({ hasText: '顶层笔记' }).first();
    const sb = await swipeRow.boundingBox();
    await page.mouse.move(sb.x + sb.width - 30, sb.y + sb.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(sb.x + sb.width - 30 - i * 12, sb.y + sb.height / 2);
      await page.waitForTimeout(12);
    }
    await page.mouse.up();
    await page.waitForTimeout(350);
    await page.locator('.m-swipe-act', { hasText: '删除' }).first().click({ force: true });
    await page.waitForTimeout(450);
    const afterRows = await page.locator('.m-list .m-row').count();
    check(
      '左滑删除后条目立刻从列表消失、条数减一',
      (await page.locator('.m-list .m-row').filter({ hasText: '顶层笔记' }).count()) === 0 && afterRows === beforeRows - 1,
      `${beforeRows} → ${afterRows}`,
    );

    await page.goto(BASE + '/m/trash', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-trash', { timeout: 10000 });
    await page.waitForTimeout(700);
    const trashTitles = await page.locator('.m-trash .m-row-title').allInnerTexts();
    check('回收站出现刚删除的笔记', trashTitles.includes('顶层笔记'), trashTitles.join('|'));
    await page.locator('.m-trash .m-row').filter({ hasText: '顶层笔记' }).first().click();
    await page.waitForTimeout(400);
    await page.locator('.m-sheet').getByText('恢复', { exact: true }).first().click();
    await page.waitForTimeout(700);
    check(
      '恢复后条目立刻从回收站消失',
      (await page.locator('.m-trash .m-row').filter({ hasText: '顶层笔记' }).count()) === 0,
      `${await page.locator('.m-trash .m-row').count()} 行`,
    );

    const excerpt = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const made = await notesApi.create({ title: '改名摘要', content: '这是一段用于验证摘要的正文' });
      const renamed = await notesApi.update(made.note.id, { title: '改名摘要二' });
      const list = await notesApi.list();
      const row = list.items.find((item) => item.id === renamed.note.id);
      await notesApi.remove(renamed.note.id);
      return row ? row.excerpt : '';
    });
    check('改名后列表条目立刻带摘要（不留空）', excerpt.includes('这是一段用于验证摘要的正文'), excerpt);

    // 6c) 编辑器「链接到笔记」：插 `[[` 后弹全部候选；继续输入查询词菜单不消失；选中后落成完整 [[名字]]
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list', { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.locator('.m-fab-wrap .m-fab').click();
    await page.waitForTimeout(300);
    await page.locator('.m-fab-pill').filter({ hasText: '新建笔记' }).click();
    await page.waitForURL(/\/m\/edit\//, { timeout: 10000 });
    await page.waitForTimeout(1200);
    await page.locator('.m-tools button[aria-label="更多"]').click();
    await page.waitForSelector('.m-sheet', { timeout: 5000 });
    await page.locator('.m-sheet').getByText('链接到笔记', { exact: true }).first().click();
    await page.waitForTimeout(500);
    check(
      '工具栏插入笔记链接后弹出补全菜单',
      (await page.locator('.wikilink-menu').count()) === 1 && (await page.locator('.wikilink-item').count()) >= 2,
      `${await page.locator('.wikilink-item').count()} 项`,
    );
    await page.keyboard.type('顶层');
    await page.waitForTimeout(450);
    const wlItems = await page.locator('.wikilink-item').allInnerTexts();
    check(
      '在链接里继续输入查询词，菜单不消失并收敛到匹配项',
      wlItems.some((t) => t.includes('顶层笔记')),
      wlItems.join(' | '),
    );
    await page.locator('.wikilink-item').filter({ hasText: '顶层笔记' }).first().click();
    await page.waitForTimeout(450);
    const wlText = (await page.locator('.ProseMirror').first().innerText()).trim();
    check('选中候选后写入完整 [[名字]]（不带多余括号）', wlText === '[[顶层笔记]]', JSON.stringify(wlText));
    await page.locator('.m-edit .m-back').first().click();
    await page.waitForSelector('.m-list', { timeout: 10000 });
    await page.waitForTimeout(1800);
    const savedRow = await page.locator('.m-list .m-row').filter({ hasText: '未命名' }).first().innerText();
    check(
      '保存后返回列表：条目摘要立刻显示，后台推送完也不变空',
      savedRow.includes('[[顶层笔记]]'),
      savedRow.replace(/\n/g, ' / '),
    );

    // 6d) 边缘侧滑返回（MobileShell 手势 → back.ts 统一返回；mock 数据独立于前序删除/恢复/新建）
    const swipePause = (ms) => new Promise((r) => setTimeout(r, ms));
    const swipeBack = async (fromX, toX, opts = {}) => {
      const y = opts.y ?? 420;
      const steps = opts.steps ?? 12;
      const stepDelay = opts.stepDelay ?? 10;
      await page.mouse.move(fromX, y);
      await page.mouse.down();
      for (let i = 1; i <= steps; i++) {
        await page.mouse.move(fromX + ((toX - fromX) * i) / steps, y);
        if (stepDelay) await swipePause(stepDelay);
      }
      if (opts.hold) await swipePause(opts.hold);
      await page.mouse.up();
    };
    const stageX = () =>
      page.evaluate(() => {
        const el = document.querySelector('.m-swipe-stage');
        return el ? el.getBoundingClientRect().x : null;
      });
    const hintInfo = () =>
      page.evaluate(() => {
        const el = document.querySelector('.m-swipe-hint');
        if (!el) return { opacity: 0, x: 0, right: 0 };
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return { opacity: Number(cs.opacity), x: r.x, right: r.right };
      });

    // 独立笔记/文件夹走 App 自己的 API 创建（本地副本 + mock DAV 同步可见，不依赖前序状态；
    // 直接 H.mock.putNote 不会刷新已登录页面的本地副本）
    await page.evaluate(async () => {
      const { notesApi, foldersApi } = await import('/src/storage/notes.ts');
      await notesApi.create({ title: '验收笔记', content: '验收正文，侧滑返回用。' });
      await notesApi.create({ title: '侧滑A', content: 'A 的正文，参见 [[侧滑B]]。' });
      await notesApi.create({ title: '侧滑B', content: 'B 的正文，参见 [[侧滑C]]。' });
      await notesApi.create({ title: '侧滑C', content: 'C 的正文。' });
      const f0 = await foldersApi.create({ name: '侧滑夹', parent_id: null });
      const f1 = await foldersApi.create({ name: '一层', parent_id: f0.folder.id });
      await foldersApi.create({ name: '二层', parent_id: f1.folder.id });
    });

    // 根 Tab 列表页：swipeBackArmed=false，边缘拖动不该位移，也不该显徽标
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list', { timeout: 15000 });
    await page.waitForTimeout(600);
    await swipeBack(8, 228);
    await page.waitForTimeout(300);
    const rootSwipeX = await stageX();
    const rootSwipeHint = await hintInfo();
    check(
      '侧滑返回：根 Tab 列表页起手不位移、不显徽标',
      new URL(page.url()).pathname === '/m' && Math.abs(rootSwipeX) < 1 && rootSwipeHint.opacity === 0,
      `x=${rootSwipeX} hint=${rootSwipeHint.opacity}`,
    );

    // 阅读页：左缘向右拖 → 内容跟手 + 徽标渐显；拖 220px 松手回到列表并复位
    await page.locator('.m-list .m-row').filter({ hasText: '验收笔记' }).first().click();
    await page.waitForSelector('.m-reader', { timeout: 10000 });
    await page.waitForFunction(
      () => document.querySelector('.m-reader h1.title')?.textContent?.includes('验收笔记'),
      null,
      { timeout: 8000 },
    );
    await page.waitForTimeout(400);
    await page.mouse.move(8, 420);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) {
      await page.mouse.move(8 + (110 * i) / 6, 420);
      await page.waitForTimeout(12);
    }
    await page.waitForTimeout(50);
    const followX = await stageX();
    const hintMid = await hintInfo();
    check(
      '侧滑返回：阅读页拖动跟手平移且边缘徽标渐显',
      Math.abs(followX - 110) < 5 && hintMid.opacity > 0.2 && hintMid.opacity <= 1 && hintMid.x < 40,
      `stageX=${followX.toFixed(1)} hintOpacity=${hintMid.opacity.toFixed(2)}`,
    );
    for (let i = 7; i <= 12; i++) {
      await page.mouse.move(8 + (220 * i) / 12, 420);
      await page.waitForTimeout(10);
    }
    await page.mouse.up();
    await page.waitForURL((u) => new URL(String(u)).pathname === '/m', { timeout: 6000 });
    await page.waitForTimeout(400);
    const backX = await stageX();
    check(
      '侧滑返回：阅读页左缘拖 220px 松手回到列表并复位',
      new URL(page.url()).pathname === '/m' && backX === 0,
      `path=${new URL(page.url()).pathname} x=${backX}`,
    );

    // 阅读页：只拖 40px 松手不触发返回，留在阅读页且 transform 复位
    await page.locator('.m-list .m-row').filter({ hasText: '验收笔记' }).first().click();
    await page.waitForSelector('.m-reader', { timeout: 10000 });
    await page.waitForTimeout(350);
    await swipeBack(8, 48, { steps: 8, stepDelay: 10, hold: 160 });
    await page.waitForTimeout(450);
    const shortX = await stageX();
    const shortHint = await hintInfo();
    check(
      '侧滑返回：拖 40px 松手留在阅读页且 transform 复位',
      /\/m\/note\//.test(new URL(page.url()).pathname) && Math.abs(shortX) < 0.5 && shortHint.opacity === 0,
      `path=${new URL(page.url()).pathname} x=${shortX} hint=${shortHint.opacity}`,
    );

    // wikilink 链 A→B→C：连续两次侧滑逐级退回 B 再回 A
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list', { timeout: 15000 });
    await page.waitForTimeout(500);
    await page.locator('.m-list .m-row').filter({ hasText: '侧滑A' }).first().click();
    await page.waitForSelector('.m-reader', { timeout: 10000 });
    await page.waitForFunction(
      () => document.querySelector('.m-reader h1.title')?.textContent?.includes('侧滑A'),
      null,
      { timeout: 8000 },
    );
    await page.waitForTimeout(300);
    await page.locator('a.md-wikilink[data-wikilink="侧滑B"]').first().click();
    await page.waitForFunction(
      () => document.querySelector('.m-reader h1.title')?.textContent?.includes('侧滑B'),
      null,
      { timeout: 8000 },
    );
    await page.waitForTimeout(300);
    await page.locator('a.md-wikilink[data-wikilink="侧滑C"]').first().click();
    await page.waitForFunction(
      () => document.querySelector('.m-reader h1.title')?.textContent?.includes('侧滑C'),
      null,
      { timeout: 8000 },
    );
    await page.waitForTimeout(350);
    const pathC = new URL(page.url()).pathname;
    await swipeBack(8, 228);
    await page.waitForFunction(
      () => document.querySelector('.m-reader h1.title')?.textContent?.includes('侧滑B'),
      null,
      { timeout: 6000 },
    );
    await page.waitForTimeout(450);
    const pathB = new URL(page.url()).pathname;
    const wikilinkXB = await stageX();
    await swipeBack(8, 228);
    await page.waitForFunction(
      () => document.querySelector('.m-reader h1.title')?.textContent?.includes('侧滑A'),
      null,
      { timeout: 6000 },
    );
    await page.waitForTimeout(450);
    const pathA = new URL(page.url()).pathname;
    const wikilinkXA = await stageX();
    check(
      '侧滑返回：wikilink 链 A→B→C 连续两次侧滑逐级回到 A',
      pathC !== pathB && pathB !== pathA && wikilinkXB === 0 && wikilinkXA === 0,
      `${pathC} → ${pathB} → ${pathA}`,
    );

    // 嵌套文件夹：逐级侧滑回上一级直到根目录，根部不再能滑出
    await page.goto(BASE + '/m/folders', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-folders', { timeout: 15000 });
    await page.waitForTimeout(700);
    if (await page.locator('.m-pathbar').count()) {
      // 前序步骤留下的「上次打开的文件夹」记忆：先经路径条「全部」回根目录
      await page.locator('.m-pathbar .m-path-chip').first().click();
      await page.waitForTimeout(500);
    }
    await page.locator('.m-folder-row').filter({ hasText: '侧滑夹' }).first().click();
    await page.waitForSelector('.m-pathbar', { timeout: 6000 });
    await page.waitForTimeout(450);
    await page.locator('.m-folder-row').filter({ hasText: '一层' }).first().click();
    await page.waitForFunction(
      () => document.querySelector('.m-pathbar')?.textContent?.includes('一层'),
      null,
      { timeout: 6000 },
    );
    await page.waitForTimeout(450);
    await page.locator('.m-folder-row').filter({ hasText: '二层' }).first().click();
    await page.waitForFunction(
      () => document.querySelector('.m-pathbar')?.textContent?.includes('二层'),
      null,
      { timeout: 6000 },
    );
    await page.waitForTimeout(500);
    const fChips0 = (await page.locator('.m-pathbar .m-path-chip').allInnerTexts()).join('/');
    // 新时序：滑出 170ms + 有处理器时 110ms 兜底归位，每次留 600ms 余量
    await swipeBack(8, 228);
    await page.waitForTimeout(600);
    const fChips1 = (await page.locator('.m-pathbar .m-path-chip').allInnerTexts()).join('/');
    const fX1 = await stageX();
    await swipeBack(8, 228);
    await page.waitForTimeout(600);
    const fChips2 = (await page.locator('.m-pathbar .m-path-chip').allInnerTexts()).join('/');
    const fX2 = await stageX();
    await swipeBack(8, 228);
    await page.waitForTimeout(650);
    const fRootBar = await page.locator('.m-pathbar').count();
    const fX3 = await stageX();
    check(
      '侧滑返回：嵌套文件夹逐级侧滑回上一级直到根，且每次归位',
      fChips0 === '全部/侧滑夹/一层/二层' &&
        fChips1 === '全部/侧滑夹/一层' &&
        fChips2 === '全部/侧滑夹' &&
        fRootBar === 0 &&
        fX1 === 0 &&
        fX2 === 0 &&
        fX3 === 0,
      `${fChips0} → ${fChips1} → ${fChips2} → 根目录 x=${fX1}/${fX2}/${fX3}`,
    );
    await page.mouse.move(8, 420);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(8 + (150 * i) / 8, 420);
      await page.waitForTimeout(12);
    }
    const fRootDragX = await stageX();
    await page.mouse.up();
    await page.waitForTimeout(350);
    const fRootAfterX = await stageX();
    check(
      '侧滑返回：文件夹根目录不再能侧滑移出',
      Math.abs(fRootDragX) < 1 && fRootAfterX === 0 && new URL(page.url()).pathname === '/m/folders',
      `dragX=${fRootDragX} afterX=${fRootAfterX}`,
    );

    // 编辑页：侧滑返回前先落盘（输入后立刻滑，早于 700ms 防抖保存）
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list', { timeout: 15000 });
    await page.waitForTimeout(500);
    await page.locator('.m-list .m-row').filter({ hasText: '验收笔记' }).first().click();
    await page.waitForSelector('.m-reader', { timeout: 10000 });
    await page.waitForTimeout(350);
    const swNoteId = new URL(page.url()).pathname.split('/m/note/')[1];
    await page.locator('.m-reader-bar .bar-btn', { hasText: '编辑' }).click();
    await page.waitForURL(/\/m\/edit\//, { timeout: 10000 });
    await page.waitForSelector('.ProseMirror', { timeout: 10000 });
    await page.waitForTimeout(700);
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' 侧滑保存');
    await swipeBack(8, 228, { steps: 10, stepDelay: 8, hold: 0 });
    await page.waitForURL((u) => new URL(String(u)).pathname.startsWith('/m/note/'), { timeout: 8000 });
    await page.waitForTimeout(550);
    const swSaved = await page.evaluate(async (id) => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const res = await notesApi.get(id);
      return res.note.content;
    }, swNoteId);
    check(
      '侧滑返回：编辑页侧滑返回前会先把改动落盘',
      swSaved.includes('侧滑保存'),
      JSON.stringify(swSaved.slice(0, 50)),
    );

    // 左手模式：右缘向左滑生效（内容向左跟手、徽标在右缘且镜像）
    await page.evaluate(() => localStorage.setItem('donote.mobile.handedness', 'left'));
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list', { timeout: 15000 });
    await page.waitForTimeout(600);
    const isLeftyMode = await page.evaluate(() => document.documentElement.classList.contains('is-lefty'));
    await page.locator('.m-list .m-row').filter({ hasText: '侧滑C' }).first().click();
    await page.waitForSelector('.m-reader', { timeout: 10000 });
    await page.waitForTimeout(400);
    await page.mouse.move(382, 420);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) {
      await page.mouse.move(382 - (110 * i) / 6, 420);
      await page.waitForTimeout(12);
    }
    await page.waitForTimeout(50);
    const leftyX = await stageX();
    const leftyHint = await hintInfo();
    const leftySvg = await page.evaluate(() => {
      const svg = document.querySelector('.m-swipe-hint svg');
      return svg ? getComputedStyle(svg).transform : '';
    });
    check(
      '侧滑返回：左手模式右缘向左滑跟手、徽标在右缘且箭头镜像',
      isLeftyMode && Math.abs(leftyX + 110) < 5 && leftyHint.opacity > 0.2 && leftyHint.right > 350 && /matrix\(-1/.test(leftySvg),
      `lefty=${isLeftyMode} stageX=${leftyX.toFixed(1)} hintRight=${leftyHint.right.toFixed(1)} svg=${leftySvg}`,
    );
    for (let i = 7; i <= 12; i++) {
      await page.mouse.move(382 - (220 * i) / 12, 420);
      await page.waitForTimeout(10);
    }
    await page.mouse.up();
    await page.waitForURL((u) => new URL(String(u)).pathname === '/m', { timeout: 6000 });
    await page.waitForTimeout(450);
    const leftyBackX = await stageX();
    check(
      '侧滑返回：左手模式右缘向左拖 220px 松手回到列表',
      new URL(page.url()).pathname === '/m' && leftyBackX === 0,
      `path=${new URL(page.url()).pathname} x=${leftyBackX}`,
    );
    // 左手模式下左缘起手不生效
    await page.locator('.m-list .m-row').filter({ hasText: '侧滑C' }).first().click();
    await page.waitForSelector('.m-reader', { timeout: 10000 });
    await page.waitForTimeout(350);
    await swipeBack(8, 228);
    await page.waitForTimeout(450);
    const leftyWrongEdgeX = await stageX();
    check(
      '侧滑返回：左手模式下左缘起手不生效',
      /\/m\/note\//.test(new URL(page.url()).pathname) && Math.abs(leftyWrongEdgeX) < 0.5,
      `path=${new URL(page.url()).pathname} x=${leftyWrongEdgeX}`,
    );
    await page.evaluate(() => localStorage.removeItem('donote.mobile.handedness'));

    // 安卓壳（注入 DoNoteAndroid）由系统返回键 / 系统手势统一接管，网页层边缘侧滑让位（避免双触发）
    await ctx.addInitScript(() => {
      window.DoNoteAndroid = {};
    });
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list', { timeout: 15000 });
    await page.waitForTimeout(600);
    const androidBridgeSeen = await page.evaluate(() => Boolean(window.DoNoteAndroid));
    await page.locator('.m-list .m-row').filter({ hasText: '侧滑C' }).first().click();
    await page.waitForSelector('.m-reader', { timeout: 10000 });
    await page.waitForTimeout(400);
    await page.mouse.move(8, 420);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(8 + (180 * i) / 10, 420);
      await page.waitForTimeout(12);
    }
    const androidDragX = await stageX();
    await page.mouse.up();
    await page.waitForTimeout(450);
    const androidAfterPath = new URL(page.url()).pathname;
    check(
      '侧滑返回：检测到安卓壳（DoNoteAndroid）时网页边缘侧滑不生效',
      androidBridgeSeen && Math.abs(androidDragX) < 1 && /\/m\/note\//.test(androidAfterPath),
      `bridge=${androidBridgeSeen} dragX=${androidDragX} path=${androidAfterPath}`,
    );

    // 6e) 统一笔记模型：文件夹 Tab = 文件夹 + 笔记；任意笔记可新建子笔记并静默升级；旧页面形态行为一致
    const longPressEl = async (locator) => {
      await locator.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      const box = await locator.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(650);
      await page.mouse.up();
      await page.waitForTimeout(450);
    };
    await page.goto(BASE + '/m/folders', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-folders', { timeout: 15000 });
    await page.waitForTimeout(900);
    if (await page.locator('.m-pathbar').count()) {
      await page.locator('.m-pathbar .m-path-chip').first().click();
      await page.waitForTimeout(500);
    }
    const folderTabText = await page.locator('.m-folders').innerText();
    check('统一：文件夹 Tab 无「页面 / 子页面 / 新建页面」文案', !/页面/.test(folderTabText), folderTabText.match(/.{0,8}页面.{0,8}/g)?.join('|') || '');
    const oldPageRow = page.locator('.m-folders .m-note-row').filter({ hasText: '老目录笔记' }).first();
    await oldPageRow.waitFor({ timeout: 8000 });
    const oldPageBadge = await oldPageRow.locator('.m-row-children').innerText().catch(() => '');
    const oldPageDrillCount = await oldPageRow.locator('xpath=..').locator('.note-drill').count();
    check('统一：旧目录页面笔记作为笔记行（徽标 3 个子项 + 下钻按钮）', oldPageBadge === '3 个子项' && oldPageDrillCount === 1, `${oldPageBadge} drill=${oldPageDrillCount}`);
    await oldPageRow.locator('xpath=..').locator('.note-drill').click();
    await page.waitForSelector('.m-pathbar', { timeout: 6000 });
    await page.waitForTimeout(500);
    const oldChips = (await page.locator('.m-pathbar .m-path-chip').allInnerTexts()).join('/');
    const oldFolders = await page.locator('.m-folders .m-folder-row .m-row-title').allInnerTexts();
    const oldNotes = await page.locator('.m-folders .m-note-row .m-row-title').allInnerTexts();
    check(
      '统一：旧目录页面笔记下钻显示它的子文件夹与子笔记',
      oldChips === '全部/老目录笔记' && oldFolders.includes('子夹') && oldNotes.includes('子书本') && oldNotes.includes('子笔记一'),
      `${oldChips} folders=${oldFolders.join(',')} notes=${oldNotes.join(',')}`,
    );
    await page.locator('.m-pathbar .m-path-chip').first().click();
    await page.waitForTimeout(500);
    await page.locator('.m-fab-wrap .m-fab').click();
    await page.waitForTimeout(350);
    const mergePills = (await page.locator('.m-fab-pill').allInnerTexts()).map((x) => x.replace(/\s+/g, ''));
    check(
      '统一：FAB 仅两枚（新建文件夹 / 新建笔记），无新建页面',
      mergePills.length === 2 && mergePills.includes('新建文件夹') && mergePills.includes('新建笔记'),
      mergePills.join(' | '),
    );
    await page.locator('.m-fab-pill').filter({ hasText: '新建笔记' }).click();
    await page.waitForURL(/\/m\/edit\//, { timeout: 10000 });
    await page.waitForSelector('.m-title', { timeout: 10000 });
    await page.waitForTimeout(500);
    await page.locator('.m-title').fill('E2E父笔记');
    await page.locator('.m-edit .ProseMirror').click();
    await page.keyboard.type('E2E父正文');
    await page.waitForTimeout(1500);
    await page.waitForFunction(() => document.querySelector('.m-edit .state')?.textContent?.includes('已保存'), undefined, { timeout: 10000 });
    await page.locator('.m-edit .m-action').click();
    await page.waitForSelector('.m-folders', { timeout: 10000 });
    await page.waitForTimeout(900);
    const parentRow = page.locator('.m-folders .m-note-row').filter({ hasText: 'E2E父笔记' }).first();
    await parentRow.waitFor({ timeout: 8000 });
    await longPressEl(parentRow);
    await page.waitForSelector('.m-sheet', { timeout: 5000 });
    await page.waitForTimeout(250);
    const mergedActionItems = await page.locator('.m-sheet .m-sheet-item').allInnerTexts();
    check('统一：笔记长按菜单含「新建子笔记」且无页面文案', mergedActionItems.some((x) => x.includes('新建子笔记')) && !mergedActionItems.join('|').includes('页面'), mergedActionItems.join('|'));
    await page.locator('.m-sheet .m-sheet-item').filter({ hasText: '新建子笔记' }).click();
    await page.waitForURL(/\/m\/edit\//, { timeout: 10000 });
    await page.waitForTimeout(600);
    check(
      '统一：普通笔记新建子笔记时静默升级为 目录/index.md，子笔记进编辑页',
      H.mock.NODES.has('E2E父笔记/index.md') && !H.mock.NODES.has('E2E父笔记.md') && page.url().includes('?new=1'),
      page.url(),
    );
    await page.waitForSelector('.m-title', { timeout: 10000 });
    await page.waitForTimeout(500);
    await page.locator('.m-title').fill('E2E子笔记');
    await page.locator('.m-edit .ProseMirror').click();
    await page.keyboard.type('E2E子正文');
    await page.waitForTimeout(1500);
    await page.waitForFunction(() => document.querySelector('.m-edit .state')?.textContent?.includes('已保存'), undefined, { timeout: 10000 });
    await page.locator('.m-edit .m-action').click();
    await page.waitForSelector('.m-folders', { timeout: 10000 });
    await page.waitForTimeout(1000);
    const parentRow2 = page.locator('.m-folders .m-note-row').filter({ hasText: 'E2E父笔记' }).first();
    await parentRow2.waitFor({ timeout: 8000 });
    const childBadge = await parentRow2.locator('.m-row-children').innerText().catch(() => '');
    const rootTitlesAfter = await page.locator('.m-folders .m-note-row .m-row-title').allInnerTexts();
    check(
      '统一：返回文件夹 Tab 父笔记带「1 篇子笔记」+下钻，子笔记不在根级重复',
      childBadge === '1 篇子笔记' && !rootTitlesAfter.includes('E2E子笔记') && (await parentRow2.locator('xpath=..').locator('.note-drill').count()) === 1,
      `${childBadge} roots=${rootTitlesAfter.join(',')}`,
    );
    await parentRow2.locator('xpath=..').locator('.note-drill').click();
    await page.waitForSelector('.m-pathbar', { timeout: 6000 });
    await page.waitForTimeout(500);
    const childChips = (await page.locator('.m-pathbar .m-path-chip').allInnerTexts()).join('/');
    const childTitles = await page.locator('.m-folders .m-note-row .m-row-title').allInnerTexts();
    check(
      '统一：笔记容器路径条 全部/父笔记，可下钻看到子笔记',
      childChips === '全部/E2E父笔记' && childTitles.includes('E2E子笔记'),
      `${childChips} :: ${childTitles.join(',')}`,
    );

    // 6f) 0.4.28 移动端：移入笔记目标树与撤销 / 批量删除撤销 toast / 搜索高亮+筛选+最近搜索 / 回收站多选批量
    await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const mk = async (title, content, tags) => {
        const r = await notesApi.create({ title, content });
        if (tags && tags.length) {
          // 等创建落地后再写标签，避免 create→update 连发偶发冲突副本
          await wait(240);
          await notesApi.update(r.note.id, { tags });
          await wait(140);
        }
      };
      await mk('撤销移动源', '准备移入另一篇笔记。');
      await mk('撤销目标笔记', '作为被移入的目标笔记。');
      await mk('撤销删除源', '批量删除后可撤销。');
      await mk('火星预算计划', '计划一次极光之旅，预算两万元。', ['旅行']);
      await mk('月度复盘', '本周提到火星与搜索高亮。', ['复盘']);
      await mk('火星纪要', '讨论里程碑与排期。', ['会议']);
      await mk('随手记', '这里没有那个关键词。', ['火星']);
      await mk('回收甲', '回收站批量恢复甲。');
      await mk('回收乙', '回收站批量恢复乙。');
    });
    const waitNodes = async (fn, timeout = 6000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        if (fn(H.mock.NODES)) return true;
        await page.waitForTimeout(100);
      }
      return false;
    };

    // (1) 移入笔记：目标树（根 / 文件夹 / 笔记、当前置灰打勾、排除自己）→ note→note 升级 → 撤销
    await page.goto(BASE + '/m/folders', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-folders .m-card .m-row', { timeout: 15000 });
    await page.waitForTimeout(700);
    if (await page.locator('.m-pathbar').count()) {
      await page.locator('.m-pathbar .m-path-chip').first().click();
      await page.waitForTimeout(450);
    }
    await longPressEl(page.locator('.m-folders .m-note-row').filter({ hasText: '撤销移动源' }).first());
    await page.waitForSelector('.m-sheet', { timeout: 5000 });
    await page.waitForTimeout(300);
    await page.locator('.m-sheet .m-sheet-item').filter({ hasText: '移动到文件夹' }).click();
    await page.waitForFunction(() => document.querySelector('.m-sheet h2')?.textContent?.trim() === '移动到', undefined, { timeout: 8000 });
    await page.waitForTimeout(450);
    const moveSheetInfo = await page.evaluate(() => {
      const items = [...document.querySelectorAll('.m-sheet .m-sheet-item:not(.m-sheet-cancel)')];
      return {
        labels: items.map((el) => el.querySelector('.m-sheet-label')?.textContent?.trim() || ''),
        icons: items.every((el) => !!el.querySelector('.m-sheet-ico')),
        current: document.querySelector('.m-sheet .m-sheet-item.is-current .m-sheet-label')?.textContent?.trim() || '',
        currentDisabled: document.querySelector('.m-sheet .m-sheet-item.is-current')?.disabled === true,
        currentNote: document.querySelector('.m-sheet .m-sheet-item.is-current .m-sheet-note')?.textContent?.trim() || '',
      };
    });
    await page.locator('.m-sheet .m-sheet-item').filter({ hasText: '撤销目标笔记' }).click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已移动 1 项'), undefined, { timeout: 8000 });
    await page.waitForTimeout(200);
    const moveToast = await page.evaluate(() => ({ msg: document.querySelector('.toast-msg')?.textContent || '', act: document.querySelector('.toast-act')?.textContent?.trim() || '' }));
    const moveNodes = await waitNodes((n) => n.has('撤销目标笔记/index.md') && n.has('撤销目标笔记/撤销移动源.md') && !n.has('撤销目标笔记.md') && !n.has('撤销移动源.md'));
    await page
      .waitForFunction(() => ![...document.querySelectorAll('.m-folders .m-note-row .m-row-title')].some((el) => el.textContent.includes('撤销移动源')), undefined, { timeout: 8000 })
      .catch(() => {});
    await page.waitForTimeout(300);
    const movedTargetRow = page.locator('.m-folders .m-note-row').filter({ hasText: '撤销目标笔记' }).first();
    const movedBadge = await movedTargetRow.locator('.m-row-children').innerText().catch(() => '');
    const movedDrill = await movedTargetRow.locator('xpath=..').locator('.note-drill').count();
    check(
      '移入笔记：目标树含根/文件夹/笔记与图标，当前根目录置灰「当前」，自己不在目标里；移入后目标升级 index.md、带「1 篇子笔记」+下钻、toast 带撤销',
      moveSheetInfo.labels.includes('根目录') &&
        moveSheetInfo.labels.includes('侧滑夹') &&
        moveSheetInfo.labels.includes('撤销目标笔记') &&
        moveSheetInfo.labels.includes('E2E父笔记') &&
        !moveSheetInfo.labels.includes('撤销移动源') &&
        moveSheetInfo.icons &&
        moveSheetInfo.current === '根目录' &&
        moveSheetInfo.currentDisabled &&
        moveSheetInfo.currentNote === '当前' &&
        moveToast.msg === '已移动 1 项' &&
        moveToast.act === '撤销' &&
        moveNodes &&
        movedBadge === '1 篇子笔记' &&
        movedDrill === 1,
      `labels=${moveSheetInfo.labels.slice(0, 6).join('/')}…(n=${moveSheetInfo.labels.length}) cur=${moveSheetInfo.current}/${moveSheetInfo.currentDisabled}/${moveSheetInfo.currentNote} toast=${JSON.stringify(moveToast)} nodes=${moveNodes} badge=${movedBadge} drill=${movedDrill}`,
    );
    await page.locator('.toast-act').click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已撤销'), undefined, { timeout: 8000 });
    const undoMoveNodes = await waitNodes((n) => n.has('撤销移动源.md') && n.has('撤销目标笔记/index.md') && !n.has('撤销目标笔记/撤销移动源.md'), 8000);
    const undoMoveRow = await page
      .locator('.m-folders .m-note-row')
      .filter({ hasText: '撤销移动源' })
      .first()
      .waitFor({ timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    check('移入笔记可撤销：点 toast「撤销」后源笔记回到根级、目标目录下不再有它', undoMoveNodes && undoMoveRow, `nodes=${undoMoveNodes} row=${undoMoveRow}`);
    await page.waitForTimeout(1900);

    // (2) 批量删除 + 撤销 toast
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list .m-note-row', { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.locator('.m-list .m-bar .m-action').click();
    await page.waitForSelector('.m-list .m-batch');
    await page.waitForTimeout(220);
    await page.locator('.m-list .m-note-row').filter({ hasText: '撤销删除源' }).first().click();
    await page.waitForTimeout(250);
    await page.locator('.m-list .m-batch button').filter({ hasText: '删除' }).click();
    await page.waitForSelector('.m-sheet');
    await page.waitForTimeout(340);
    await page.locator('.m-sheet .m-sheet-item').filter({ hasText: '移入回收站' }).click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已移入回收站'), undefined, { timeout: 8000 });
    const delGone = await page
      .waitForFunction(() => ![...document.querySelectorAll('.m-list .m-note-row .m-row-title')].some((el) => el.textContent.includes('撤销删除源')), undefined, { timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    const delToast = await page.evaluate(() => ({
      msg: document.querySelector('.toast-msg')?.textContent || '',
      act: document.querySelector('.toast-act')?.textContent?.trim() || '',
    }));
    await page.locator('.toast-act').click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已撤销'), undefined, { timeout: 8000 });
    const delBack = await page
      .locator('.m-list .m-note-row')
      .filter({ hasText: '撤销删除源' })
      .first()
      .waitFor({ timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    check(
      '批量删除可撤销：行立刻消失 + toast 带「撤销」；点撤销后条目与列表行回来',
      delGone && delToast.msg.includes('已移入回收站') && delToast.act === '撤销' && delBack,
      `gone=${delGone} toast=${JSON.stringify(delToast)} back=${delBack}`,
    );
    await page.waitForTimeout(1900);

    // (3) 搜索增强：纯文本分片高亮 + 筛选 chip + 最近搜索
    await page.goto(BASE + '/m/search', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-search-page input', { timeout: 12000 });
    await page.waitForTimeout(350);
    await page.locator('.m-search input').fill('火星');
    await page.waitForFunction(() => document.querySelectorAll('.m-search-page .m-note-row').length === 4, undefined, { timeout: 10000 });
    await page.waitForTimeout(280);
    const searchInfo = await page.evaluate(() => ({
      titles: [...document.querySelectorAll('.m-search-page .m-note-row .m-row-title')].map((x) => x.textContent.trim()),
      hits: [...document.querySelectorAll('.m-search-page .m-note-row .m-hi')].map((x) => x.textContent),
      subHits: document.querySelectorAll('.m-search-page .m-note-row .m-row-sub .m-hi').length,
      foreign: [...document.querySelectorAll('.m-search-page .m-note-row .m-row-title *, .m-search-page .m-note-row .m-row-sub *')].filter((x) => x.tagName !== 'SPAN').length,
      chips: [...document.querySelectorAll('.m-filter-chip')].map((x) => x.textContent.trim()),
    }));
    const chipPick = async (label) => {
      await page.locator('.m-filter-chip').filter({ hasText: label }).click();
      await page.waitForTimeout(260);
      return (await page.locator('.m-search-page .m-note-row .m-row-title').allInnerTexts()).map((x) => x.trim());
    };
    const byTitle = await chipPick('标题');
    const byBody = await chipPick('正文');
    const byTag = await chipPick('标签');
    check(
      '搜索增强：标题/正文摘要纯文本分片高亮（.m-hi，不拼 HTML）+ 全部/标题/正文/标签筛选',
      searchInfo.titles.length === 4 &&
        ['火星预算计划', '火星纪要', '月度复盘', '随手记'].every((t) => searchInfo.titles.includes(t)) &&
        searchInfo.hits.length >= 3 &&
        searchInfo.hits.every((h) => h === '火星') &&
        searchInfo.subHits >= 1 &&
        searchInfo.foreign === 0 &&
        searchInfo.chips.join('|') === '全部|标题|正文|标签' &&
        byTitle.sort().join('|') === '火星纪要|火星预算计划' &&
        byBody.join('|') === '月度复盘' &&
        byTag.join('|') === '随手记',
      `titles=${searchInfo.titles.join('/')} hits=${searchInfo.hits.length} sub=${searchInfo.subHits} foreign=${searchInfo.foreign} title=${byTitle.join('/')} body=${byBody.join('/')} tag=${byTag.join('/')}`,
    );
    await page.locator('.m-search .clear').click();
    await page.waitForTimeout(380);
    const recentShown = await page.evaluate(() => ({
      chips: [...document.querySelectorAll('.m-recent-hit')].map((x) => x.textContent.trim()),
      ls: localStorage.getItem('donote.mobile.search.recent') || '',
    }));
    await page.locator('.m-recent-head button').click();
    await page.waitForTimeout(260);
    const recentCleared = await page.evaluate(() => ({
      chips: document.querySelectorAll('.m-recent-chip').length,
      ls: localStorage.getItem('donote.mobile.search.recent') || '',
      empty: (document.querySelector('.m-search-page .m-empty')?.textContent || '').includes('搜点什么'),
    }));
    check(
      '最近搜索：搜索后显示 chip 并写入 localStorage（最多 8 条），可一键清空',
      recentShown.chips.includes('火星') && recentShown.ls.includes('火星') && recentCleared.chips === 0 && recentCleared.ls === '[]' && recentCleared.empty,
      `shown=${JSON.stringify(recentShown)} cleared=${JSON.stringify(recentCleared)}`,
    );

    // (4) 回收站多选批量恢复（底栏 4 键）
    await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      for (const title of ['回收甲', '回收乙']) {
        const n = all.find((x) => x.title === title);
        if (n) await notesApi.remove(n.id);
      }
      await new Promise((r) => setTimeout(r, 800));
    });
    await page.goto(BASE + '/m/trash', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-trash-row', { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.locator('.m-trash .m-bar .m-action').filter({ hasText: '选择' }).click();
    await page.waitForSelector('.m-trash-batch');
    await page.waitForTimeout(220);
    const trashBatchBtns = await page.locator('.m-trash-batch button').allInnerTexts();
    const trashAllLabel = await page.locator('.m-trash .m-title-center').innerText();
    await page.locator('.m-trash-row').filter({ hasText: '回收甲' }).click();
    await page.locator('.m-trash-row').filter({ hasText: '回收乙' }).click();
    await page.waitForTimeout(250);
    await page.locator('.m-trash-batch button').filter({ hasText: '恢复' }).click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已恢复 2 项'), undefined, { timeout: 8000 });
    await page.waitForTimeout(350);
    const trashAfterBatch = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      return {
        restored: ['回收甲', '回收乙'].filter((t) => all.some((n) => n.title === t)),
        trashTitles: [...document.querySelectorAll('.m-trash-row .m-row-title')].map((x) => x.textContent),
        batch: document.querySelectorAll('.m-trash-batch').length,
      };
    });
    check(
      '回收站多选批量：底栏全选/恢复/彻底删除/清空四键，勾选 2 项批量恢复后行消失并回到笔记库',
      trashBatchBtns.length === 4 &&
        trashBatchBtns[0].includes('全选') &&
        trashBatchBtns[1].includes('恢复') &&
        trashBatchBtns[2].includes('彻底删除') &&
        trashBatchBtns[3].includes('清空') &&
        trashAllLabel === '已选 0 项' &&
        trashAfterBatch.restored.length === 2 &&
        !trashAfterBatch.trashTitles.includes('回收甲') &&
        !trashAfterBatch.trashTitles.includes('回收乙') &&
        trashAfterBatch.batch === 0,
      `btns=${trashBatchBtns.join('/')} title=${trashAllLabel} after=${JSON.stringify(trashAfterBatch)}`,
    );

    // 6g) 0.4.29 移动端：阅读偏好 / 搜索语法 / 图片灯箱 / 冲突提示 / Tab 回顶 / MMe 同步与备份入口
    const IMG_PNG = 'data:image/png;base64,' + 'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAYAAABOzvzpAAAAaUlEQVR4nO3QMREAIAzAwDrEEN6LjB/I8Hsuc+7uz0YHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gPRZv25bJGXB9AAAAAElFTkSuQmCC';
    await page.evaluate(async (png) => {
      const { notesApi } = await import('/src/storage/notes.ts');
      await notesApi.create({ title: '图灯箱测试', content: `前文段落。\n\n![示例图](${png})\n\n后文段落。` });
      await notesApi.create({ title: '冲突E2E', content: '共同行一\n本地行二\n共同行三' });
    }, IMG_PNG);
    await waitNodes((n) => n.has('图灯箱测试.md') && n.has('冲突E2E.md'), 6000);
    await page.waitForTimeout(400);

    // (1) MMe：同步状态卡 / 备份恢复入口 / 阅读偏好持久化
    await page.goto(BASE + '/m/me', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-me .card', { timeout: 15000 });
    await page.waitForTimeout(650);
    const me429 = await page.evaluate(() => ({
      hasReader: [...document.querySelectorAll('.m-me .sec')].some((x) => x.textContent.trim() === '阅读'),
      syncRow: [...document.querySelectorAll('.m-me .row')].some((r) => (r.querySelector('.k')?.textContent || '').includes('同步状态')),
      lastRow: [...document.querySelectorAll('.m-me .row')].some((r) => (r.querySelector('.k')?.textContent || '').includes('最近同步')),
      retry: [...document.querySelectorAll('.m-me button')].some((b) => b.textContent.trim() === '立即重试'),
      exportBtn: [...document.querySelectorAll('.m-me button')].some((b) => b.textContent.trim() === '导出整库备份'),
      restoreBtn: [...document.querySelectorAll('.m-me button')].some((b) => b.textContent.trim() === '恢复备份'),
      readerSegs: ['阅读字号', '阅读行距', '正文字体'].every((l) => !!document.querySelector(`.seg[aria-label="${l}"]`)),
      pendingRow: (() => {
        const r = [...document.querySelectorAll('.m-me .row')].find((x) => (x.querySelector('.k')?.textContent || '').trim() === '待补发');
        return r ? (r.querySelector('.v')?.textContent || '').trim() : '';
      })(),
      resetBtn: [...document.querySelectorAll('.m-me button')].some((b) => b.textContent.trim() === '恢复默认'),
    }));
    check(
      'MMe 0.4.29：阅读设置组（字号/行距/字体/恢复默认）+ 同步状态卡（同步状态/待补发 N 条/最近同步/立即重试）+ 备份恢复入口（导出整库备份/恢复备份）',
      me429.hasReader && me429.readerSegs && me429.syncRow && me429.lastRow && me429.retry && me429.exportBtn && me429.restoreBtn &&
        /^\d+ 条/.test(me429.pendingRow) && me429.resetBtn,
      JSON.stringify(me429),
    );
    await page.evaluate(() => {
      const el = document.querySelector('.m-me .m-body');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(400);
    const meBottom = await page.evaluate(() => {
      const body = document.querySelector('.m-me .m-body');
      const tabs = document.querySelector('.m-tabs')?.getBoundingClientRect();
      const pickBtn = (label) => [...document.querySelectorAll('.m-me button')].find((b) => b.textContent.trim() === label);
      const ex = pickBtn('导出整库备份')?.getBoundingClientRect();
      const re = pickBtn('恢复备份')?.getBoundingClientRect();
      const foot = document.querySelector('.m-me .foot button')?.getBoundingClientRect();
      const all = [ex, re, foot].filter(Boolean);
      const hitAt = (r) => (r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('button')?.textContent?.trim() || '' : '');
      return {
        pad: body ? getComputedStyle(body).paddingBottom : '',
        tabsTop: Math.round(tabs?.top || 0),
        maxBottom: Math.round(Math.max(...all.map((r) => r.bottom), 0)),
        exHit: hitAt(ex),
        reHit: hitAt(re),
        footHit: hitAt(foot),
      };
    });
    check(
      'MMe 底部留白：滚到底后 导出整库备份/恢复备份/断开连接 完整位于底部 Tab 栏之上且中心命中按钮（不被底栏遮挡）',
      parseFloat(meBottom.pad) >= 88 &&
        meBottom.maxBottom <= meBottom.tabsTop - 4 &&
        meBottom.exHit === '导出整库备份' &&
        meBottom.reHit === '恢复备份' &&
        meBottom.footHit.length > 0,
      JSON.stringify(meBottom),
    );
    await page.locator('.seg[aria-label="阅读字号"] button').filter({ hasText: '大' }).click();
    await page.locator('.seg[aria-label="阅读行距"] button').filter({ hasText: '宽松' }).click();
    await page.locator('.seg[aria-label="正文字体"] button').filter({ hasText: '衬线' }).click();
    await page.waitForTimeout(320);
    const prefLs = await page.evaluate(() => localStorage.getItem('donote.reader.prefs'));
    const prefNoteId = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      return (all.find((n) => n.title === '顶层笔记') || all.find((n) => n.title === '验收笔记') || all[0])?.id || '';
    });
    await page.goto(BASE + '/m/note/' + prefNoteId, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-reader .sheet h1.title', { timeout: 15000 });
    await page.waitForTimeout(450);
    const prefFont = await page.evaluate(() => {
      const el = document.querySelector('.m-reader .md');
      const cs = el ? getComputedStyle(el) : null;
      return { fs: cs?.fontSize || '', ff: cs?.fontFamily || '', lh: cs?.lineHeight || '' };
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-reader .sheet h1.title', { timeout: 15000 });
    await page.waitForTimeout(350);
    const prefFontReload = await page.evaluate(() => {
      const el = document.querySelector('.m-reader .md');
      return el ? getComputedStyle(el).fontSize : '';
    });
    check(
      '阅读偏好：MMe 选 大 / 宽松 / 衬线 立即写入 donote.reader.prefs 并在阅读页生效（正文 >19px、衬线字体），重开后保持',
      prefLs === JSON.stringify({ fontSize: 'l', lineHeight: 'loose', fontFamily: 'serif' }) &&
        parseFloat(prefFont.fs) > 19 &&
        /Georgia|Songti|serif/i.test(prefFont.ff) &&
        prefFontReload === prefFont.fs,
      `ls=${prefLs} font=${JSON.stringify(prefFont)} reload=${prefFontReload}`,
    );
    await page.goto(BASE + '/m/me', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-me .card', { timeout: 15000 });
    await page.waitForTimeout(500);
    await page.locator('.m-me .reader-reset').click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已恢复默认阅读设置'), undefined, { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(260);
    const resetPrefs = await page.evaluate(() => ({
      ls: localStorage.getItem('donote.reader.prefs') || '',
      segs: ['阅读字号', '阅读行距', '正文字体'].map((label) => document.querySelector(`.seg[aria-label="${label}"] button.on`)?.textContent?.trim() || ''),
    }));
    check(
      '阅读偏好「恢复默认」：一键回到 标准/标准/系统 并写回 donote.reader.prefs（不再残留大/宽松/衬线）',
      resetPrefs.ls === JSON.stringify({ fontSize: 'm', lineHeight: 'normal', fontFamily: 'sans' }) && resetPrefs.segs.join('|') === '标准|标准|系统',
      JSON.stringify(resetPrefs),
    );

    // (2) 搜索语法 tag: / in:
    await page.goto(BASE + '/m/search', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-search-page input', { timeout: 12000 });
    await page.waitForTimeout(500);
    const srchTitles = async () => (await page.locator('.m-search-page .m-note-row .m-row-title').allInnerTexts()).map((x) => x.trim());
    const srchWait = async (expected, timeout = 9000) => {
      const want = [...expected].sort().join('|');
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        const got = (await srchTitles()).sort().join('|');
        if (got === want) {
          await page.waitForTimeout(240);
          if ((await srchTitles()).sort().join('|') === want) return true;
        }
        await page.waitForTimeout(120);
      }
      return false;
    };
    await page.locator('.m-search-page input').fill('tag:火星');
    const tagOk = await srchWait(['随手记']);
    const tagPill = await page.locator('.m-scope-pill.is-tag').innerText().catch(() => '');
    await page.locator('.m-search-page input').fill('in:E2E父');
    const inE2E = await srchWait(['E2E父笔记', 'E2E子笔记']);
    await page.locator('.m-search-page input').fill('in:火星纪要');
    const inTitleOk = await srchWait(['火星纪要']);
    check(
      '搜索语法 tag: / in:：tag:火星 只命中随手记（范围药丸「标签：火星」）；in:E2E父 命中父笔记与其下子笔记；in:火星纪要 按标题命中',
      tagOk && tagPill === '标签：火星' && inE2E && inTitleOk,
      `tag=${tagOk}/${tagPill} inE2E=${inE2E} inTitle=${inTitleOk}`,
    );

    // (3) 图片灯箱（含懒加载）
    const imgNoteId = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      return all.find((n) => n.title === '图灯箱测试')?.id || '';
    });
    await page.goto(BASE + '/m/note/' + imgNoteId, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-reader .sheet h1.title', { timeout: 15000 });
    await page.waitForTimeout(550);
    const lbPrep = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll('.m-reader .md img')];
      return { n: imgs.length, lazy: imgs.every((i) => i.loading === 'lazy' && i.decoding === 'async') };
    });
    await page.locator('.m-reader .md img').first().click();
    await page.waitForSelector('.m-lightbox', { timeout: 5000 });
    await page.waitForTimeout(360);
    const lbOpen = await page.evaluate(() => ({
      count: document.querySelector('.m-lb-count')?.textContent?.trim() || '',
      zoom: document.querySelector('.m-lb-zoom')?.textContent?.trim() || '',
    }));
    // 触屏双击：两次轻点间隔 80ms（CDP touch → pointerdown/up×2，且浏览器还会补发原生 dblclick）只切一次
    const lbCdp = await ctx.newCDPSession(page);
    const lbStage = await page.locator('.m-lb-stage').boundingBox();
    const lbTap = async () => {
      const x = lbStage.x + lbStage.width / 2;
      const y = lbStage.y + lbStage.height / 2;
      await lbCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
      await lbCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    await lbTap();
    await page.waitForTimeout(80);
    await lbTap();
    await page.waitForTimeout(380);
    const lbTouch1 = await page.evaluate(() => ({
      zoomed: !!document.querySelector('.m-lb-stage.is-zoomed'),
      label: document.querySelector('.m-lb-zoom')?.textContent?.trim() || '',
    }));
    await lbTap();
    await page.waitForTimeout(80);
    await lbTap();
    await page.waitForTimeout(380);
    const lbTouch2 = await page.evaluate(() => ({
      zoomed: !!document.querySelector('.m-lb-stage.is-zoomed'),
      label: document.querySelector('.m-lb-zoom')?.textContent?.trim() || '',
    }));
    check(
      '灯箱触屏双击只切一次：双击 1×→2×（放大→还原），放大后再双击 2×→1×（还原→放大），不被原生 dblclick 抵消',
      lbTouch1.zoomed && lbTouch1.label === '还原' && !lbTouch2.zoomed && lbTouch2.label === '放大',
      JSON.stringify({ lbTouch1, lbTouch2 }),
    );
    await page.locator('.m-lb-zoom').click();
    await page.waitForTimeout(320);
    const lbZoomed = await page.evaluate(() => ({
      zoomed: !!document.querySelector('.m-lb-stage.is-zoomed'),
      label: document.querySelector('.m-lb-zoom')?.textContent?.trim() || '',
    }));
    await page.evaluate(() => window.__donoteBack());
    await page.waitForTimeout(380);
    const lbClosed = (await page.locator('.m-lightbox').count()) === 0 && /\/m\/note\//.test(new URL(page.url()).pathname);
    check(
      '图片灯箱：正文图片懒加载（lazy/async），点图打开灯箱（1 / 1），点「放大」切 2×（按钮变「还原」），返回键收起并留在阅读页',
      lbPrep.n === 1 && lbPrep.lazy && lbOpen.count === '1 / 1' && lbOpen.zoom === '放大' && lbZoomed.zoomed && lbZoomed.label === '还原' && lbClosed,
      JSON.stringify({ lbPrep, lbOpen, lbZoomed, lbClosed }),
    );

    // (4) 冲突：真冲突快照 → 列表徽标 → 提示条 → 对比抽屉 → 忽略
    await page.waitForTimeout(400);
    const conflictId = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      return all.find((n) => n.title === '冲突E2E')?.id || '';
    });
    const cNode = H.mock.NODES.get('冲突E2E.md');
    if (!cNode) throw new Error('mock 中找不到 冲突E2E.md');
    cNode.body = Buffer.from(cNode.body.toString('utf8').replace('本地行二', '对方行二E2E'), 'utf8');
    cNode.etag = 'mock-remote-e2e-conflict';
    cNode.mtime = Date.now() + 8000;
    const conflictSnaps = await page.evaluate(async (id) => {
      const { notesApi } = await import('/src/storage/notes.ts');
      await notesApi.update(id, { content: '共同行一\n我的行二E2E\n共同行三' });
      const t0 = Date.now();
      let list = [];
      while (Date.now() - t0 < 9000) {
        list = await notesApi.conflicts(id);
        if (list.length) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return list.length;
    }, conflictId);
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list .m-note-row', { timeout: 15000 });
    await page.waitForTimeout(700);
    const conflictBadge = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.m-list .m-note-row')].find((r) => (r.querySelector('.m-row-title')?.textContent || '').includes('冲突E2E'));
      return { badge: !!row?.querySelector('.m-row-conflict'), text: row?.querySelector('.m-row-conflict')?.textContent?.trim() || '' };
    });
    await page.locator('.m-list .m-note-row').filter({ hasText: '冲突E2E' }).first().click();
    await page.waitForSelector('.m-reader .sheet h1.title', { timeout: 10000 });
    await page.waitForSelector('.m-reader .m-conflict-bar', { timeout: 8000 });
    const barText = await page.locator('.m-reader .m-conflict-bar').innerText();
    await page.locator('.m-reader .m-conflict-view').click();
    await page.waitForSelector('.m-conflict-sheet', { timeout: 6000 });
    await page.waitForTimeout(450);
    const cmp = await page.evaluate(() => ({
      panes: document.querySelectorAll('.m-conflict-sheet .m-conflict-pane').length,
      actions: [...document.querySelectorAll('.m-conflict-actions button')].map((b) => b.textContent.trim()).join('|'),
      added: document.querySelectorAll('.m-conflict-pane.is-remote .m-c-line.is-added').length,
      removed: document.querySelectorAll('.m-conflict-pane.is-current .m-c-line.is-removed').length,
    }));
    await page.locator('.m-conflict-actions button').filter({ hasText: '忽略' }).click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已忽略'), undefined, { timeout: 8000 });
    await page.waitForTimeout(420);
    const conflictBarGone = (await page.locator('.m-reader .m-conflict-bar').count()) === 0;
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list .m-note-row', { timeout: 15000 });
    await page.waitForTimeout(650);
    const conflictBadgeGone = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.m-list .m-note-row')].find((r) => (r.querySelector('.m-row-title')?.textContent || '').includes('冲突E2E'));
      return !row?.querySelector('.m-row-conflict');
    });
    check(
      '冲突无感提示：真冲突生成快照，列表行显「另一版本」徽标；阅读页细提示条含「查看/忽略」，点查看开两栏对比（红绿 diff + 三动作）；忽略后提示条与徽标消失',
      conflictSnaps >= 1 &&
        conflictBadge.badge &&
        conflictBadge.text.includes('另一版本') &&
        barText.includes('发现另一端的修改') &&
        barText.includes('查看') &&
        cmp.panes === 2 &&
        cmp.actions === '忽略|保留我的|采用对方的' &&
        cmp.added >= 1 &&
        cmp.removed >= 1 &&
        conflictBarGone &&
        conflictBadgeGone,
      JSON.stringify({ conflictSnaps, conflictBadge, cmp, conflictBarGone, conflictBadgeGone }),
    );
    await page.waitForTimeout(1900);

    // (4b) 冲突采用对方且对方标题不同 → 改名换 id，路由要跟到新 id
    await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      await notesApi.create({ title: '改名冲突E2E', content: '共同行一\n本地行二\n共同行三' });
    });
    await waitNodes((n) => n.has('改名冲突E2E.md'), 6000);
    await page.waitForTimeout(350);
    const renameConflictId = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      return all.find((n) => n.title === '改名冲突E2E')?.id || '';
    });
    const renameNode = H.mock.NODES.get('改名冲突E2E.md');
    if (!renameNode) throw new Error('mock 中找不到 改名冲突E2E.md');
    const renameRaw = renameNode.body
      .toString('utf8')
      .replace(/^title:.*$/m, 'title: 改名冲突E2E新')
      .replace('本地行二', '对方改名行二');
    renameNode.body = Buffer.from(renameRaw, 'utf8');
    renameNode.etag = 'mock-remote-rename-e2e';
    renameNode.mtime = Date.now() + 8000;
    const renameSnaps = await page.evaluate(async (id) => {
      const { notesApi } = await import('/src/storage/notes.ts');
      await notesApi.update(id, { content: '共同行一\n我的行二\n共同行三' });
      const t0 = Date.now();
      let list = [];
      while (Date.now() - t0 < 9000) {
        list = await notesApi.conflicts(id);
        if (list.length) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return list.length;
    }, renameConflictId);
    await page.goto(BASE + '/m/note/' + renameConflictId, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-reader .sheet h1.title', { timeout: 15000 });
    await page.waitForSelector('.m-reader .m-conflict-bar', { timeout: 8000 });
    await page.locator('.m-reader .m-conflict-view').click();
    await page.waitForSelector('.m-conflict-sheet', { timeout: 6000 });
    await page.waitForTimeout(420);
    await page.locator('.m-conflict-actions button').filter({ hasText: '采用对方的' }).click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已采用另一端的版本'), undefined, { timeout: 10000 });
    await page.waitForTimeout(750);
    const renamed = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      const n = all.find((x) => x.title === '改名冲突E2E新');
      return {
        path: location.pathname,
        title: document.querySelector('.m-reader .sheet h1.title')?.textContent?.trim() || '',
        body: document.querySelector('.m-reader .md')?.textContent || '',
        bar: document.querySelectorAll('.m-reader .m-conflict-bar').length,
        newId: n?.id || '',
        oldStill: all.some((x) => x.title === '改名冲突E2E'),
      };
    });
    check(
      '冲突采用对方（对方标题不同→改名换 id）：用 resolveConflict 返回的新 id 替换路由，标题/正文为新版、提示条消失、旧文件不再存在',
      renameSnaps >= 1 &&
        !!renamed.newId &&
        renamed.newId !== renameConflictId &&
        renamed.path === '/m/note/' + renamed.newId &&
        renamed.title === '改名冲突E2E新' &&
        renamed.body.includes('对方改名行二') &&
        renamed.bar === 0 &&
        !renamed.oldStill,
      JSON.stringify({ renameConflictId, renamed }),
    );
    await page.waitForTimeout(1900);

    // (5) 再点当前 Tab：回到顶部 + 刷新
    await page.goto(BASE + '/m', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-list .m-note-row', { timeout: 15000 });
    await page.waitForTimeout(650);
    await page.evaluate(() => {
      const el = document.querySelector('.m-list .m-body');
      if (el) el.scrollTop = 420;
    });
    await page.waitForTimeout(320);
    const topBefore = await page.evaluate(() => document.querySelector('.m-list .m-body')?.scrollTop ?? 0);
    await page.locator('.m-tab').filter({ hasText: '笔记' }).click();
    await page.waitForFunction(() => document.querySelector('.toast-msg')?.textContent?.includes('已更新'), undefined, { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(700);
    const retop = await page.evaluate(() => ({
      top: document.querySelector('.m-list .m-body')?.scrollTop ?? -1,
      toast: document.querySelector('.toast-msg')?.textContent || '',
      path: location.pathname,
    }));
    check(
      '再点当前 Tab（笔记）：列表滚动容器回到顶部并刷新，toast「已更新」，仍停在 /m',
      topBefore > 300 && retop.top < 30 && retop.toast.includes('已更新') && retop.path === '/m',
      `before=${topBefore} after=${JSON.stringify(retop)}`,
    );
    await page.waitForTimeout(900);

    // 6h) 0.4.29 补充：保存前正文三路合并 + 自动合并后阅读页按内容刷新
    const mergeUnit = await page.evaluate(async () => {
      const { mergeNoteContent } = await import('/src/mobile/merge-content.ts');
      const ok = mergeNoteContent('甲段\n\n乙段\n\n丙段', '甲段本地\n\n乙段\n\n丙段', '甲段\n\n乙段\n\n丙段远端\n');
      const bad = mergeNoteContent('甲段\n\n乙段\n\n丙段', '甲段A\n\n乙段\n\n丙段', '甲段B\n\n乙段\n\n丙段');
      return { ok: ok.clean ? ok.text : null, bad: bad.clean };
    });
    check(
      '保存前正文三路合并（mergeNoteContent）：跨空行段落各自修改可静默合并（自动容忍尾随换行差异），同段不同改法判冲突',
      mergeUnit.ok === '甲段本地\n\n乙段\n\n丙段远端' && mergeUnit.bad === false,
      JSON.stringify(mergeUnit),
    );
    await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      await notesApi.create({ title: '自动合并E2E', content: '段落一\n\n段落二\n\n段落三' });
    });
    await waitNodes((n) => n.has('自动合并E2E.md'), 6000);
    await page.waitForTimeout(350);
    const mergeNoteId = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const all = (await notesApi.list({ limit: 100000 })).items;
      return all.find((n) => n.title === '自动合并E2E')?.id || '';
    });
    await page.goto(BASE + '/m/note/' + mergeNoteId, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.m-reader .sheet h1.title', { timeout: 15000 });
    await page.waitForTimeout(650);
    const mergeNode = H.mock.NODES.get('自动合并E2E.md');
    if (!mergeNode) throw new Error('mock 中找不到 自动合并E2E.md');
    mergeNode.body = Buffer.from(mergeNode.body.toString('utf8').replace('段落三', '段落三远端'), 'utf8');
    mergeNode.etag = 'mock-remote-merge-e2e';
    mergeNode.mtime = Date.now() + 8000;
    await page.evaluate(async (id) => {
      const { notesApi } = await import('/src/storage/notes.ts');
      await notesApi.update(id, { content: '段落一本地\n\n段落二\n\n段落三' });
    }, mergeNoteId);
    const mergeServerOk = await waitNodes((n) => {
      const raw = n.get('自动合并E2E.md')?.body?.toString('utf8') || '';
      return raw.includes('段落一本地') && raw.includes('段落三远端');
    }, 8000);
    const mergeShown = await page
      .waitForFunction(
        () => {
          const txt = document.querySelector('.m-reader .md')?.textContent || '';
          return txt.includes('段落一本地') && txt.includes('段落三远端');
        },
        undefined,
        { timeout: 8000 },
      )
      .then(() => true)
      .catch(() => false);
    const mergeConflicts = await page.evaluate(async (id) => {
      const { notesApi } = await import('/src/storage/notes.ts');
      return (await notesApi.conflicts(id)).length;
    }, mergeNoteId);
    check(
      '自动合并后阅读页自动刷新：本地改「段落一」+ 另一端改「段落三」→ 数据层静默合并（无快照），MNote 随 dataVersion 按内容刷新为合并版，不闪骨架',
      mergeServerOk && mergeShown && mergeConflicts === 0,
      `server=${mergeServerOk} shown=${mergeShown} conflicts=${mergeConflicts}`,
    );
    await page.waitForTimeout(2100);

    // 7) 弱网下操作无延迟（2s 延迟时 create/rename/delete 仍即时返回）
    H.mock.setDelay(1500);
    const timings = await page.evaluate(async () => {
      const { notesApi } = await import('/src/storage/notes.ts');
      const t0 = performance.now();
      const created = await notesApi.create({ title: '弱网新建', content: '慢网测试' });
      const t1 = performance.now();
      const renamed = await notesApi.update(created.note.id, { title: '弱网改名' });
      const t2 = performance.now();
      await notesApi.remove(renamed.note.id);
      const t3 = performance.now();
      return { create: Math.round(t1 - t0), rename: Math.round(t2 - t1), remove: Math.round(t3 - t2) };
    });
    H.mock.setDelay(0);
    check(
      '弱网（1.5s/请求）下新建 / 改名 / 删除仍在 150ms 内返回',
      timings.create < 150 && timings.rename < 150 && timings.remove < 150,
      JSON.stringify(timings),
    );
    await page.waitForTimeout(2500);

    console.log('errors:', errs.slice(0, 5));
  } finally {
    await browser.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(2); });
