# cases-preview.md

本文从 `workbench/markdown/CLAUDE.md` 拆出，范围是**线②预览渲染**的增强复盘：vimium 式 link hints 键盘导航、本地图片渲染的 markdown 侧接线（`universe-app` scheme 机制本身在 `docs/development/app-protocol.md`）、LaTeX 数学公式、内联代码符号跳转。改 `MarkdownView.tsx` / `linkHints/useMarkdownLinkHints.ts` / `resourceUri.ts` / `MathNode.tsx` / `useMarkdownSymbolLink.ts` 前通读。

## link hints（`f` 键跟随链接）

`f` 在可视 `a[href]` 上叠 home-row 短标签（`asdfghjkl`），输标签即跟随；`shift+f` 在侧边打开（等同 ctrl/cmd+click），`alt+f` 在新辅助窗口打开（等同 alt+click）。三者共用同一条合成 click，只改修饰键。

- **标签算法**（`workbench/markdown/linkHints/markdownLinkHints.ts`）：vimium 式 BFS 变长前缀码——`offset` 指针让「已展开的前缀」与队列尾部脱钩，从而保证前缀无关；结果按「先反转字符串再 sort、再反转回」打散，让短标签均匀分布。**坑**：循环条件必须带 `|| hints.length === 1`（`markdownLinkHints.ts:31`）强制首次展开，否则 `count === 1` 时单个链接拿到空 label、提示不可见。
- **交互 hook**（`workbench/markdown/linkHints/useMarkdownLinkHints.ts`）：扫描可视链接 → 分配标签 → **window capture 阶段**接管键盘（`window.addEventListener('keydown', onKeyDown, true)`，先于 document capture 的全局分发器；逐字符过滤 / Backspace / Esc / 非字母键取消）→ 激活时向 `<a>` 派发**合成 click**，复用预览既有 onClick 的全部路由（零重复）。滚动/wheel/resize/blur/内容变化（`contentSignature`）即 dismiss——陈旧坐标比没有提示更糟（展开的 Mermaid 视图靠 transform 缩放、不触发 scroll，必须听 wheel）；IME 组合输入直接忽略。
- **自己的 renderer dialog 例外**：hint 的 keydown 监听遇到 `[data-renderer-dialog]` 内事件时默认 `hide()`（弹窗接管键盘）；但若最近的 dialog **包含 hook 的 root**，说明是该阅读面自己的模态（展开的 Mermaid 视图在 panel 内再挂一个 hint hook），必须继续处理。判定函数 `isInsideForeignRendererDialog(target, root)`；全局 `useGlobalKeybindingHandler` 的 dialog 守卫不受影响。
- **两条独立路径**：开启 hints 走 keybinding service（`f` / `shift+f` / `alt+f` → Action2），hints 自身的过滤/激活/取消走 hook 的 capture 监听器。别指望用一条路径统一。
- **Action2 门控**：`actions/markdownActions.ts` 的 `LINK_HINTS_WHEN` = `markdownLinkHintsAvailable && !markdownPreviewFindVisible && !markdownPreviewLinkHintsVisible && !acpChatFindVisible`。`markdownLinkHintsAvailable` 由每个 Markdown 阅读容器在 focusin/focusout 时维护。
- **焦点对账（已修勿回退）**：controller effect 挂 `focusin` 监听后必须**主动对账一次** `el.contains(el.ownerDocument.activeElement)`（`useMarkdownReaderNav.ts` / `linkHints/useMarkdownLinkHintsHost.ts`）——自动聚焦的 `focusin` 早于监听器挂载、会被漏掉，症状是「预览打开后直接按 f 无效」。
- **装配**：`useMarkdownReaderNav` 统一装配预览、内置文档中心、触发器运行报告、发行说明与扩展详情 README（`MarkdownPreviewEditor.tsx` / `DocEditor.tsx` / `triggers/TriggerReportEditor.tsx` / `ReleaseNotesEditor.tsx` / `apps/editor/src/renderer/workbench/extensions/ExtensionEditor.tsx` 各一行），controller 仍挂 `IMarkdownPreviewController`（`services/editor/MarkdownPreviewRegistry.ts`，keyed by registryUri）。**旧记述「MarkdownPreviewEditor 经 ref 转发」已不成立**。扩展键盘导航（`j/k/gg/G/h/l` 滚动、`H/L` 前进后退、find、help）复用同一 controller + contextKey + Action2 对称结构。
  - **聊天仍走通用 host；扩展 README 已迁到 reader**：`useMarkdownLinkHintsHost` 负责 focus 注册 + `markdownLinkHintsAvailable` / `markdownPreviewLinkHintsVisible` 两个 context key，宿主只渲染 `LinkHintsOverlay`。聊天时间线是 `list` surface，会吞可打印键，所以必须用 `useVimSurfaceKeymap` 的 per-surface 键位把 `f` / `F` 映射到 `list.showLinkHints`。扩展详情 README 改用 `useMarkdownReaderNav` 后**必须删除旧 host**：同一 `universe:/extension/<id>` 上两个 controller 会让 `Ctrl+F` / `?` 命中 no-op 的 host controller，并争抢 link-hints 的 window capture。
  - **发行说明的宿主结构**：一个 `.root` 承载所有版本 section，只注册一个 reader controller；版本索引 `.index` 是嵌套滚动区，不单独注册 surface。每个 section 的 `data-line` 从 0 重开，`NG/Ngg` 只命中第一个匹配块，版本跳转用索引 chip。标题栏 Find/Help 通过 `activeEditorType == 'releaseNotes'` 显示。
  - **扩展详情 README 的启停**：切到 Contributions 时 `ReadmeContent` 卸载，hook cleanup 注销 controller / surface；切回 README 重新挂载并恢复聚焦，不增加 `enabled` 常驻参数。标题栏 Find/Help 不加——`activeEditorType` 无法区分 README 与 Contributions 页签。
  - **报告的宿主结构不同**：reader root 是正文滚动容器 `.body`（header 在它外面），所以阅读键只在正文或其子元素聚焦时生效；报告自己的动作键 `o/r/R`（打开会话 / 刷新 / 重新运行）挂在外层 `.root` 的独立 keydown 上，并复用 `trigger.report.*` 文案追加到帮助浮层。不要把报告加进 `MARKDOWN_READER_MENU_WHEN`——`activePreviewController` 的 `previewControllerFor` 不认识 `TriggerReportEditorInput`，标题栏按钮会 no-op。
- **依赖（别批）**：裸 `f` 能触发的前提是 `editorTextFocus` 不残留 true，见 `editor-text-focus-stuck-swallows-keys`。
- **e2e（锚点已变更）**：spec 现为 `extensions/markdown/e2e/specs/markdownPreview.spec.ts`（`apps/editor/e2e/specs/` 下已无此 spec）。用真实键盘而非 runCommand：helper `showLinkHints` 先 `bringToFront`、仅在未生效时重按 `f`；标签 DOM 带 `data-testid="md-link-hint"` + `data-link-label`。doc center 共用同一套 hints。

## 本地图片（markdown 侧接线）

- **解析层放行边界**：旧 `markdownRenderer.isSafeHref` 只放行 http(s)/file/data:image，**相对路径根本进不了 AST**；现由 `isImageSrc` 放行本地路径（相对/绝对/file://），仍拒 `javascript:` / `vbscript:` / 非图片 `data:`。**Windows 盘符 `C:\a.png` 不算 scheme**——scheme 检测要单独排除 `/^[a-z]:[\\/]/i` 形状，别只写 `^[a-z][a-z0-9.+-]*:`。锚：`services/acp/markdownRenderer.ts:802/824`。
- **两处 allowRoots**：`MarkdownView` 顶层 effect 经 `IResourceAccessService.allowRoots` 声明 `[文档目录, workspaceRoot]`（`MarkdownView.tsx:128-139`）——两者都要给，漏一个则相对/绝对路径被 403 拒。
- **单点 URI 转换**：`workbench/markdown/resourceUri.ts` 的 `asPreviewResourceUri(src, baseUri, workspaceRoot)` 在 `MarkdownView.InlineImage` 一处转换（`MarkdownView.tsx:509`）；不认识的 src 返回 `undefined` 即不渲染。`defaultRenderImage` 与 ACP 的 `ChatImage` 共用这一层——**改这里两个消费方同时受影响**（跨批：`services/acp/cases-prompt-images.md`）。

## LaTeX 数学公式（KaTeX）

语法对齐 VSCode `markdown-math`：`$…$`、`$$…$$`、```` ```math ````；**不支持** `\(...\)` / `\[...\]`。渲染链路：自研 parser 出 AST → `MathNode` 调懒加载的 KaTeX → `dangerouslySetInnerHTML`。所有 `MarkdownView` 消费方（预览、ACP 聊天、文档中心、发行说明）默认开启；只有文件预览受 `markdown.math.enabled` 控制。

- **AST / 解析**（`services/acp/markdownRenderer.ts`）：新增 `math_block`（块级）与 `math_inline`（行内，`display` 区分 `$$`）。`ParseMarkdownOptions.math` 省略 = 开启，显式 `false` 关闭；`toChildOptions` 必须传播 `false`，否则列表/引用递归会把关闭的数学重新打开。`inlineToText` 用原始 TeX，标题 slug / 大纲文本保持稳定。
- **块级边界**：行首 0–3 空格 + `$$` 才开块；`$$$`/`$$$$`（长 dollar 串）与一行内出现 ≥2 个 `$$` 对不按块处理，避免流式半截文本吞掉后文。剩余部分含 1 个 `$$` 且其后只有空白 → 单行块；否则向下找闭符（行尾 `$$` 优先，闭符后同行文本丢弃），未闭合到 EOF（流式容错）。块内不做任何 Markdown 解析，围栏/空行都是 TeX。
- **列表项特例**：`- $$`（多行开符）要把首行剩余内容移入 item 的 child block（`mathAsChild`），否则 `$$` 会被当行内文本；`- $$x$$`（单行）仍走行内 display。`childStart = itemLine` 保证嵌套块行号仍是绝对行号。
- **行内边界**：开符前一字符不能是 `$`/`\`，且须为开头、空白或非 ASCII 单词字符（CJK 可紧邻）；闭符后一字符不能是 ASCII 单词字符。只认**第一个**未转义 `$`，它不合法就整段按字面处理（对齐 markdown-it-katex，避免 `$a$b$c$` 拉到最后）。`$` 加入转义集（`\$` 永远可转义）。`$` 在 code span 之前处理，反引号内仍是代码；公式内部不再解析 Markdown。
- **流式增量**（`services/acp/markdownIncremental.ts`）：`lastSafeSplit` 改用 `mathBlockMask(lines, mathEnabled)` 的 `insideMath | insideFence`，数学态**优先**于围栏态（块内 ``` 是 TeX，围栏内 `$$` 是代码）。mask 与 parser 共用 `matchMathBlockStart` / `matchMathBlockClose`；`parseMarkdownStreaming` 的第四个参数必须与 parse options 的 `math` 一致，否则 `math:false` 时 `$$` 会被误当成公式、围栏内的空行被当成安全切点。**坑（列表作用域）**：`- $$` 与缩进 opener 的数学属于列表 item，遇到 dedent / 不跟缩进内容的空行时 item 与公式同时结束，而该 dedent 行可能另起公式。mask 不复制 parser 的列表递归：`- $$` 的开符列（`markerWidth`）可精确判定，dedent 后从该行重新分类（但 EOF 处的尾随空行仍算公式内，因为后续 chunk 可能继续 item）；缩进 opener 无法区分根级与列表子块，遇到 dedent 后**全部标为 inside**（放弃后续切分，绝不渲染错）。`MarkdownView.useMarkdownNodes` 的 cache 以 `frontmatter/math/schemes` 为 option key，key 变化重建 `MarkdownStreamCache`，避免 sealed 前缀与 tail 用不同解析选项。
- **KaTeX 安全边界（红线）**：`mathRenderer.ts` 固定 `trust:false`（`\href`/`\url`/`\includegraphics`/`\html*` 退化为错误文本）、`throwOnError:false`、`strict:'ignore'`、`output:'htmlAndMathml'`、`maxExpand:1000`、`maxSize:100`。**不用 DOMPurify**：KaTeX 已转义文本，DOMPurify 反而会剥掉 MathML。注意：原始 TeX 字符串（如 `javascript:`）可能出现在转义后的 `<annotation>` 文本里，属安全文本；断言注入面要看是否生成了 `href=`/`<img`/`<script>`，而不是字符串子串。`macros` 每次渲染复制一份，`\def`/`\gdef`/`\newcommand` 不跨公式泄漏（也不要设置 `globalGroup`）；跨公式复用走 `markdown.math.macros`。
- **加载与字体**：KaTeX JS 与 `katex/dist/katex.min.css` 都挂在 `mathRenderer.ts` 这个动态 import 的 chunk 上，首屏不背 ~280KB JS / ~24KB CSS 与 39 个 `@font-face`；Vite 在动态 chunk 解析时注入 CSS，字体 woff2 由 Vite 打包到 `out/renderer/assets`。CSP 已允许 `style-src 'unsafe-inline'` 与 `font-src 'self' data:`，`resourceProtocol` 已支持 woff/woff2/ttf。渲染结果未知（加载中/关闭/失败）时显示等宽原始 TeX，不阻塞页面；chunk 加载失败会重置 loader promise，下次挂载可重试。
- **组件**：`MathInlineNode` 永远是 `<span>`（即使 `$$` display 模式）——`<div>` 不能出现在 `<p>` 里；`MathBlockNode` 是 `<div data-testid="md-math-block" data-line>`，承接预览滚动同步。`MathOptionsContext` 由 `MarkdownView` 提供 `{ enabled, macros }`；`markdown.math.macros` 经 `mathOptions.ts` 的 `sanitizeMathMacros` 清洗（丢非字符串值/空 key）。
- **配置**：`contributions/MarkdownConfigurationContribution.ts` 注册 `markdown.math.enabled`（boolean，默认 true）与 `markdown.math.macros`（object，additionalProperties string）。`markdown.math.enabled` 只由 `MarkdownPreviewEditor` 用**精确 key** 的 `affectsConfiguration` 订阅（平台配置服务不做前缀匹配）并作为 `math` prop 传入；`markdown.math.macros` 由 `MarkdownView` 自己订阅配置，因此预览、ACP 聊天、文档中心、发行说明拿到同一套宏，`mathMacros` prop 仅作测试/嵌入方覆盖。
- **测试**：`markdownRenderer.math.test.ts`（块级/行内/边界/mask，含 `- $$` 后 dedent `$$`、缩进 opener 作用域、`math:false` 掩码与 `$$a$$$ b$$` 首个候选失败）、`markdownIncremental.math.test.ts`（逐字符前缀等价 + 不封存公式内空行 + 列表作用域回归 + `math:false` 掩码参数）、`mathRenderer.test.ts`（trust:false 注入面、宏不泄漏、错误不抛异常、sanitize）、`MarkdownView.math.test.tsx`（span/div 形态、`math={false}`、宏透传、配置宏热更新、懒加载、流式行号、选项切换重建 cache）；e2e `apps/editor/e2e/specs/preview/markdownMath.spec.ts` 验证三种语法、货币文本、KaTeX FontFace 真实 loaded 和 `markdown.math.enabled` 热切换。

## 点击链接找不到文件时的兜底解析

`useMarkdownFileLink` 在精确候选（绝对 / 文档目录 / 工作区根）全部 miss 后的顺序是：**最近打开文件**（`IRecentFilesService`，与 Ctrl+P 的 Recently Opened 同源；`relativePath` + `isLinkSuffixMatch` + `exists` 校验）→ **实时后缀枚举**（`IFileSearchService.search({ matchAll: true, glob: '**/<pattern>', timeoutMs: 10s })`，开启焦点模式时带 `scanPaths`）。唯一命中打开、多命中转 Go to File、`limitHit` 或焦点范围受限 → “无法确认”，否则“不存在”。

- **为什么不回到 scored 搜索**：scored 依赖磁盘全量清单；巨型工作区的清单几百 MB 且会陈旧，链接点击在 5s 内等不到重建，会把已存在的文件报成“不存在”（c9ca84ec 修的正是这个，但旧方案仍留了 scored 兜底）。实时枚举不读清单。
- **性能基线（664 万文件的工作区）**：全工作区 `rg --files` 75s，`Source/Client` 65s；焦点目录 429ms、全部焦点目录 1.6s。所以焦点模式的 `scanPaths` 是这条链路可用的前提。无焦点模式的巨型工作区会诚实超时 → “无法确认”，不要改回依赖清单。
- **路径后缀过滤必须精确**：`isLinkSuffixMatch` 只认 `rel === pattern` 或以 `/pattern` 结尾；scored 的子序列匹配曾让 `package-lock.json` 命中 `package.json` 的查询，导致多命中弹 Go to File。

## 内联代码符号跳转（跨语言工作区符号）

反引号里是标识符形态（`Foo`、`Foo.bar`、`Foo::bar`、`foo()`）时，预览和 ACP 聊天把它渲染成 `a[href]` 并交给工作区符号解析；源码编辑器里的 Monaco definition provider 共用同一份核心。核心在 `services/languageFeatures/symbolReference.ts`，渲染接线是 `MarkdownView.tsx` 的 `InlineCode` + `SymbolLinkContext` + `useMarkdownSymbolLink.ts`，源码侧是 `contributions/MarkdownInlineCodeSymbolContribution.ts`。

- **识别**（`symbolReference.ts`）：先去尾部 `()`，要求整体匹配 Unicode 标识符形态（`\p{ID_Start}`/`\p{ID_Continue}`，中文符号名也可用，`__init__` 不会被当成强调剥壳），并先用 `looksLikeFilePath` 排除裸文件名（`package.json`、`foo.ts`）。预览分支里整段文件路径（含裸文件名）会先被 `matchFullFilePath` 拦到文件链接；只认单行、大小写敏感的精确匹配。
- **查询**：`getWorkspaceSymbolProviders()` 全量并行；单 provider 5s 超时、异常降级为空、遵守父 token。查询串只用限定名最后一段（`Foo.bar` 查 `bar`），拿到结果后 `matchSymbolEntries` 再校验 exact name 与 container 后缀（Markdown 标题符号带 `# ` 前缀，比较前剥掉）。去重键 `uri|line|col|containerName|name`——只按位置去重会把不同容器下的同名符号误删。10s 缓存只存非空结果 + in-flight 去重：Monaco 的 Ctrl+hover 会反复调用 definition provider，空结果可能只是扩展还没激活，不能钉死。缓存 key 用完整限定名，否则 `Foo.bar` / `Baz.bar` 会互相污染。
- **预览**：唯一命中 → `openSymbolLocation`（复用已打开 tab，侧组/辅助窗口手势齐全）；多个 → `quickAccess.show('#<name>')` 预填“转到工作区中的符号”；零命中 → `markdown.symbolNotFound` 警告。`insideLink` / `linkHandler`（宿主自己管链接，如 Release Notes）/ 非标识符形态保持普通 `<code>`。`symbolLinks` 是 opt-in prop，由 `MarkdownPreviewEditor`、`DocEditor` 与 ACP 聊天的 `MessageContent` 打开；Release Notes 等静态消费方仍保持普通 `<code>`。链接提示零改动：`a[href]` 自动进入 `f` 扫描。
- **源码编辑器**：`AfterRestore` + Monaco ready 后注册 markdown definition provider。`findInlineCodeSpanAt` 做 fence 感知的同行反引号定位（run 等长配对，位置必须落在内容内，不含定界符）；多结果交给 Monaco 原生 peek，零结果交给 Monaco 原生提示。Monaco 与 platform 的 `CancellationToken` 结构不兼容，provider 内用 `CancellationTokenSource` 桥接。
- **打开逻辑抽取**（`services/editor/openSymbolLocation.ts`）：从 `WorkspaceSymbolQuickAccessProvider.openSymbol` 搬出，picker 与预览共用，`#` 选择器的复用 tab / 锁定组 / 侧组 / 新窗口行为只维护一份。
- **已知限制**：围栏代码块、跨行内联代码（源码侧；预览经 parser 已成单行文本不受影响）、已有链接文字里的反引号不激活。provider 懒注册——语言扩展未激活/项目未加载时查不到，与 `Ctrl+T` 一致。
- **测试**：`services/languageFeatures/__tests__/symbolReference.test.ts` / `markdownInlineCodeSpan.test.ts`、`workbench/markdown/__tests__/MarkdownView.symbolLinks.test.tsx` / `useMarkdownSymbolLink.test.tsx`；e2e `apps/editor/e2e/specs/preview/markdownSymbolNavigation.spec.ts`（真实 tsserver，覆盖预览点击、Ctrl+点击、`f` 提示、源码 F12）。

## Mermaid 图内的引用链接

`mermaidLinks.ts` 在 SVG 提交后做一次 DOM 后处理：从源码反引号提取符号候选（Mermaid 把整段反引号当 markdown string 定界符，渲染后反引号消失），再把整段标签文本与候选匹配、包成符号 anchor；文件路径走共享 `findFilePaths` 分段替换，并开启 `allowBareFileLocation` / `allowBareFileName`：带位置后缀的裸文件名（`Foo.ts:12`、`Foo.ts:12-34`）在任意位置可识别，无位置时仅识别“整个文本节点就是文件名”（`package.json`）。正文 / 代码块 / 终端现在也开启 `allowBareFileLocation`（无位置裸名仍不识别）；反引号整段裸文件名由 `matchFullFilePath` 的 `allowBareFileName` 处理。HTML label 用 `document.createElement('a')`，SVG 用 `createElementNS(SVG_NS, 'a'/'tspan')`；anchor 带 `href="#"` + `data-*`，现有 `f` 链接提示自动收集。点击 / 修饰键 Enter 由 content 容器事件委托解析：文件走 `useMarkdownFileLink`，符号走共享 `useMarkdownSymbolLink`（与内联反引号符号共用 `symbolReference.ts`、`openSymbolLocation.ts` 与唯一 / 多命中 / 未找到交互）。

- **SVG 不能继续用 `dangerouslySetInnerHTML`**：React 每次渲染都会因 `{ __html }` 对象身份变化重写 innerHTML，清掉手工插入的 anchor。必须由 `useMermaidSvgContent` 在 layout effect 里先提交 SVG，`useMermaidDocLinks` 的 effect 再 linkify——hook 声明顺序即执行顺序。
- **样式复用普通链接**：`.mermaidRef { composes: mdLink; }` 让引用颜色 / 默认无下划线 / hover 下划线完全走 `.mdLink`；anchor 的 inline style 只留 `cursor:pointer`。SVG `<text>/<tspan>` 用 `fill` 上色，而 Mermaid 主题 `<style>` 内嵌在 SVG 内、晚于 head 样式表，`.label text` / `.labelText > tspan` 与我们的选择器同特异性，所以必须 `fill: var(--vscode-badge-progressBackground) !important`；不要用 `currentColor`（Mermaid 会给 text/tspan 设 `color`）。
- **展开窗口的 `f` / `Shift+F` / `Alt+F`**：overlay 是 portal + `data-renderer-dialog` 模态，焦点离开预览根后全局 `f` Action2 被 dialog 守卫跳过，必须在 `MermaidOverlay` 本地挂 `useMarkdownLinkHints(stageRef)` 并自行处理三键（与全局语义一致：裸 `f` = default、`Shift+F` = side、`Alt+F` = newWindow，其余修饰组合忽略）。`LinkHintsOverlay` 必须渲染在 panel 内：提示层 z-index 200，panel z-index 201 且自建 stacking context，放在 panel 外会被面板背景盖住。root 用 stage，工具栏不会进入提示目标；激活仍走 `useMermaidDocLinks` 的合成 click，`onActivated(target)` 按落点决定是否关窗——`default` 会替换当前预览、`side` 的结果会被全屏遮住，二者关闭；`newWindow` 是旁路打开，保留全屏与平移/缩放。提示态 `Esc` 只取消提示、不关窗口。
- **符号能力随 `symbolLinks` 走 `SymbolLinkContext`**（预览 / 文档中心 / ACP 聊天开启，Release Notes 保持纯文本）；文件路径仍按 `FileLinkContext` 在各面可用。
- **只识别整段标签的反引号符号**，且候选与 DOM 文本用同一套归一化（`parseSymbolReference`）；`**Foo**` 这类真实强调会剥壳匹配，`__init__` 保持原样。
- **测试**：`__tests__/mermaidLabels.test.ts`（提取）、`mermaidLinks.dom.test.tsx`（HTML/SVG 包装与安全区）、`useMermaidDocLinks.test.tsx`（点击 / 修饰键 / 重渲染保活）、`MermaidBlock.test.tsx`（动作接线 + 展开窗口 `f`）；`linkHints/__tests__/useMarkdownLinkHints.test.tsx`（自己的 dialog 内仍处理提示键、外来 dialog 让行）；e2e `specs/preview/mermaidRefLinks.spec.ts`（路径 + 内联 `f` / `Shift+F` + 计算样式对齐 + 展开窗口 `f`）、`markdownPreviewLinkNewWindow.spec.ts`（展开窗口 `Alt+F` 保留全屏 + 辅助窗口）与 `mermaidSymbolLinks.spec.ts`（真实 tsserver + 展开浮层）。
