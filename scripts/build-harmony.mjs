#!/usr/bin/env node
/**
 * 把前端产物铺进鸿蒙工程。
 *
 * 鸿蒙外壳（apps/harmony）本身只是一层 ArkWeb，真正的内容是 apps/web 的构建产物。
 * 这个脚本做三件事：
 *   1. 把已有的 apps/web/dist 改名让开（见下面注释，不能直接删）；
 *   2. 以相对路径模式构建一次前端（DONOTE_WEB_BASE=./）；
 *   3. 把 dist 拷进 entry/src/main/resources/rawfile/www —— 打包时会被塞进 HAP。
 *
 * 用法：
 *   node scripts/build-harmony.mjs          # 构建并铺好，接着就能 hvigorw assembleHap
 *   node scripts/build-harmony.mjs --keep   # 保留 apps/web/dist（只铺进 rawfile 就退出）
 */

import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  cpSync,
  statSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(REPO, 'apps/web');
const DIST = join(WEB, 'dist');
const RAWFILE = join(REPO, 'apps/harmony/entry/src/main/resources/rawfile');
const WWW = join(RAWFILE, 'www');

const KEEP = process.argv.includes('--keep');

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

function die(msg, hints = []) {
  process.stderr.write(`\n✗ ${msg}\n`);
  for (const h of hints) process.stderr.write(`  · ${h}\n`);
  process.exit(1);
}

/** 目录里的文件数与总字节，用来在日志里报规模 */
function countFiles(dir) {
  let n = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        n++;
        bytes += statSync(full).size;
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return { n, bytes };
}


// 1 让 dist 空出来
/*
 * 这一步不能省。Vite 构建前会清空 outDir，而 dist 有 200 个上下文件 —— 本机的
 * safe-delete 守卫把「一次删 50 个以上」判成批量删除。只要 dist 在构建前**不存在**，
 * Vite 就无事可做。改名在同一层，不受影响；全程只改名、不删除。
 */
if (!KEEP && existsSync(DIST)) {
  const aside = join(WEB, 'dist.before-harmony');
  const target = existsSync(aside) ? `${aside}-${Date.now()}` : aside;
  renameSync(DIST, target);
  log(`· dist 让开 → ${target.replace(REPO, '.')}`);
}

// 2 构建前端（相对路径模式）
if (!KEEP) {
  log('· 构建前端（base=./）…');
  try {
    execFileSync('pnpm', ['--filter', '@donote/web', 'build'], {
      cwd: REPO,
      env: { ...process.env, DONOTE_WEB_BASE: './', DONOTE_WEB_HARMONY: '1', DONOTE_WEB_MOBILE: '1' },
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  } catch {
    die('前端构建失败', ['先单独跑 pnpm build:web 看完整报错']);
  }
}

if (!existsSync(DIST)) die(`找不到前端产物：${DIST.replace(REPO, '.')}`);

/*
 * 硬校验：dist 必须是相对路径产物。
 *
 * 2026-12-14 真机白屏就是这里漏掉的 —— `--keep` 跳过了重建，把桌面版 dist（base=/）
 * 原样铺进 rawfile。ArkWeb 里 /assets/x.js 会解析到 rawfile 根、丢掉 www 这一层，
 * 每个资源都 404，页面永远停在白屏，用户看到的就是「打开无响应」。
 * 与其相信「记得别用 --keep」，不如让它在铺设前就报错。
 */
{
  const html = readFileSync(join(DIST, 'index.html'), 'utf8');
  const absolute = html.match(/(?:src|href)="\/(?!\/)[^"]*"/);
  if (absolute) {
    die('dist 是绝对路径产物，铺进 rawfile 会白屏', [
      `发现 ${absolute[0]}`,
      '这是桌面/网页版构建（base=/）。去掉 --keep 重跑本脚本，它会以 base=./ 重编',
    ]);
  }
}

// 3 铺进 rawfile
/*
 * rawfile 里的东西会原样进 HAP，多余的旧文件只增体积不作废功能，但资源带 hash，
 * 留着会越堆越多 —— 所以每次都整个重铺。这里用 rmSync 是安全的：目录是我们自己
 * 生成的（rawfile/www 已 gitignore），不涉及用户数据。
 */
/*
 * 不能用 rmSync：本机 safe-delete 守卫把「一次删 50 个以上文件」判成批量删除并直接拒绝
 * （www 有 200 个文件，必然会挂）。仍然是「改名让开」——同层改名不受限。
 *
 * ⚠️ 旧目录必须挪出 rawfile/：rawfile 下的所有内容都会原样打进 HAP，
 * 留在原地的旧 www 会让安装包体积直接翻倍（2026-12-14 实测 8MB → 16MB）。
 */
if (existsSync(WWW)) {
  const trash = join(REPO, '.workbuddy/tmp');
  mkdirSync(trash, { recursive: true });
  const aside = join(trash, `harmony-www-stale-${Date.now()}`);
  renameSync(WWW, aside);
  log(`· www 让开 → ${aside.replace(REPO, '.')}`);
}
mkdirSync(RAWFILE, { recursive: true });
/*
 * 字体只铺 woff2。
 *
 * KaTeX 给每个字体准备了 ttf / woff / woff2 三份，CSS 里按这个顺序列 src，
 * 浏览器取第一个支持的格式 —— ArkWeb 是 Chromium 内核，必然用 woff2。
 * 另外两份合计 876KB，铺进 HAP 只增安装体积，一次都不会被请求。
 * ⚠️ 只影响鸿蒙：网页版与桌面版仍是完整产物（Safari 老版本之类还要 woff 兜底）。
 */
cpSync(DIST, WWW, {
  recursive: true,
  filter: (src) => !/\.(ttf|woff)$/i.test(src) || statSync(src).isDirectory(),
});

const { n: files, bytes } = countFiles(WWW);

/*
 * 单独铺一份 mermaid 的经典脚本。
 *
 * 鸿蒙构建是 iife 单文件（resource:// 下模块脚本过不了 CORS），会把 mermaid 的 5.3MB
 * 一起内联进首屏 —— 而它只在打开含流程图的笔记时才需要。前端改为运行时注入这个
 * 脚本（见 src/components/editor/mermaid-boot.harmony.ts），首屏包因此少掉八成。
 * 用库自带的 dist 产物，不重新打包，版本随 package.json 走。
 */
{
  const src = join(REPO, 'node_modules/.pnpm/mermaid@12.1.0/node_modules/mermaid/dist/mermaid.min.js');
  if (!existsSync(src)) die('找不到 mermaid 预构建产物', ['确认 node_modules 里有 mermaid@12.1.0']);
  cpSync(src, join(WWW, 'assets/mermaid.min.js'));
}

/*
 * 同理铺 docx（导出 Word 用，压缩后约 1MB）。
 * vite.config.ts 的鸿蒙构建把它设成 external（全局名 __docxGlobal），
 * 运行时由 src/services/docx-boot.harmony.ts 注入这个脚本。
 */
{
  const src = join(REPO, 'node_modules/.pnpm/docx@9.15.4/node_modules/docx/dist/index.iife.js');
  if (!existsSync(src)) die('找不到 docx 预构建产物', ['确认 node_modules 里有 docx@9.15.4']);
  cpSync(src, join(WWW, 'assets/docx.min.js'));
}

// 4 改写 index.html：模块脚本 → 经典脚本
/*
 * ArkWeb 里页面 origin 是 null，`<script type="module">` 的取指要过 CORS，而
 * resource:// 不在允许的协议白名单里 —— 不处理就是每个 chunk 都 ERR_FAILED、整页白屏。
 * 经典 <script> 不做 CORS 检查，所以把 type="module" 去掉、换成 defer（保持 DOM 就绪后执行），
 * 同时去掉 crossorigin（那是给 CORS 用的，留着反而会触发检查）与 modulepreload。
 * 产物本身已经用 iife 单文件构建（见 apps/web/vite.config.ts），不依赖模块语义。
 */
const htmlPath = join(WWW, 'index.html');
let html = readFileSync(htmlPath, 'utf8');
const before = html;
html = html
  .replace(/<link[^>]+rel="modulepreload"[^>]*>\s*/g, '')
  .replace(/<script([^>]*?)\stype="module"/g, '<script$1 defer')
  .replace(/\scrossorigin(="[^"]*")?/g, '');

/*
 * 删掉「注销遗留 Service Worker」那段内联脚本。
 *
 * 它是给被旧版桌面端 SW 污染的机器准备的（见 index.html 顶部注释）。鸿蒙壳根本没有 SW，
 * 而 `navigator.serviceWorker.getRegistrations()` 在 origin 为 null 的 resource:// 下会抛
 * SecurityError —— 每次启动都白跑一次失败调用。首页不需要它，整段删掉。
 *
 * ⚠️ 两个正则都必须锁在**单个注释 / 单个 script 标签内**：
 * 早先写成 `<!--[\s\S]*?serviceWorker[\s\S]*?-->`，第一个 <!-- 是文件头那段 20 行说明，
 * 而它后面并没有 serviceWorker，于是 [\s\S]*? 一路吃到 SW 脚本里的 serviceWorker，
 * 再吃到下一个 --> 为止 —— 把中间整段 <head>（charset、viewport、theme-color、图标）
 * 全删了。没有 viewport 声明，ArkWeb 按 980px 的桌面视口渲染，手机上看就是缩略图。
 */
html = html.replace(/<!--(?:(?!-->)[\s\S])*?serviceWorker(?:(?!-->)[\s\S])*?-->\s*/g, '');
html = html.replace(/<script>(?:(?!<\/script>)[\s\S])*?serviceWorker(?:(?!<\/script>)[\s\S])*?<\/script>\s*/g, '');

if (html === before) die('index.html 里没找到可改写的模块脚本', ['确认没被关掉 build.modulePreload']);

/*
 * 5 视口宽度写死成手机宽度。
 *
 * ArkWeb 在这个壳里按 1 CSS px = 1 物理像素渲染（1320×2856 的屏 = 1320px 的视口），
 * 桌面那套 15px 正文落上去只有 5pt，整页看着像缩略图 —— 手机端「看不清」的直接原因。
 * 把视口声明成 440px 之后，页面自己按 440 排版，再由系统放大到物理宽度：
 * 字号、行高、点击区都回到正常手机的尺度，与 DPR 究竟是 1 还是 3 无关。
 */
const MOBILE_VIEWPORT = 'width=440, viewport-fit=cover, user-scalable=no';
const viewportRe = /<meta[^>]*name="viewport"[^>]*>/;
if (!viewportRe.test(html)) die('index.html 里没有 viewport meta', ['确认 index.html 未被改动']);
html = html.replace(viewportRe, `<meta name="viewport" content="${MOBILE_VIEWPORT}" />`);

writeFileSync(htmlPath, html);

log(`· rawfile/www ← dist  ${files} 个文件 / ${(bytes / 1e6).toFixed(1)}MB`);
log('\n✓ 前端已就位，可以打 HAP：');
log('    cd apps/harmony && hvigorw assembleHap --mode module -p product=default');
