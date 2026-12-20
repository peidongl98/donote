# DoNote 移动端交互与视觉方案（0.4.24 起）

适用范围：鸿蒙壳（ArkWeb）、安卓壳（Tauri）。桌面端不改。
目标：单手（左右手均可）完成全部高频操作；文件夹与笔记一眼可辨、嵌套层级随时可见；每篇与每批笔记都能直接分享或导出；视觉有层次与物理动效，同时守住帧率。

## 1. 设计语言（视觉基线 v2）

- 页面底色 `--m-bg`（浅色为微冷灰白，深色跟随现有暗色变量）；内容用分组卡片：组内行铺 `--m-card`，组间 12px 间距，卡片左右 16px、圆角 18px。列表行不再用通栏分隔线，组内分隔线缩进到与文字左缘对齐。
- 强调色只用于可点主操作、选中态与 FAB；危险操作统一红色。
- 文件夹用 40×40 圆角色块 + 内联 SVG 文件夹图标，8 组低饱和色按文件夹路径哈希稳定分配；笔记无图标底。全部移除 emoji（含现有 `📁`）。
- 字体：页面大标题 30/700；行标题 17/600；摘要 15/1.45，两行截断；元信息 13，数字用 `tabular-nums`。顶栏次级标题 17/600。
- 图标：新增 `MIcon.vue`（name、size、stroke=1.8，圆角端点/连接），覆盖 folder、note、plus、chevron、search、more、share、edit、delete、check、close、download、copy、trash、restore。风格与现底部 Tab 图标一致。
- 阴影只给 FAB（accent 柔光）与底部抽屉；列表不用阴影。
- 不新增 UI 依赖，全部 CSS + 内联 SVG。

## 2. 导航与单手操作

热区约定：顶栏只保留「返回 + 标题 + 至多一个次级动作」；创建、选择、分享、批量、删除全部落在屏幕下 1/3 与下沿 44px 内。

- 底部 Tab 保留四项（笔记 / 文件夹 / 搜索 / 我的）；选中态加胶囊指示与图标弹动。
- 新建 FAB：按压回弹，点按后图标旋转 45°，在其上方依次浮现「新建笔记」「新建文件夹」两个胶囊按钮（stagger 40ms），取代当前跳一层底部抽屉。在文件夹上下文里，主项是「在此新建笔记」。
- 多选底部操作条：改为图标 + 文字四等分（移动 / 分享 / 删除 / 更多），高 56px + safe-area；勾选圆点 22px。
- 阅读页底部固定操作条：分享（主按钮）、编辑、更多；正文底部留白 72px。顶栏只留返回与标题。
- 惯用手（我的 → 偏好 → 惯用手：右手默认 / 左手）：
  - 右手：FAB 在右下，行左滑露出右侧操作。
  - 左手：FAB 在左下，行右滑露出左侧操作（`MSwipeRow` 镜像方向），返回手势优先左缘。
  - 设置持久化在 `donote.mobile.handedness`，切换即时生效；底部按钮顺序不镜像，避免位置记忆错乱。
- 触觉：统一 `haptic(ms)` 封装，选择 6ms、长按/划到底 8ms、提交删除 10ms；不支持则静默跳过。

## 3. 文件夹与笔记：层级与区分

移动端仍不做可横向溢出的树，采用「逐层进入 + 三层可见性」：

1. 路径条 `MPathBar.vue`：进入文件夹后在顶栏下方固定一条横向 chip 路径（全部 / 父层 / 当前），当前层加深，祖先层可点一步跳转；路径超过一屏自动滚到当前层；进入时从上方 8px 淡入。根目录不显示。
2. 文件夹行重做（`MFolderRow.vue`）：色块图标 + 名称 + 副信息「x 篇 · y 个子文件夹」；有子文件夹时再加一行前 3 个子文件夹名（`期末 · 教案 · +2`），让嵌套深度直接可见；右侧 chevron；行高 64，触控区 ≥48。
3. 分区：进入文件夹后分为「子文件夹 N」「笔记 N」两组（`MSectionHeader.vue`），空组隐藏；根目录只显示文件夹组。

区分规则：文件夹行必有色块图标、计数、chevron；笔记行无图标底，只有标题、两行摘要、日期；多选时统一左侧勾选。

切换动效：进入子文件夹内容淡入上移 8px（180ms），路径条同步替换；返回反向。不引入整页推入转场（浏览器/ArkWeb 兼容与性能考虑），支持 View Transitions API 时再渐进启用。进入时 `notesApi.list` 与文件夹列表并行请求，不再串行。

空态：线性文件夹图标 +「这里还没有内容」+ 主按钮「新建笔记」（文件夹内）或「新建文件夹」（根）。

## 4. 导出与分享

统一服务 `services/share-note.ts`：

- `shareText(title, text)`：`navigator.share({ title, text })`，不支持则写剪贴板并提示；
- `shareNoteFile(note, format)`：md / html / docx 交给已有 `deliverFile`（鸿蒙原生分享、Android Web Share、浏览器下载三级路径）；
- `copyNote(note)`：复制 Markdown 原文；
- Markdown 导出直接取 `note.content`，新增但无外部依赖。

入口：

- 阅读页底部「分享」打开分享面板 `MSharePanel.vue`（由 `MSheet` 升级：顶部标题与内容预览 + 带图标的动作列表 + 取消）。动作：分享文本、复制全文、导出 Markdown、导出网页（.html）、导出 Word（.docx）。生成中在面板内显示进度，完成提示「已交给系统分享 / 已复制 / 已保存」。
- 长按菜单与编辑页「更多」里的「导出为文件」统一改为「分享与导出」，打开同一面板。
- 批量多选底部「分享」：多篇走现有 ZIP（HTML / Word），只选一篇时直接进单篇分享面板。
- 分享与导出不改变数据，不需要乐观更新；失败显示具体原因。

## 5. 动效与性能

令牌：`--m-dur-1: 140ms`、`--m-dur-2: 220ms`、`--m-dur-3: 320ms`；`--m-ease-out: cubic-bezier(0.22,1,0.36,1)`、`--m-ease-spring: cubic-bezier(0.34,1.32,0.64,1)`、`--m-ease-in: cubic-bezier(0.4,0,1,1)`。

动效清单：行按压 `scale(.985)` + 底色变化（120ms）；长按触发 420ms；左滑跟手、松手弹簧吸附 180ms、划到底后行折叠 220ms；底部抽屉上滑 280ms、遮罩淡入 180ms、支持下拉关闭（跟手下拉超过 64px 或达到速度阈值）；FAB 展开 stagger 40ms、图标旋转 45°；Tab 图标弹动与胶囊指示；勾选 140ms；分享面板项 stagger 20ms；编辑页保存状态文字淡入。

性能硬约束：动画只改 `transform` / `opacity`；不改 width、height、top、box-shadow；不做大面积 `backdrop-filter`（顶栏/底栏用半透明纯色 + 细边）；滚动与指针监听 passive，滚动驱动只用 rAF 写 CSS 变量；不引入动画库；`will-change` 仅动画期间存在。`prefers-reduced-motion` 下全部动效降为 0ms 或仅透明度。

性能验收：Playwright 移动视口下长按、滑动、打开面板交互响应 <100ms；删除乐观更新现有指标保持；页面无布局跳动。

## 6. 实施分项与验收

阶段 A（P0）视觉与层级

- A1 `MIcon.vue`、mobile.css 令牌、分组卡片、暗色适配、emoji 移除。
- A2 `MPathBar.vue`、`MFolderRow.vue` 重做、`MSectionHeader.vue`、子文件夹预览、空态、并行加载。
- A3 `MNoteRow.vue` 与列表卡片排版、按压反馈。
- 验收：文件夹与笔记视觉明确区分；任意层级一步可达；进入/返回路径与内容同步；移动视口实测通过。

阶段 B（P0）单手与分享

- B1 惯用手设置、`.m-lefty` 镜像 FAB 与滑动方向、持久化。
- B2 阅读页底部操作条。
- B3 分享面板与 `share-note.ts`，打通长按菜单、更多、编辑页、批量单篇入口。
- B4 多选底部图标操作条与 ZIP 分享。
- 验收：右手、左手两态下均只用拇指完成新建、打开、分享、删除；四种分享方式产出有效文件。

阶段 C（P1）动效与收尾

- C1 抽屉下拉关闭、FAB 展开、Tab 指示、按压回弹、勾选动效、触觉封装。
- C2 分享面板 stagger、文件夹进入过渡、保存状态提示。
- C3 补移动端 Playwright 套件覆盖新交互；typecheck 与桌面回归全绿；三端 0.4.24 构建与真机装机。

## 7. 涉及文件

新增：`mobile/MIcon.vue`、`MPathBar.vue`、`MSectionHeader.vue`、`MSharePanel.vue`、`services/share-note.ts`、`mobile/haptic.ts`。
改动：`mobile.css`、`MobileShell.vue`、`MList.vue`、`MFolders.vue`、`MFolderRow.vue`、`MNoteRow.vue`、`MSwipeRow.vue`、`MNote.vue`、`MNoteActions.vue`、`MSheet.vue`、`MEdit.vue`、`MMe.vue`、`MTrash.vue`、`MSearch.vue`。
桌面端与数据层不动。

## 8. 实施状态（0.4.24）

- 阶段 A / B / C 已全部实施：`MIcon` / `MPathBar` / `MSectionHeader` / `MSharePanel` / `share-note.ts` 已建；分组卡片与 v2 令牌、文件夹色块与子文件夹预览、路径条、阅读页底部操作条、多选图标条与 ZIP 分享、抽屉下拉关闭、FAB 展开、Tab 胶囊与图标弹动、分享面板 stagger 均已接入。
- 附带改动（超出原「桌面端与数据层不动」）：缓存层改为**本地先改 + 出站队列（outbox）后台补发**，写正文 / 重命名 / 移动 / 删除 / 新建目录不再等云端；用户操作入队即唤醒同步，排在后台预拉取与校验之前。`mobile-e2e.cjs` 套件落在 `scripts/regression/mobile-e2e.cjs`（需先起 5174 端口的移动端构建）。
- 0.4.24 追加（用户验收意见落地）：
  - **边缘侧滑返回**：MobileShell 跟手侧滑（右手左缘向右、左手右缘向左镜像），阅读 / 编辑 / 回收站 / 嵌套文件夹逐级退回，走 `back.ts` 的 `runBack`，与系统返回键、顶栏返回箭头同源；弹层/抽屉打开时先关弹层；编辑页先落盘再退。
  - **路径条重做**：`MPathBar` 改为胶囊轨道 + chevron 分隔 + 当前层高亮，自动滚到当前层。
  - **文件夹与桌面同口径**：有 `index.md` 的目录是页面（笔记）——文件夹页以页面行展示、点击打开该笔记，右侧下钻看子页面/子文件夹/子笔记；桌面 FoldersView / FolderDetailView 同步统一。FAB 与长按菜单新增「新建子页面」。
  - **`[[` 补全弹层**（桌面 + 移动端）：按光标上下空间自动翻转、限高 320px、可滚动看全候选、键盘选项自动滚入可见。
  - **离线完善**：图片等附件离线可插入（IndexedDB 缓存字节 + outbox `put` 补传、`readBytes` 本地优先、改名/移动/回收站同步搬缓存）；未缓存笔记离线打开显示占位并可重试；本地目录模式删除不再报「移动失败」。
