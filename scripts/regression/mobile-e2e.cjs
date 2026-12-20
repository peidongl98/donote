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
    check('文件夹内容按「子文件夹 / 笔记」分组', heads.includes('子文件夹'), heads.join('|'));
    await page.screenshot({ path: SHOTS + '/05-folder-open.png' });
    await page.locator('.m-folder-row').filter({ hasText: '期中' }).first().click();
    await page.waitForTimeout(700);
    const chips2 = await page.locator('.m-pathbar .m-path-chip').allInnerTexts();
    check('嵌套路径条显示三层（全部 / 课程 / 期中）', chips2.join('/') === '全部/课程/期中', chips2.join('/'));
    const hasNoteSection = (await page.locator('.m-section-head .label').allInnerTexts()).includes('笔记');
    check('进入深层文件夹分「子文件夹 / 笔记」两组', hasNoteSection);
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
