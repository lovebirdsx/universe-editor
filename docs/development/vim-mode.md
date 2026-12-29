# 全局 Vim 模式

> 用户可见键位与配置见 [用户文档 · 全局 Vim 模式](../user/zh-CN/reference/editor-shortcuts.md#全局-vim-模式可选默认关闭)。本文面向改动分发器、编辑器 Vim 内核、新增 surface / 键位，或排查「按键被谁拿走」的开发者。

## 定位

Vim 模式是**工作台级**能力，不在 Monaco 内注册原生命令，也不依赖扩展。所有第一方界面以「surface」接入同一套状态与分发：

- `vim.enabled` 是总开关；`vim.surfaces.*`（`lists` / `menus` / `overlays` / `tabs` / `activityBar` / `terminalNormalMode` / `editor` / `fallback`）按界面组关闭。`lists` 同时管 `list`、`reader`（Markdown 预览、文档中心、Trigger 报告、发行说明、扩展详情 README、AI 聊天）与筛选型 Quick Pick（`quickPick`，无单独开关）。
- 工作台 surface（列表 / 菜单 / 标签栏 / 终端…）的 Normal 键映射为**命令 id**，经 `ICommandService.executeCommand` 执行，因此命令面板、用户键位与扩展看到的是同一套命令。
- **编辑器文本是例外**：裸键由编辑器 Vim 内核（reducer + controller）直接处理，不进键位表；只有 leader 与已开始的序列走工作台序列引擎。
- 唯一入口是 `packages/workbench-ui/src/keybinding/ctrlNavigationRegistry.ts` 的 window-capture 监听；各 surface 只注册声明，不自行安装监听。

## 分层与文件

### workbench-ui（`packages/workbench-ui/src/keybinding/`）

| 文件 | 职责 |
| --- | --- |
| `vim/vimTypes.ts` | surface kind（含 `reader` / `quickPick`）/ mode、`IVimKeymapEntry`（含 `scope: 'surface'`）、`IVimSurfaceRegistration`（含自带 `keymap`）、`IVimSurfaceActions`、`vimKeyToken()`、`describeInvalidVimToken()`（`vim.keymap` 的 token 校验） |
| `vim/vimSequence.ts` | 纯序列引擎：计数、多段前缀、`Esc` 取消、歧义前缀延迟执行；无计时器 |
| `vim/vimSurfaceRegistry.ts` | surface 注册表、`useVimSurface` / `registerVimSurface` / `getActiveVimSurface`、每 surface 一个序列引擎；`useVimSurfaceKeymap` / `registerVimSurfaceKeymap`（按 surface id 挂 sidecar 键位） |
| `vim/vimSurfaceId.ts` | `useVimSurfaceKey`（稳定 / 自动 surfaceKey）、`vimSurfaceKeyFor(kind, id)` |
| `vim/navigationLayers.ts` | Ctrl 别名与 Vim 共用的「谁拥有这一击」仲裁（激活判断、嵌套优先、后挂载优先） |
| `vim/vimDefaultKeymap.ts` | **通用导航**键位表：只含 `list.*` / `surface.*` 命令（列表、菜单、浮层、reader、标签栏、ActivityBar、视图容器标题）。应用命令不在这里 |
| `vimIndexActions.ts` | `createIndexListVimActions`（纵向列表 / 树 / 浮层）、`createStripVimActions`（横向标签条）、`resolveVimGotoIndex`：统一 `first/last/move/page/scrollViewport` 与 count 语义，各适配器不再各写一份 |
| `ctrlNavigationRegistry.ts` | 每 Document 唯一 window-capture 监听；先仲裁菜单 / 浮层 / 对话框 / 配置栏的 `Ctrl+J/K/H/L` 别名，再调用 Vim provider |

### 应用侧（`apps/editor/src/renderer/`）

| 文件 | 职责 |
| --- | --- |
| `services/vim/vimAppKeymap.ts` | **应用键位表**：全局导航（`Ctrl+O/I` → `goBack/goForward`，`surfaces` 含 `editor` 在内的全部 Normal surface，菜单 / 浮层除外；编辑器位置与 view 焦点共享一条跳转栈，见[焦点位置与导航历史](#焦点位置与导航历史)）、leader 链（含 `<leader>?` 速查表、`<leader>w` 的 `h/j/k/l` 走 `workbench.action.navigate*`：先组间、到边缘再跨 part、再按屏幕方位进入该方向的辅助窗口（回主窗口时按 Part 方位落到最近的侧栏/视图）、`H/J/K/L` 标签迁移、`s/v` 拆分、`c` 关闭组）、编辑器 leader 别名（`surfaces: ['editor']`）、终端 Normal、Chat 时间线（`when: acpChatFocused`）、对比编辑器 `]c`/`[c`、编辑器 / 列表的 `Alt+J`/`Alt+K` 单和弦。键位的命令 id 一律写这里或 workbench-ui 通用表 |
| `services/vim/vimCoreKeymap.ts` | 编辑器内核 bracket 命令目录：`]d` `[d` `]c` `[c` 的 id / keys / command 单一真相。`workbench/editor/vim/vimKeymap.ts` 据此生成前缀表，`vimModeService` 据此注册可被 `vim.keymap` 覆盖的 id |
| `services/vim/vimSurfaceKeymaps.ts` | 只有某个视图自己认的键（设置页 / 快捷键编辑器 / Git 与 Perforce 图谱的 `/`），配合 `useVimSurfaceKeymap`；`quickPickVimKeymap`（Quick Pick browse：`j/k/gg/G/Ctrl+d/Ctrl+u/Enter/i/a///q/Esc`）随 `quickPick` surface 自带；同时是 `vim.keymap` 校验用的「已知内置 id」目录 |
| `services/vim/vimKeymapMerge.ts` | 纯函数：`parseUserKeymap`（解析 + 校验 `vim.keymap`，新增条目与内置同键时给出改用 `id` 覆盖的告警）、`mergeVimKeymap`（通用表 + 应用表 + surface 自带 + 用户覆盖 / 追加 / 解绑 → 某 kind 的有效键位）、`resolveUserEditorEntries`（解析面向编辑器内核的用户条目：仅 `surfaces` 含 `editor` 的普通键序列，按 id 覆盖继承字段、解绑，过滤 leader / 修饰键开头的条目） |
| `services/vim/vimKeymapRuntime.ts` | 工作台 dispatcher 与编辑器 controller 共用的运行时语义：`matchesWhen` / `entriesWithActiveWhen`（`when` 表达式动态求值，异常视为不生效并只告警一次）、`mergeCommandArgs`（`args` 与键入计数合并：`count` = operatorCount × count，真有数字才带 `hasCount: true`） |
| `services/vim/vimModeService.ts` | 配置读取、per-surface 模式记忆、编辑器 Visual 子模式、context key（`vim*`）、状态栏条目（模式文字 + pending / Unsupported 反馈；`quickPick` 的 insert/normal 显示 `FILTER` / `BROWSE`）、有效 keymap 缓存、保留集、which-key 状态；`baseEntriesFor('quickPick')` 返回空表（键位隔离，只见 surface 自带 + 用户条目）；`getUserKeymapIssues()` 合并解析问题与各编辑器 controller 上报的内核编译问题（`setEditorKeymapIssues` / `clearEditorKeymapIssues`，按 owner 去重） |
| `services/vim/vimKeyFormat.ts` | token → 显示文字（`space`→`<Space>`、`ctrl+d`→`<C-d>`），供状态栏 / which-key / 速查表 |
| `services/vim/vimCheatSheet.ts` / `vimCommandTitle.ts` | 速查表的分组与行格式化（纯函数）；命令 id → 展示标题 |
| `workbench/vim/vimDispatcher.ts` | 纯决策类：这一击是否归 Vim、归哪个 surface、执行哪条命令；计时器、which-key 调度（工作台引擎与编辑器内核共用同一浮层、延迟与归属） |
| `workbench/vim/useVimDispatcher.ts` | 把 dispatcher 装成 provider，按 Document 隔离并维护 focus 事件 |
| `workbench/vim/useWorkbenchVimFallback.ts` | 兜底注册工厂 + 在 `#root` 注册 `fallback` surface（leader-only、不计数、动态让行给 webview 与原生控件）；展开的 Mermaid 全屏复用同一工厂注册在自身 panel |
| `workbench/vim/vimWhichKeyItems.ts` / `VimWhichKey.tsx` | which-key 的候选计算（纯函数）与浮层（`Workbench.tsx` 挂载，pointer-events none，不抢键） |
| `workbench/vim/vimImeCoordinator.ts` | 非编辑器 / 非终端 surface 的输入法自动切换（Normal→英文，离开归还）；`quickPick` 一律返回 native（不接管、并释放自己先前的持有）；跟踪所有工作台窗口的焦点（窗口失焦释放、回焦重新声明，多窗口）；由 `VimModeContribution` 创建 |
| `workbench/vim/webviewFocus.ts` | `isWebviewFocus` / `isWebviewElement`：dispatcher 与 `webviewFocus` context key 共用的 webview 判定 |
| `workbench/vim/vimDebugFormat.ts` | Keyboard Shortcuts Troubleshooting 的 Vim trace 格式 |
| `actions/vimActions.ts` | `workbench.action.toggleVimMode`（归「Vim」分类）、`workbench.action.vim.showActiveKeymap`、`workbench.action.vim.showKeymapCheatSheet`（无默认快捷键，`<leader>?` 走 Vim 键位表） |
| `actions/vimSurfaceActions.ts` | `list.*` / `surface.*` 通用命令，转发到活跃 surface 的 `actions`；`first/last` 把 `hasCount` 折成 `count`（无计数传 0） |
| `actions/focusSurfaceActions.ts` | 聚焦侧栏 / 底栏 / 辅助侧栏 / ActivityBar / 标签栏 / 容器标题 |
| `actions/terminalNormalActions.ts` | 终端 Normal 的进入 / 退出 / 整页 / 选择 / 复制命令（命令面板与显式入口；裸键由终端内核处理） |
| `workbench/panel/terminal/terminalNormalMode.ts` | 终端 Normal 控制器（复用编辑器 Vim 内核）+ `createTerminalSurfaceActions` |
| `workbench/panel/terminal/terminalTextModel.ts` / `terminalVimOverlay.ts` | xterm buffer → `VimTextModel` 投影（含宽字符 cell 映射）/ 光标与 Visual 的 marker + decoration 渲染 |
| `workbench/panel/terminal/TerminalSearchWidget.tsx` | 终端 `/` `?` 搜索框（`@xterm/addon-search`，IME 组合守卫） |
| `services/terminal/terminalNormalModeRegistry.ts` | 终端 controller 注册表（按焦点 / surfaceKey 查找，供命令与 e2e 探针） |
| `workbench/editor/useMarkdownKeyboardNav.ts` | Markdown 预览 / 文档中心 / 发行说明 / 扩展详情 README 注册 `reader` surface，`createReaderVimActions` 复用 `markdownNavKeys` 的命令 |

### 编辑器 Vim 内核（`workbench/editor/vim/`）

按「纯逻辑 / 绑定 Monaco」分层。**纯逻辑文件不 import Monaco 实例**，只依赖 `vimTypes.ts` 里的 `VimEditor` 结构接口，可在 node 下用 `fakeVimEditor` 单测。

| 文件 | 职责 |
| --- | --- |
| `vimTypes.ts` | `VimState` / `VimCommand`（判别联合）/ `VimMotion` / `VimOperator` / `VimTextObjectId` / `VimPending` / `VimVisualAction`、`VimEditor` 结构接口；文件头列出所有扩展点 |
| `vimKeymap.ts` | reducer `reduceVimKey`：Normal / Visual / Insert 一击一状态。表驱动：`PREFIX_TABLES` / `PREFIX_STARTERS`（`g z [ ]` 第二键）、`SIMPLE_COMMANDS`（单键命令）、`CTRL_COMMANDS`（`Ctrl+R`；工作台级的 `Ctrl+O/I` 在应用键位表里）；motion / operator / 文本对象 / Visual 键各查自己的注册表。`formatPendingKeys` 给状态栏 |
| `vimMotions.ts` | **`VIM_MOTIONS`**：每个 motion 一条 `{ id, keys, kind, resolve, resolveForOperator?, needsChar? }`；含 `f/F/t/T/;/,`、`%`、`N%`、`cw`=`ce` 特例 |
| `vimWordMotions.ts` | 词类（keyword / 标点 / 空白 / CJK 成词）与 `w/b/e` 的行走 |
| `vimOperators.ts` | **`VIM_OPERATORS`**：`d y c > < g~ gu gU`（`prefix: 'g'` 的经 `g` 前缀表到达）；范围推导（linewise / inclusive / exclusive、o_v 规则、EOF 删行）；`VimOperatorHost` 只描述效果，不碰 Monaco |
| `vimTextObjects.ts` | **`VIM_TEXT_OBJECTS`**：`w W " ' \` ( [ { < p t`（含 `b` / `B` / 闭括号别名），`i` / `a` 两种；`findVimSurroundPair` 只取两个定界符位置（不吞空白），供 `cs` / `ds` |
| `vimSurround.ts` | `ys` / `cs` / `ds` / Visual `S` 的定界符表：键（含 `b` / `B` / 闭括号 / 引号）→ 规范化 delimiter + 开闭串；`VISUAL_SURROUND_KEYS` 只放没有其它 Visual 绑定的 `(` `)` `'` `` ` `` |
| `vimVisual.ts` | `VISUAL_ACTION_KEYS` / `VISUAL_G_ACTION_KEYS`（Visual 下的 `d y c > < ~ u U J r p P…`）、anchor/cursor → Monaco 选区、块选区的逐行范围、`visualExtent`（供 `.` 重放） |
| `vimSelections.ts` | 多选区纯函数：`readSelections` / `selectionCaret` / `multiCursorKind`（`none` / `carets` / `selections`）、`dedupePositions`、`normalizeCharRanges`（合并真正重叠的 charwise 范围，相邻保持独立） |
| `vimRegisters.ts` | 窗口级寄存器：`""`、`"0`、编号删除寄存器 `"1`–`"9`、小删除寄存器 `"-`、`"a`–`"z`（大写追加）、`"_`；`"+` / `"*` 只在此识别名字，读写在 controller |
| `vimSession.ts` | 跨编辑器的 `.` 重复（最近一次可重复改动）与 `;` `,` 的最近一次 find；`isRepeatableChange` / `withCount` |
| `vimEdits.ts` | 缓冲区改动：operator 的 host 实现、`x/s/r/~/p/J`、Visual 动作、surround（`ys` / `cs` / `ds`：charwise 内联包裹、linewise 定界符各占一行并用 buffer 的 EOL、`cs` / `ds` 只替换两个定界符字符）、`enterInsert` / `exitInsert`（**Insert 退出：关闭 undo 组并把光标左移一格**）、undo 分组（每个 Normal 命令自带 undo stop；`cw`/`s`/`o` 的删除/换行之后，Monaco 的 typing operation 会为输入再压一个 stop，所以 `u` 先撤销输入、再撤销删除） |
| `vimViewport.ts` | 折叠 / 屏幕行 motion、`zt/zz/zb`、`H/M/L`、`[z/]z`、`Ctrl+E/Y`（粘性滚动高度修正见下） |
| `vimSearch.ts` / `vimSearchController.ts` / `vimSearchWidget.ts` / `vimSearch.css` | 字面量搜索纯逻辑（smartcase、`\c`/`\C`、wrapscan）/ `/ ? n N * #` 与 hlsearch 生命周期 / 搜索框 widget（IME 组合守卫） |
| `flash/flashTypes.ts` | flash 会话形状（`FlashMode` / `FlashStage` / `FlashTarget` / `FlashConfig`）；不碰 DOM，目标收集只读 `FlashEditorSource` |
| `flash/flashTargets.ts` | 纯目标收集：只扫 `getVisibleRanges()`，按 search / find 生成 span，`t/T` 落点、方向过滤、`maxTargets` 截断、稳定排序，再用 `@universe-editor/workbench-ui` 的 `generateHintLabels` 分配无前缀标签 |
| `flash/flashLabelState.ts` | 已输入标签前缀的收窄与完整匹配 |
| `flash/flashOverlay.ts` / `vimFlash.css` | 每编辑器一个绝对定位标签层（不参与文本排版）+ 命中处 decoration；标签用 `getScrolledVisiblePosition` 的 `top/left/height` 覆盖在匹配字符上（`t/T` 用匹配列 `column`），`dispose` 同步清除 decoration |
| `flash/flashPrompt.ts` | pattern 输入浮层（Monaco overlay widget + 真实 `<input>`，IME 组合守卫）；文本焦点离开 Monaco，控制器自然放行输入 |
| `flash/flashHost.ts` | 多编辑器 overlay 生命周期、可见性过滤（同 document / `isConnected` / 有尺寸）、滚动与 layout 防抖重排、pick 时聚焦目标编辑器 |
| `flash/flashSession.ts` | 会话状态机：pattern / label 两阶段，label 阶段冻结目标；jump / remote / search 由 prompt 或搜索框驱动，find / word 直接捕获标签键；`start()` 在总开关或对应模式开关关闭时返回 false，find / word 另在目标少于 2 个时返回 false，让调用方回退原行为。find 会话在 `vim.flash.find.jumpToFirst` 下置 `autoJumped`：光标已由 controller 移到第一处，未输入标签时非标签前缀键 `cancelForKeyboard()` 后返回 false，交给 reducer 执行；落地后 `dropLandedTarget()` 移除该处目标并按剩余数量重新生成标签 |
| `services/quickInput/quickPickVimService.ts` | 筛选型 Quick Pick 的 Vim 双态控制器：按纳入 / 排除条件（含 `itemNavigation` 例外）维护 `quickPick:${sessionId}` surface（`kind: 'quickPick'`，`insert`=FILTER、`normal`=BROWSE，`defaultMode` 由 `vim.quickPick.startMode` 决定，`coordinatorManagesInputMethod: false`），`_lastMode` 记住上次会话最后的模式供 `last` 使用，把模式投影到面板 navigation handle，执行 `quickPickVimKeymap` 的 `list.*` / 关闭命令，会话结束 `forgetSurface` 并恢复上一个 active surface；订阅 `vim.enabled` / `vim.surfaces.lists` 变化重算 |
| `workbench/quickinput/QuickInput.tsx` | Quick Input portal：挂载 `QuickInputPanel` 时把 navigation handle（按 `sessionId` 绑定）交给 `IQuickPickVimService.attachPanel`；仅在纳入双态时传入导航外观（FILTER/BROWSE 标签与提示文案），是否真的可浏览由控制器决定 |
| `services/inputMethod/vimInputMethod.ts` | **应用级**输入法归属（owner 模型）：`requestInputMethod(owner, service, desired)` 只在状态迁移时发 IPC 并串行化；`releaseInputMethod(owner, service)` 仅当前持有英文的 owner 才生效；`suspendInputMethod(owner, service, { preserveUserChoice })` 挂起英文（策略随挂起会话保存，恢复时由主进程判定）；`borrowInputMethod` / `returnInputMethod` 供筛选型 Quick Pick 借用英文并在关闭时归还（并原样保留被接管会话的 `preserveUserChoice`）；`acquireEnglishOverride` / `releaseEnglishOverride` 在基础状态之上叠加可快照恢复的临时英文覆盖（Quick Pick browse），不改写借用会话。编辑器 controller / 终端 Normal / `VimImeCoordinator` / Quick Input contribution 共用 |
| `vimKeyUtils.ts` | `isFunctionKeyName` / `accumulateCount` / `consumeEvent` / `toVimKeyInput`（含 AltGr / Option 产生的字符）/ `scrollViewportPayload` / `pageScrollPayload`，编辑器与 Output 共用 |
| `vimKeyHelp.ts` | 速查表里的编辑器键位说明——**从上面的注册表派生**（motion / operator / 文本对象 / 前缀表 / 简单命令 / Visual 键），加键位自动出现在速查表；`EXTRA_ROWS` 只放 reducer 内联处理的键（`.` `v` `"x` `r`…）。描述用英文，`vim.keyHelp.<slug>` 本地化；`describeVimKeyHelp()` 同时供 which-key 使用 |
| `vimUserKeymap.ts` | 内核用户映射的上下文模型与匹配：`VimCoreUserMapping`（含 mode / prefix / lastKey / `contextKey`）、`vimCoreContextPath(state)` 由 reducer 状态推导待定选择上下文（`g`/`z`/`[`/`]`、操作符待定及其子前缀、`i`/`a` 文本对象、`ys` target/object；字符参数态与 Insert 返回 null）、`vimCoreContextKey(mode, path)`、`findVimCoreUserMapping` |
| `vimUserKeymapCompile.ts` | 把 `resolveUserEditorEntries` 的条目编译成内核映射并校验：只接受单字符可打印键（排除数字 / 修饰 / `<leader>`），要求路径等于「现有前缀 + 一个终止键」；用内置 reducer 探测结构键（结果仍 pending / 计 count / 寄存器 / 字符参数 / 进入 Insert 则判定为结构键并拒绝，按 mode 分别判定）；允许覆盖完整内置命令；产出 `issues`（编译问题）；`filterVimCoreUserMappings` 按 `when` 过滤 |
| `vimPendingHints.ts` | 纯函数 `computeVimPendingHint(state, tables?, userMappings?)`：从同一批注册表派生编辑器内核前缀的 which-key 候选（`g` / `z` / `[` / `]`、操作符等待、`i`/`a` 文本对象、Visual `g`），静态表按类别 memo；用户映射按当前上下文叠加（不改缓存数组：同显示键替换标题、新键追加、首个重复映射胜出）；等待字符参数（`f` / `r` / `"`）与纯计数返回 undefined |
| `vimEditorController.ts` | 把 reducer 的输出绑到 Monaco：`COMMAND_HANDLERS`（`Record` 覆盖每个 `VimCommand['type']`，缺一个编译器就报）、Visual 状态（anchor + cursor）、`.` 重放、Insert 会话记录（`3ifoo<Esc>`）、块状光标、`"+`/`"*`/`vim.useSystemClipboard`；`m` 只算出锚点（Normal 光标 / Visual 左上角）并调宿主注入的 `showContextMenu`，不自己弹菜单。用户内核映射：按 `vim.keymap` 数组引用 + `vim.leader` 快照惰性重编译（按键 / 取提示前检查，`when` 动态过滤），`user-command` 经 `executeCommand` 执行一次（参数与计数合并，Visual 执行后回 Normal，失败报 `Unsupported` 且不回退内置），编译问题上报给 `VimModeService` |
| `attachVim.ts` | 一次调用接好 controller + surface 注册；`FileEditor` / `DiffEditor` / `SwarmDiffEditor` / session 输入框共用。可选 `defaultMode`（默认 `normal`）与 `idleEscapeCommand`（默认聚焦编辑器标签栏）：session 输入框的 `defaultMode` 取自 `vim.prompt.defaultMode`，`idleEscapeCommand` 传 `workbench.action.agent.focusTimeline`。`showContextMenu` 由宿主注入（FileEditor 弹 MenuRegistry 菜单，Diff 与 Shift+F10 共用正文菜单，prompt 不传 → `Unsupported`）。通用 `DiffEditor` 与 `SwarmDiffEditor` 都在 modified 侧挂 Vim；可编辑 working-tree diff 与只读快照 diff（提交变更、时间线已提交修订、Perforce shelved/提交、Explorer 对比）走同一条接入，只读快照靠 `isReadOnly` 拒绝写命令 |
| `vimSurfaceKeys.ts` | `editorVimSurfaceKey(groupId, inputId)` |
| `workbench/panel/output/outputVimKeymap.ts` | Output 只读编辑器：**复用 `reduceVimKey`** 再 `project()` 成可执行子集（`j/k`、`gj/gk`、`Ctrl+E/Y/D/U/F/B`、`gg/G`、`m`），其余吞掉；要多支持一个 motion 就在 `project` 加 `case`，不要另写键表 |
| `workbench/panel/output/outputVimController.ts` | 把投影后的命令绑到 Output 的 Monaco 实例；`m` 优先调用宿主注入的 `showContextMenu`（打开工作台菜单），未注入或返回 `false` 时回退 `editor.trigger('vim', 'editor.action.showContextMenu', null)` 弹原生菜单；只跟踪 text focus 与 blur 重置 |

## 唯一入口与分发顺序

`ctrlNavigationRegistry` 在 `window` 的 **capture** 阶段收键。顺序固定：

1. `event.defaultPrevented`、IME 组合（`isComposing || keyCode === 229`）、`keybindingChordPending(doc)` 为真 → 直接放行。
2. `ctrlNavigationDirection(event)` 命中 `Ctrl+J/K/H/L` → 按 `menu > dialog > overlay > list` 选出唯一一层并消费；**不再进入 Vim**。只有菜单 / 浮层 / 对话框 / 配置栏 / 编辑器补全浮层注册这些层，纯列表 / 树不注册（它们用裸键或方向键）。
3. 否则调用 `setVimKeyHandlerProvider` 注入的 provider（由 `useVimDispatcher` 安装）。provider 返回 `true` 时，注册表执行 `preventDefault + stopPropagation + stopImmediatePropagation`。

`VimDispatcher.dispatch` 的判断顺序（与 `vimDispatcher.ts` 一致；改代码时不要随意换序）：

1. dispatcher 已 dispose / `defaultPrevented` / IME → 放行。
2. `vim.enabled` 关闭 → 放行。
3. Webview（`isWebviewFocus`：`activeElement` 是 `IFRAME`，或在 `[data-vim-surface="webview"]` 内）→ 放行。
4. 上报 Caps Lock 状态；单独的修饰键（`Shift/Control/Alt/Meta/CapsLock`）→ 放行，且**不打断**待定序列。
5. `getActiveVimSurface(doc)` 解析当前 surface；无 surface → 放行。
6. `quickInputVisible` 为真且 `surface.kind !== 'quickPick'` → 放行。放在解析 surface 之后，避免 Quick Input 遮挡时把底层 surface 误激活；只有 picker 自己的 `quickPick` surface 能继续分发。
7. `isSurfaceEnabled(kind)` 为假 → 放行（`quickPick` 随 `vim.surfaces.lists`）。
8. `isVimTextInputFocused()`（flash pattern 框 / 编辑器 Vim 搜索框）→ 放行，输入框按普通文本打字。
9. 编辑器 surface 且 `acpPromptPopupVisible` 为真 → 放行（session 输入框的 slash / mention / context / history 浮层由全局 suggestion 命令接管 `Up` / `Down` / `Tab` / `Enter` / `Esc`；放在 Insert 与内核之前，Normal 也不会吞掉这些键）。限定 editor kind——浮层只属于 prompt 输入框。
10. 读取该 surface 的模式并上报 `IVimModeService.activateSurface`（写 context key、状态栏）。
11. 终端且模式不是 `terminal-normal` → 仅 `Esc` / `Ctrl+[` 可能生效（foreign renderer dialog 存在则放行，否则 `enterNormalOnEscape`）；其余放行（终端默认 Insert，按键属于 shell；**必须在 editable guard 之前**，xterm 的 textarea 是 editable）。
12. Insert：只认 `Esc` 与 `Ctrl+[`（编辑器上也一样，内核离开 Insert，不会落到 Monaco 的「减少缩进」）。存在不属于当前 surface 的 `[data-renderer-dialog]` 时放行（设置对话框的 `Esc` 归对话框；dialog 自己注册的 surface 例外）；编辑器交给内核 `handleStroke`，其它 surface（目前即 `quickPick`）写回 `normal`（FILTER→BROWSE）并消费，不关闭面板也不改 query。其余键放行。
13. 非 editor / terminal / menu / quickPick 的 surface：焦点在可编辑元素上 → 放行（搜索框、行内输入框保留按键）。`quickPick` 的筛选输入框在 browse 下仍保持 DOM 焦点且只读，必须豁免；`menu` 只有虚拟焦点、没有文本输入，底层编辑器 textarea 仍可能残留 DOM 焦点，因此 `menu` 也豁免，否则所有右键菜单都不响应 Vim 键。
14. 存在不属于当前 surface 的 `[data-renderer-dialog]` → 放行（`hasForeignRendererDialog`：仅当焦点所在 dialog 与 `surface.getElement()` 最近的 dialog 相同才放行给该 surface；设置对话框 / QuickInput / 其它对话框一律让行。这个查询每个 Normal 击键都跑，所以放在已确认要出手之后）。
15. **User 让行**：非保留键、且**没有待定序列**时，`KeybindingsRegistry.hasBindingAtOrAbove(key, KeybindingWeight.User, ctx)` 为真 → 放行，并写 trace。待定序列中的第二击不让行，否则引擎会一直 pending；**`quickPick` 永不让行**——picker 只把 `Esc` 当取消键，用户绑定抢走映射的 browse 键会让该键失灵。
16. 编辑器 / 终端：`token === leader`、该 surface 已有待定序列、或 token 是编辑器可见的**修饰键条目**首键（`Ctrl+O`）→ 共享序列引擎（`dispatchEditorSequence`，引擎对未匹配的 token 返回 false 交回内核）；其余 Normal 键交给 `handleStroke` / 终端内核。修饰键条目先经 `actions.takeCount()` 取走内核已敲的计数（`3<C-o>`，喂成引擎计数）；返回 undefined（Visual / Insert / 无文本焦点）则仍交内核。`isAwaitingCharArg` 为真时三者都不截。
17. 其它 surface（含 `quickPick`）：`setEntries(getEffectiveKeymap(kind, active.keymap))` 后喂 token → `cancel` / `pending` / `execute` / `none`。`pending` 时更新状态栏 pending 文字、安排 which-key；`execute` 时 `runMatches`，若 `replay` 则同一 token 再喂一次；`none` 时按 `vim.passThroughUnmappedKeys` 与 surface kind 决定吞键（并 `reportUnsupportedKey`）或放行。`quickPick` **不在** `PRINTABLE_SWALLOW_KINDS` 里，未映射键始终透传给面板（`vim.passThroughUnmappedKeys` 不改变这一点）。

步骤 16 / 17 喂给序列引擎的条目先经 `entriesWithActiveWhen` 过滤掉 `when` 不成立的：它们既不会执行，也不会成为 pending 前缀（例如非对比编辑器里的 `]c` 不会让 `]` 进入 pending，`]` 直接交回编辑器内核）。

`runMatches` 的候选排序：surface 自己声明的（`scope: 'surface'`）> 带 `when` > 通用默认；取第一条 `when` 成立的。全部不成立时消费并提示 `Unsupported`，不执行。

surface 仲裁优先级（`vimSurfaceRegistry.ts` 的 `KIND_PRIORITY`）：`menu(8) > quickPick(7) = overlay(7) > list(6) = reader(6) > terminal(5) > editor(4) > tabs/activityBar/viewContainerTabs(3) > editorArea(2) > fallback(1)`。同 kind 取嵌套更深者，再取后挂载者。菜单以虚拟焦点工作，注册后**始终 active**，因此零行菜单必须用 `enabled: false` 卸下。`quickPick` 在 `allowEditableFocus` 白名单里（筛选输入框在 browse 下保持焦点）；与 `overlay` 同级，叠加时按嵌套 / 后挂载仲裁。`editorArea` 是空编辑组的兜底 surface（有 active editor 时 `enabled: false`）。

`fallback(1)` 是兜底优先级：`#root` 上的工作台兜底与展开的 Mermaid 全屏（注册在自身 panel 上，见[工作台兜底 surface](#工作台兜底-surfacefallback)）都用 `fallback` kind，优先级低于所有真实 surface，认 leader 和弦与显式声明 `fallback` 的导航键（`Ctrl+O/I`），未映射键与数字一律透传。

### 工作台兜底 surface（`fallback`）

`workbench/vim/useWorkbenchVimFallback.ts` 的 `createFallbackSurfaceRegistration` 提供兜底语义，工作台内容根 `#root` 上注册一个（`Workbench.tsx` 与辅助窗口 `AuxiliaryWindowHost.tsx` 各注册自己 document 的那一个），让**没有专属 surface 的焦点位置**也能用 leader：图片预览、纯 React 编辑器、侧栏 / 面板空白、标题栏 / 状态栏背景。没有它时这些位置在步骤 6 找不到 surface，`<leader>` 链（`<leader>f` / `<leader>e` …）完全失效。

- **leader 与导航历史**：`LEADER_ENTRIES` 不带 `surfaces`，对所有非 editor kind 可见；用户 `vim.keymap` 中未限定 `surfaces` 的条目同样会命中兜底。`NAVIGATION_ENTRIES`（`Ctrl+O/I`）的 surfaces 显式包含 `fallback`，因此兜底区域与其它 Normal surface 一样支持历史后退 / 前进；通用裸键表仍不含 fallback，未映射的裸键继续透传。
- **未映射键透传**：`fallback` 刻意**不在** `PRINTABLE_SWALLOW_KINDS` 里，未映射的可打印键放行给宿主局部 handler，也不报 `Unsupported`。
- **不计数**：注册时 `allowCounts: false`，序列引擎不把 `1`–`9` 当 count 前缀；图片预览的 `3i`、裸 `1`（100%）原样送到局部键盘。
- **动态让行**（`enabled` getter，不是渲染期布尔）：`#root` 不存在、`isWebviewFocus(doc)`（iframe / `[data-vim-surface="webview"]`）、或 `isInteractiveElement(doc.activeElement)`（button / a[href] / input / select / textarea / summary / contenteditable / 常见 ARIA 控件）时失效——Space / Enter 留给原生控件。必须是 getter：`useVimDispatcher` 在 focusin 时直接 `getActiveVimSurface` 发布 `vimSurface` / 状态栏，不走 dispatcher 的守卫，判定写在别处会让三处结论不一致。
- **`getElement` 严格取 `#root`，不退回 `body`**：QuickInput / Dialog / Toast 都 portal 到 `body`，退回 body 会让浮层里的按键被兜底认领。
- **展开的 Mermaid 全屏**：portal 到 `body`（在 `#root` 之外）且带 `data-renderer-dialog`，因此 `MermaidOverlay.tsx` 用同一工厂在 panel 上注册第二个 `fallback` surface（`id: 'vim-mermaid-fallback'`、独立 `surfaceKey: 'fallback:mermaid'`，避免与根兜底共享 pending / which-key / 模式记忆）。它同样受 `vim.surfaces.fallback` 管辖、`allowCounts: false`、未映射键透传给 panel 的局部缩放键盘；link hints 激活期间通过 `isInactive` 失效，把字母与 Esc 让给 hint 过滤器。dispatcher 的对话框守卫只放行「焦点所在 dialog 自己注册的 surface」，所以它照常分发。`beforeCommand` 在命令执行前 `flushSync(() => onClose())` 卸载全屏并以 `shouldRestoreFocus` 跳过焦点恢复，释放焦点陷阱，随后的 `LayoutService.focusView` 等聚焦命令才不会被 `FocusScope contain` 拉回。
- 开关 `vim.surfaces.fallback`（默认开）关掉即回到旧行为。

### 局部缩放键盘（图片预览 / Mermaid 全屏）

图片预览与 Mermaid 全屏的局部键位都由 `@universe-editor/workbench-ui` 的 `useZoomViewKeyboard`（`reduceZoomViewKey` + `useZoomPan`）在容器上处理：`i`/`+`/`=` 放大、`o`/`-` 缩小、`r`/`0` 适应、`h`/`j`/`k`/`l` 平移、`d`/`u` 半屏；图片另有 `1` 切 100%。这些键不放进 Vim 键位表，而是让只认 leader 的 `fallback` surface 与局部监听共存：兜底只吃 leader、不吞未映射键、`allowCounts: false`，所以局部键（含数字前缀）原样到达容器。

- 图片预览的容器在工作台根 `#root` 内，由根兜底覆盖。
- Mermaid 全屏 portal 到 `body` 且带 `data-renderer-dialog`，由 `MermaidOverlay.tsx` 在 panel 上注册自己的 `fallback` surface（见上）；dialog 守卫只放行焦点所在 dialog 自有的 surface，局部键盘仍挂在 panel 上。

**不要给这两个视图再注册非 `fallback` 的完整键位 surface**：会与局部监听双处理同一击。若以后要纳入 Vim 键位表，必须同时移除局部 `keydown`，改走 `useVimSurface` + 命令。

## Surface 注册 API

```ts
import { useVimSurface, useVimSurfaceKey, createIndexListVimActions } from '@universe-editor/workbench-ui'

const surfaceKey = useVimSurfaceKey('list', 'my-view')
useVimSurface({
  id: surfaceKey,
  kind: 'list',
  focus: 'within',
  getElement: () => containerRef.current,
  getSurfaceKey: () => surfaceKey,
  defaultMode: 'normal',
  // 纵向行：move / first / last / page / scrollViewport 一次生成
  actions: {
    ...createIndexListVimActions({ getCount, getIndex, setIndex, scroller }),
    activate: (count, preview) => { /* ... */ },
  },
})
```

`IVimSurfaceRegistration`：

| 字段 | 说明 |
| --- | --- |
| `id` | 诊断 / context key / sidecar 键位匹配用的 id；常与 surfaceKey 相同 |
| `kind` | `editor` / `editorArea` / `list` / `reader` / `quickPick` / `menu` / `overlay` / `tabs` / `activityBar` / `viewContainerTabs` / `terminal` / `webview` / `fallback` |
| `getElement` | 在**击键时**读取宿主元素；callback ref 后挂载也能生效 |
| `focus` | `self`（默认给 list/tabs/activityBar/viewContainerTabs）要求容器自身是 `activeElement`；`within` 接受后代焦点 |
| `getSurfaceKey` | 在击键时解析实例键，用于模式记忆与 trace |
| `enabled` | 为 `false` 时保持注册但不参与仲裁（菜单零行、关闭的标题栏、link hints 期间的 reader / 聊天列表） |
| `defaultMode` | `normal` / `insert` / `terminal-normal`；无记忆时的初始值（`quickPick` 的 `insert` 展示为 FILTER、`normal` 展示为 BROWSE，具体由 `vim.quickPick.startMode` 决定） |
| `allowCounts` | 默认 `true`；`false` 时引擎不把 `1`–`9` 当 count 前缀，数字直接走条目匹配（供 `fallback` 透传给局部键盘） |
| `actions` | 可选操作集合；未实现的命令会静默 no-op（但仍被消费） |
| `keymap` | 只有这个 surface 认的键（见下）。**数组引用必须稳定**（模块常量或 `useMemo`），否则有效键位缓存每击重建 |

`registerVimSurface` 是给非 React 调用方的同义入口（如终端实例、`attachVim`）；React 侧一律用 `useVimSurface`，它会通过 ref 读取最新注册，避免每次渲染重注册。

`IVimSurfaceActions` 字段：`move(direction,count)`、`first(count)`、`last(count)`、`page(direction,count)`、`scrollViewport(direction,count)`、`expand/collapse/toggle(count)`、`activate(count,preview)`、`contextMenu/copy/remove(c)`、`next/previous(count)`、`escape(count)`（返回 `false` 表示没有可退出的状态：侧栏 / 底栏视图里的 `list`（`focusedView` 非空）随后执行 `workbench.action.focusActiveEditorGroup` 回编辑器；编辑器区里的 `list`（`editorAreaFocus` 为真）执行 `workbench.action.focusEditorTabs` 回标签栏；未实现 `escape` 同理；返回 void 视为已处理）、`find()`（`/` 打开宿主自己的筛选框；树通过 `onVimFind` 暴露，Outline 是范例）、`showHover()`（`K` 显示聚焦行与鼠标悬停相同的 tooltip；行没有提示时 no-op）、`showLinkHints(inNewTab)`（`f` / `F` 在可视链接上浮出 vimium 标签；只有 `reader` 与聊天的 `list` 实现）、`beforeCommand(command)`（匹配条目确定后、执行命令前同步调用；展开的 Mermaid 全屏用它先卸载模态以释放焦点陷阱），以及编辑器专用的 `handleStroke(event)` / `isAwaitingCharArg()` / `takeCount()` / `getPendingHint()` / `dismissHover()`（共享引擎执行 leader / 映射和弦前关闭可见 hover）。

**count 语义（全 surface 统一）**：`first(count)` / `last(count)` 的 `count` 为 0 表示没敲数字（`gg` = 首项、`G` = 末项），`n ≥ 1` 表示跳第 n 项（1 基、夹到范围内）：`3G` / `3gg` 都是第 3 项，`1G` 是首项。`vimSurfaceActions` 靠 dispatcher 额外传的 `hasCount` 区分「没敲」与「敲了 1」，直接调命令不带 `hasCount` 时只有 count > 1 才算敲了。新 surface 用 `createIndexListVimActions` / `createStripVimActions` 就自动遵守，不要手写。

各 surface 的落点：列表 / 树 / 标签栏 = 第 N 项；**菜单**的 `Ctrl+D/U` 没有页的概念，直接跳末 / 首项；**终端 Normal** 的 `NG` / `Ngg` 跳到第 N 行 buffer 行（`scrollToBufferLine`，1 基）；**Markdown 预览**与**扩展详情 README** 的 `NG` / `Ngg` 跳到第 N 行源码（按渲染块的 `data-line` 找，无 `data-line` 的预览回退首 / 末）；**发行说明**由多个 `MarkdownView` section 组成，每个 section 的 `data-line` 都从 0 重新开始，`NG` / `Ngg` 只保证命中第一个匹配的渲染块，版本间跳转用页内版本索引；**例外**：Chat 时间线（`ChatBody`）与通知中心的 `G` / `gg` 忽略 count，始终首 / 末项。

`scrollViewport` 只移动视口，不移动焦点 / 选中项（`Ctrl+E/Y`）。列表 / 树 / 浮层 / 图谱的适配器各自提供 scroller 与行高；共享实现是 workbench-ui 的 `list/scrollViewport.ts`（`findScrollableElement` 从容器向上找真正滚动的祖先，`scrollViewportByRows` 按行高改 `scrollTop`，只夹下界）。焦点容器包着 `VirtualList` 的宿主（设置页、快捷键编辑器）必须显式传 `getScrollElement`，因为 VirtualList 的 scroller 是**子孙**而不是祖先。菜单没有纵向视口，不映射 `Ctrl+E/Y`。

**Monaco 引用 peek 树**：`PeekNavigationContribution` 为每个工作台文档注册一个 `list` surface（`list:peek-tree`，`focus: 'within'`），`getElement` 动态解析持有焦点的 `.ref-tree`；动作适配在 `contributions/peekTreeVimSurface.ts`。标准列表动作翻译为树操作：计数、`gg/G/Ngg`、`Ctrl+D/U`、`Ctrl+E/Y`、`zc/zo/za`（`zc` 走左箭头语义、`zo` 只展开、`za` 切换）、`Enter/o` 打开引用、`p` 刷新预览、`Esc` 调 `closeReferenceSearch`。每次移动焦点后必须把 focus 镜像到 selection 并带键盘事件，否则预览滞后（与裸键桥接共用这条不变量）。Vim 开启且 lists surface 生效时由 dispatcher 接管，window-capture 桥接让行；Vim 关闭或 lists 关闭时桥接仍处理裸 `hjkl` / `Enter`，`Alt+Enter` 始终由桥接负责（默认列表键位里没有它）。

**`K` 显示行提示**：`vimDefaultKeymap.ts` 的 `list.showHover` 只对 `list` kind 生效，宿主实现 `actions.showHover()`——`Tree` / `useFlatListNavigation` 用 `findRowElement` 找到聚焦行，Git / Perforce 图谱的 `useGraphKeyboardNav` 还额外回调 `onShowHover(row, key)`（Git 用它异步补全提交正文）。行 tooltip 由 `TooltipProvider` 的命令式 controller 打开（`tooltip/keyboardTooltip.ts` 按 `Document` 注册，`showKeyboardTooltipForRow(row)` 取 `row.ownerDocument`）：解析顺序是 `[data-tooltip-primary]` → 行根自身 → 行内第一个有 tooltip 的后代，`data-tooltip` / 暂存的原生 `title` 都认；挂多个徽章的行用 `data-tooltip-primary` 指定主提示。关闭是**任意击键**：总闸在 `ctrlNavigationRegistry.handleKeyDown` 最前面（Vim 会 `stopPropagation`，document 监听收不到），另加 500ms 轮询在目标行卸载或 `aria-selected="false"` 时兜底——宿主行若由虚拟光标选中却不写 `aria-selected`，程序化焦点移动后提示不会自动消失。

**`f` / `F` 链接提示**：`markdownActions.ts` 的两个 Action2 用 `markdownLinkHintsAvailable` 门控（任一 Markdown 阅读容器聚焦即为 true），本身不依赖 Vim；Vim 开启时 `reader` 走「未映射放行」，聊天时间线则必须用 `useVimSurfaceKeymap` 的 **per-surface 键位**把 `f` / `F` 映射到 `list.showLinkHints` / `list.showLinkHintsToSide`——**不能**加进全局 `vimDefaultKeymap` 的 `list` 条目，否则 Explorer / 设置 / 图谱都会变。hints 激活期间宿主 surface 必须 `enabled: false`，把字母让给 document-capture 的标签过滤器；共享实现（hook + 浮层 + 活动容器注册）在 `workbench/markdown/linkHints/`。同一个 hints 管线还接 `Alt+F`（全局 Action2，target 为 `newWindow`，等同 Alt+点击新窗口）；它不经过 Vim 键位，带 Alt 的键由 `handleUnmapped` 放行。

### Chat 卡片 surface（`editor:chat-card:*`）

AI 会话时间线默认是 `list:chat:<sessionId>` surface（整卡焦点导航）。在聚焦卡片上按 `n` / `s` / `v` / `V` 时，`ChatBody` 通过 `useCardVim` 额外注册一个 `editor:chat-card:<sessionId>` surface 覆盖**同一容器**：`kind: 'editor'` 让它走编辑器内核（`handleStroke` + 共享序列引擎 + `getPendingHint` + 状态栏 `NORMAL` / `VISUAL` / `V-LINE`），而列表 surface 的 `enabled` 在 `cardVim.active` 时变 false，两者互斥让位。卡片态复用 `vim.surfaces.editor` 开关（关掉即无卡片内 `n` / `s` / `v` / `V`）。

- **文本模型是只读 DOM 投影**：`workbench/agents/cardVim/domCardTextModel.ts` 递归遍历卡片 `[data-testid="acp-collapsible-body"]`，投影成实现 `VimTextModel` 的快照，编辑器纯函数（motions / word motions / text objects / visual / operators / registers）零修改复用。装饰性节点（`SKIP_TAGS` 里的标签、`aria-hidden`、`role=toolbar/button`、`data-find-widget`）不进入投影。
- **光标与选区**：`cardVimController.ts` 持有 `{ mode, anchor, cursor }`，每次变更把 `VimRange` 转成原生 DOM `Range` 写入 `window.getSelection()`；块状光标、Flash 标签与匹配高亮由 `cardVimOverlay.ts` 渲染在 `.chatBody` 的视口裁剪浮层里（`position: fixed` + `overflow: hidden`，避开虚拟行的 `translateY` 包含块）。
- **`s` 复用 Flash 管线**：`cardFlashSession.ts` 与编辑器同款两阶段（输入 → `Tab` 冻结 → 标签 / `Enter` 跳第 `count` 个 / `Backspace` 回退 / `Esc` 取消），目标收集自卡片内可见行段。
- **`y` 只拷贝不写**：写入剪贴板与 Vim 寄存器后**留在卡片 Normal**（停在选区起点），`Esc` 逐层回退（Flash → Visual → 卡片 Normal → 列表 surface）。复制成功会报 `vim-yank` 摘要，并由 `cardVimOverlay.renderYankHighlight` 用 `CSS.highlights` 高亮拷贝范围 300ms（环境无 Highlight API 时仅摘要）。写命令（`d` / `c` / `p` / `i`）报 `Unsupported` 且不改 DOM。
- **右键菜单保活**：`m` / `Shift+F10` / `ContextMenu` 通过 `onRequestContextMenu` 打开 `MenuId.AcpChatContext`；控制器在 `notifyContextMenuOpened` 时快照 `Range`，菜单焦点切换清空 Selection 后的微任务 / 下一帧重新写回，使 `Copy`、`New Side Task`、`Quote Selection to Input` 稳定读到选中文本（`_agentShared.ts` 的 `readChatSelectionText` 再以 `getCardVimSelectedText()` 兜底）。
- **入口命令**：`workbench.action.agent.cardVimNormal` / `cardVimJump` / `cardVimVisual` / `cardVimVisualLine`（`actions/agentCardVimActions.ts`），键位在 `services/vim/vimSurfaceKeymaps.ts` 的 `CHAT_CARD_VIM_SURFACE_KEYMAP` 以 per-surface 键位登记（`n` 直接进入 Normal、不启 Flash；`s` 复用 Flash、`v` / `V` 进入 Visual）；`quoteSelectionToInput` 挂 `ACP_COPY_GROUP`，`when: acpChatHasSelection && !acpChatReadOnly`。

### Quick Pick surface（`quickPick:${sessionId}`）

筛选型 Quick Pick 在 `vim.enabled` 与 `vim.surfaces.lists` 开启时由 `services/quickInput/quickPickVimService.ts` 纳入 Vim 双态：`filter` = insert（状态栏 `FILTER`），`browse` = normal（状态栏 `BROWSE`）。起始模式由 `vim.quickPick.startMode` 决定（默认 `filter`）。其余 Quick Input（自由文本、quick-navigate、未纳入的宿主过滤 picker）保持原样，Vim 不介入。

- **纳入 / 排除**（`QuickPickVimService._shouldInclude`）：仅 `state.type === 'pick'` 且 `quickNavigate === undefined` 且（`filterExternally !== true` 或 `itemNavigation === true`）且 `vim.getEnabled()` 且 `vim.isSurfaceEnabled('quickPick')`（即 `vim.surfaces.lists`）。
  - `type: 'input'` 的自由文本框（`showInputBox`、输入框 / prompt）不纳入，按键照常输入。
  - `quickNavigate`（如 `Ctrl+Tab` 最近编辑器切换器）不纳入：保留「按住修饰键锁定、松开接受 / `Esc` 取消」手势，不被 Vim 切到 browse。
  - `filterExternally === true` 的宿主过滤 picker 默认不纳入（过滤与列表由宿主提供）：`SimpleFileDialog`（路径输入）、`WorkspaceSymbolQuickAccessProvider`、`QuickTextSearchService`（全局搜索）等。**例外**：`state.itemNavigation === true` 的外部过滤 picker 仍纳入——目前是**打开工作区时的文件 Quick Open**（`FileQuickAccessProvider._provideWorkspace` 设 `filterExternally = true`、`itemNavigation = true`）；其他未声明 `itemNavigation` 的外部过滤 picker 仍排除。无工作区的最近文件列表（`_provideRecentOnly`）与命令面板 `CommandsQuickAccessProvider` 不设该标记，仍纳入。`QuickAccessController` 切换输入前缀的 provider 时随 `filterExternally` 一并把 `itemNavigation` 复位为 `false`，避免残留标记误纳入后续的外部过滤 provider。多选 picker（`canSelectMany`）照常纳入。
  - `vim.enabled` / `vim.surfaces.lists` 在会话期间变化会立即重算：关闭时结束会话、恢复原 surface 并让出（面板同时撤掉导航标签/提示与只读）；重新开启时若 picker 仍打开，按当前 `vim.quickPick.startMode` 重新纳入。导航外观只随纳入状态渲染：排除的 picker 与 Vim 关闭时面板不显示 `FILTER` / `BROWSE` 标签和底部 Vim 提示（`QuickInputPanel` 另按 `!filterExternally || state.itemNavigation === true` 兜底，不发布 navigation handle）。
- **会话与 surfaceKey**：新 picker 打开（`currentState` 从 `null` 变为非空）时 `QuickInputService.currentSessionId` 递增，surfaceKey 为 `quickPick:${sessionId}`；同一面板内的状态更新（选项变化、查询、多选勾选、多步更新）复用同一 session。关闭或 session 替换时 `forgetSurface(key)`、注销 surface、面板 handle `setNavigating(false)`、`browsing` 归 false，并恢复打开前的 active surface（`previous`）。注册为 `kind: 'quickPick'`、`coordinatorManagesInputMethod: false`、自带 `quickPickVimKeymap`。
- **起始模式（`vim.quickPick.startMode`）**：`filter`（默认）每次从 `insert`（FILTER）开始；`browse` 每次从 `normal`（BROWSE）开始——surface 注册时 `defaultMode: 'normal'`，会话建立即处于 browse，portal 通过 `QuickInputNavigationOptions.initialNavigating`（取 `isBrowsing()`）让面板首帧即只读并显示 `BROWSE` 标签，IME 也立即取得 browse 英文覆盖；`last` 跟随上一次 Quick Pick 会话最后所处的模式（`QuickPickVimService._lastMode` 的本次应用会话内内存记忆，不跨重启；尚无记录时按 FILTER）。打开时的起始模式与之后 filter↔browse 切换都会更新 `_lastMode`，picker 关闭后保留（`forgetSurface` 只清 per-session 模式，不动 `_lastMode`）。配置在打开（或重新纳入）时读取，已有 picker 打开期间修改不改变当前模式，下一次打开生效。
- **FILTER（insert）**：筛选输入框保持焦点，普通打印键、IME 组合与面板键都按原逻辑过滤或操作列表（可正常输入中文）。`Esc` / `Ctrl+[` 只切到 `normal`（BROWSE），不关闭面板、不改 query；回车仍由面板自己的 Enter 逻辑接受。
- **BROWSE（normal）**：输入框继续持有 DOM 焦点但 `readOnly`（`QuickInputPanel` 的 `navigating` 状态），面板显示 `BROWSE` 标签与 browse 提示。`quickPickVimKeymap` 声明：
  - `j` / `k` → `list.focusDown` / `list.focusUp`；`gg` / `G` → 首 / 末项；`Ctrl+d` / `Ctrl+u` → 下 / 上一页（`list.pageDown` / `list.pageUp`）。计数（如 `3j`、`2G`）由共享序列引擎交给 surface actions 的 `move` / `first` / `last` / `page`。
  - `Enter` → `list.activate`（navigation handle 的 `accept()`）：与原生 Enter 共用 `confirmEnter`——单选取当前高亮行；多选确认已勾选集合，空选 no-op；`keepOpenOnAccept` 时不关闭面板。
  - `i` / `a` / `/` → `list.find`：切回 `insert`（FILTER），输入框保持焦点可继续输入，query 保留。
  - `q` / `Esc` → `workbench.action.closeQuickInput`：关闭 picker（filter 的 `Esc` 进 browse，browse 的 `Esc` 才关闭）。
- **外部过滤列表（文件 Quick Open）**：面板在 `filterExternally` 下不本地过滤（`buildDisplayList` 原样返回 `baseItems`），列表由宿主根据输入实时提供；navigation handle 的 `moveActive` / `setActiveIndex` / `getSelectableCount` / `accept` 都从 `baseItems`（宿主当前提供的行）现算可选项，因此 BROWSE 下 `j` / `k`、`gg` / `G`、`Ctrl+d` / `Ctrl+u`、计数与 `Enter` 直接作用于宿主当前列表，`i` / `a` / `/` 回到 FILTER 后继续由宿主过滤。
- **键位隔离与透传**：`vimModeService.baseEntriesFor('quickPick')` 返回空表，有效键位只有 surface 自带条目加匹配的用户 `vim.keymap` 条目——不继承通用 `list.*` 默认表、leader、应用导航和弦（`Ctrl+O/I` 等）。`quickPick` 不在 `PRINTABLE_SWALLOW_KINDS`，未映射键（`Space`、`Tab`、方向键、`PageUp/PageDown`、`Delete`、带修饰键的组合等）恒透传给面板，不吞键也不报 `Unsupported`（不受 `vim.passThroughUnmappedKeys` 影响）；User 级快捷键也不拦（分发顺序第 15 步）。`vim.keymap` 可按 `id` 覆盖 / 解绑这些 `quickPick.*` 条目。
- **面板自身键**：browse 下 `isNavigationAllowedKey` 放行带修饰键的键、`Tab`、`Enter`、方向键、`PageUp/PageDown`、`Delete`，以及多选时的 `Space`（勾选当前行）；其余可打印键被面板吞掉，保证 `readOnly` 渲染落地前的瞬时按键不会写进筛选框。
- **状态栏 / 速查表**：状态栏模式文字为 `FILTER` / `BROWSE`，tooltip 为「Quick Pick filtering / browsing」；起始模式为 browse 时打开即显示 `BROWSE`。速查表在 Quick Pick 分组列出键位。
- **IME**：filter 沿用筛选型 picker 的英文借用（受 `quickInput.autoSwitchInputMethod` 控制，可 Shift 手切中文）；browse 在借用之上叠加临时英文覆盖，仅在窗口聚焦时持有（失焦释放、回焦且仍 browse 时重新取得）。以 `browse`（或 `last` 命中 browse）起步时会话一建立即为 browse，打开即取得覆盖。退出 browse 只撤覆盖回到借用策略，关闭 picker 先释放覆盖再归还借用（见[输入法](#输入法)）。`VimImeCoordinator` 不对 `quickPick` 接管或请求英文。
- **边界**：`type: 'input'`、`quickNavigate`、未声明 `itemNavigation` 的 `filterExternally` picker 排除；同一 session 内的多步 / 选项更新保持模式；关闭后重新打开（新 session）起始模式按 `vim.quickPick.startMode`（`filter` 默认，`browse` 直接进入 BROWSE，`last` 取上次会话模式）；`keepOpenOnAccept` 的接受不关闭面板，模式保持，由宿主决定后续关闭或更新；未纳入双态的 `filterExternally` 过滤型 picker 即使多选也不纳入。

### 新增 surface 的步骤

1. **选 kind**：能复用 `list` / `menu` / `overlay` / `reader` 就不要新增 kind。新增 kind 需要同时改 `VimSurfaceKind` + `VIM_SURFACE_KINDS`、`KIND_PRIORITY`、`defaultFocus`、`vimModeService.ts` 的 `TOGGLE_BY_KIND`（`Record` 穷举，编译器会提醒；以及是否暴露 `vim.surfaces.*` 开关与 `VIM_SERVICE_CONFIG_KEYS`）、速查表的 `SURFACE_ORDER` / `vimSurfaceLabel`。
2. **定 surfaceKey**：有稳定视图 id 用 `useVimSurfaceKey(kind, id)`；实例级用 `useVimSurfaceKey(kind)`（自动键）。关闭 / 销毁后需要重新从默认模式开始时才调用 `vimModeService.forgetSurface(key)`。
3. **实现 actions**：只实现该 surface 真正支持的操作；纵向 / 横向索引型优先用 `createIndexListVimActions` / `createStripVimActions`。`left/right` 在树里表示折叠 / 展开进子级，在标签栏表示前后切换，在浮层由宿主定义。
4. **注册**：`useVimSurface` 的 `focus` 按「容器是否自己持有 tabIndex」选择；可编辑控件要留在里面的列表用 `within`。仲裁对非 editor / terminal / quickPick surface 默认拒绝 editable 焦点，dispatcher 的 editable guard 是第二道防线（`quickPick` 的筛选框在 browse 下保持只读焦点，两处都豁免）。
5. **补键位**，按「谁认这个键」选落点：
   - 所有同 kind surface 通用 → `workbench-ui/vimDefaultKeymap.ts`（只写 `list.*` / `surface.*`）；
   - 要调用工作台命令（leader、`:`、聚焦某 view）→ `vimAppKeymap.ts`；
   - **只有这一个视图认**（设置页的 `/`、图谱搜索框）→ 在 `vimSurfaceKeymaps.ts` 写一个常量，视图里 `useVimSurfaceKeymap(vimSurfaceKeyFor('list', '<id>'), CONST)`（或直接放进 `useVimSurface({ keymap })`）。这些条目 `scope: 'surface'`，只在该 surface 活跃时存在，优先于 kind 通用条目，**不要再写 `when: "vimSurfaceId == …"`**（Chat 的 `acpChatFocused` 是因为 Chat 与普通列表共用同一个 surface，属于例外）。
6. **补命令**：新的 action 需要命令 id 时，在 `vimSurfaceActions.ts` 或对应域 actions 中注册，命令体里从活跃 surface 的 `actions` 转发。
7. **测试**：workbench-ui 适配器测试（`vimSurfaceAdapters.test.tsx`）+ 对应界面测试（可用 `__tests__/_helpers/vimTestHarness.ts` 搭 DI）；涉及跨进程状态时补 e2e（`e2e/pages/vimHelpers.ts`）。

## Keymap 结构、合并与 `when` 优先级

`IVimKeymapEntry`：`{ id, keys, command, args?, when?, surfaces?, scope? }`。

- `keys` 是 **Vim token**，由 `vimKeyToken()` 生成：可打印键保留大小写（`g` 与 `G`），特殊键转小写名（`escape` / `enter` / `space` / `up` / `pagedown`…），带修饰键时按 `ctrl+alt+meta+shift+key` 顺序拼，且 key 小写（`ctrl+d`，不是 `Ctrl+D` / `shift+g`）。不要用 keybindings.json 的写法。`describeInvalidVimToken` 会把写错的 token 报出来。
- **Caps Lock 在匹配层被忽略**：`vimKeyToken()` 与编辑器内核的 `toVimKeyInput()` 在 CapsLock 开启时翻转 ASCII 字母大小写，所以 CapsLock+`j` 仍是 `j`；要输入大写命令用 `Shift`（CapsLock+Shift+`j` → `J`）。Insert 模式不受影响，仍按系统大小写输入。CapsLock 开启且当前不是 Insert 模式时，状态栏模式条目旁显示 `CAPS`。
- 多段 token 即序列：`['g','g']`、`['<leader>','e']`。`<leader>` 在 `mergeVimKeymap` 里替换为 `vim.leader`（默认 `space`）。`vim.leader` 先过 `normalizeLeader`：`Space` / `<space>` / 单个空格都归一为 `space`，多字符 token 转小写，不合法的值（空串、`<leader>` 自身、`describeInvalidVimToken` 不通过）回退默认并 `console.warn`。
- `surfaces` 省略时：非编辑器 kind 全部可见；编辑器**只**可见以 `<leader>`（或已替换的 leader）开头的条目。显式列出 `editor` 时，leader 或**修饰键**（`ctrl+`/`alt+`/`meta+`）开头的条目对编辑器可见，裸键条目不可见（裸键归内核，`entryAppliesTo` 过滤）。跨 surface 同义的键（`Ctrl+O/I`）就这样只写一份。`scope: 'surface'` 的条目无视 `surfaces`。
- **有效键位 = 合并结果**（`vimModeService.getEffectiveKeymap(kind, surfaceKeymap)`，按 `(kind, leader, configVersion)` 缓存，surface 自带键位另按数组引用缓存）：
  1. surface 自带条目（`scope: 'surface'`，排最前；用户 `vim.keymap` 可按 `id` 覆盖或解绑它们，覆盖只在该 surface 活跃时生效——`mergeVimKeymap` 的 `surfaceCatalog` 参数让「全字段覆盖」不被误认成新增）；
  2. workbench-ui 通用表 + `vimAppKeymap`；
  3. `vim.keymap` 里的追加项。
- `vim.keymap` 三种写法（`parseUserKeymap` 解析并校验，问题只 `console.warn` 一次并出现在 `Vim: Show Active Keymap` 的 *Problems* 段，坏条目被丢弃或裁剪，不会让整表失效）：
  - **覆盖**：`id` 命中内置条目 → 只写要改的字段，其余（`surfaces` / `when` / `args`）**继承**内置；
  - **追加**：`id` 不是内置 → 必须同时有 `keys` 与 `command`；无 `id` 自动生成 `user.<index>`；若新条目的键与某个内置条目相同且在同一 surface 上生效，解析时给出「改用该内置 id 覆盖」的告警（不改 `id` 时内置条目仍胜出）；
  - **解绑**：`command` 以 `-` 开头（同 keybindings.json 的 `-command`）；用 `id` 或 `keys` 指明目标，`{ "command": "-" }` 表示任意命令，可带 `surfaces` 限定 kind。找不到目标的解绑会给出告警。
- 序列引擎接受 `1`–`9` 起头的计数、`0` 续接计数；`Esc` 取消待定状态。`z` 等「既完整又是更长前缀」的键延迟到下一击或 `vim.sequenceTimeoutMs` 超时再执行。
- **三段及以上的歧义序列**：`a` / `ab` / `abc` 同时存在时，引擎只保留**最近一层**的完整匹配作为超时回退。依次按 `a`、`b` 后停在 `ab`：此时超时（或下一个不延续前缀的键）执行 **`ab` 的命令**；若继续按 `c` 则执行 `abc`。更早的 `a` 不会在超时后补发——待定分支始终是当前最长前缀，回退目标是这条分支上最后一个既完整又是前缀的条目。
- `runMatches` 先试 surface 自带条目，再试带 `when` 的，最后默认条目，取第一条 `when` 成立的；因此同一键的「视图专用含义」不会被注册顺序遮蔽。所有候选都不匹配时**消费但不执行**，并提示 `Unsupported`。
- 编辑器内核的裸键（`g` / `[` / `]` / `z` 前缀、`d y c > <` 与 `g~ gu gU` operator、文本对象、`f/t/r/"`、`.`、`v V Ctrl+V`、`K` `%` `*` `#` `H/M/L` 等）由 `vimKeymap.ts` 的 reducer 直接产出，不进 keymap 表。`vim.keymap` 对编辑器内核有两类入口：
  - **bracket 四个命令条目** `]d` `[d` `]c` `[c`：由 `services/vim/vimCoreKeymap.ts` 统一定义并带稳定 id（`editor.nextDiagnostic` / `editor.previousDiagnostic` / `editor.nextChange` / `editor.previousChange`），controller 读取 `vimModeService.getUserKeymap()` 后构建本实例的 `buildPrefixTables({ disabled, remapped })`，再传给 reducer 与 which-key。覆盖语义是**替换**：`[` / `]` 开头的两段序列移动内核条目；leader / 修饰键别名先移除默认条目、再由 `mergeVimKeymap` 追加别名（`VIM_CORE_KEYMAP_ENTRIES` 同时在 `BASE_ENTRIES` 里提供 `command` 继承）；`command: "-"` 解绑。这四个 id 不进入下面的通用编译路径。
  - **通用内核自定义映射**：`resolveUserEditorEntries` 从 `vim.keymap` 解析出 `surfaces` 含 `editor`、且首键不是 `<leader>`/leader/修饰键的条目（按 id 覆盖继承字段、按 id/keys 解绑），`compileVimCoreUserKeymap` 编译为带 `(mode, contextKey, lastKey)` 的映射。上下文由 reducer 状态推导（`vimCoreContextPath`：`g`/`z`/`[`/`]`、操作符待定及其子前缀、`i`/`a` 文本对象、`ys` target/object；字符参数态与 Insert 永不匹配）。规则：只能「现有前缀 + 一个单字符可打印终止键」，排除数字 / 修饰 / `<leader>`，不能新增顶层裸键或更深序列；编译时用内置 reducer 探测该前缀与终止键，若结果仍处于未完成态（pending / count / register / 字符参数 / 进入 Insert）则判为结构键并拒绝，按 mode 分别判定（例如 `g~` 在 Normal 是结构键被拒、在 Visual 类模式完整故可覆盖）；完整内置命令可被同键覆盖。`reduceVimKey` 在 Insert / Esc / 修饰 / Ctrl 分支之后、`resolveTypedKey` 之前按当前上下文查映射，命中即产出 `user-command`（清空 pending / operator / count / register，Visual 回 Normal）并跳过内置逻辑；未命中完全保持原行为。`user-command` 由 controller 经 `executeCommand` 执行一次，`args` 用共享 `mergeCommandArgs` 与 `effectiveCount(state)` 合并；缺执行器 / 同步 throw / reject 时以 `formatVimKeys(keys)` 报 `Unsupported`，不回退内置；不进入 `.` 重放。Monaco 动作走 `editor.trigger`，workbench 命令（`]c` / `[c` / 空闲 `Esc`）走 `createVimEditorController` 的 `executeCommand` 回调（`FileEditor` / `DiffEditor` / session 输入框注入 `ICommandService`）。只读快照 diff 的 modified 侧同样注入 `ICommandService`，`]c` / `[c` 经 `DiffEditorRegistry` 导航。controller 在按键与取 pending hint 前比较 `vim.keymap` 数组引用与 `getLeader()` 快照，变化即惰性重编译 `prefixTables` 与用户映射；编译问题通过可选的 `setEditorKeymapIssues` 汇总到 `VimModeService.getUserKeymapIssues()`。
- **`]c` / `[c` 与单和弦 `Alt+J` / `Alt+K`**：焦点在 Explorer / Commit Changes 等列表中、且视图目标（打开落点）编辑器是对比编辑器时，`vimAppKeymap.ts` 的 `list.nextChange` / `list.previousChange` 把序列路由到 `workbench.action.compareEditor.*Change`（`when: textCompareEditorVisible`）。命令只移动 diff 光标与视口、不抢焦点，所以可以从列表里连续预览上下一个改动。单和弦走 `CHANGE_CHORD_ENTRIES`：editor 的 `editor.nextChangeChord` / `editor.previousChangeChord`（`alt+j` / `alt+k`，`when: !acpChatFocused`），list 的 `list.*ChangeChord`（额外 `textCompareEditorVisible && !inKeybindings`）；`!acpChatFocused` 保证聊天时间线的同名导航不被抢走。

## 编辑器 Vim 内核

### 一击的流水线

```
vimDispatcher.editorStroke → controller.handleKeyDown
  → dropStaleVisual（鼠标点击 / 外部选区变化结束 Visual）
  → reduceVimKey(state, key) → { state, command, handled, register, unsupported? }
  → 非 showHover 的 handled 击键：hover 可见则 editor.trigger('vim', 'editor.action.hideHover', null)（空闲 Esc 在 handler 内处理优先级）
  → runCommand(command, register) → COMMAND_HANDLERS[command.type]
  → syncContextKeys（模式 / 子模式 / 光标样式 / 输入法）+ reportPending（状态栏）
```

**关 Monaco content hover**：`ContentHoverController` 只在 `editor.onKeyDown` 里隐藏 hover（以及鼠标 / 滚动 / 换 model），且不跟随光标；Vim 在 window capture 消费按键后它收不到 keydown，所以 controller 对每个 handled 击键主动关闭（`vimEditorHover.ts` 用 `editor.contrib.contentHover.isHoverVisible` 守卫，无 hover 时零额外调用）。`K` / `gh` 例外，它们自己拥有 hover；leader / `Ctrl+O` 等由共享引擎执行的编辑器击键由 dispatcher 在 `feedSequence` 里调用 surface 的 `dismissHover()`。

reducer 是纯函数：`VimState = { mode, count, operatorCount, pendingOperator, pending, register }`。`mode` 含 `normal / insert / visual / visual-line / visual-block`；`pending` 一次只会有一个（`g z [ ]` 前缀、`f/t` 等待字符、`r` 等待字符、`"` 等待寄存器名、`i`/`a` 等待文本对象、`ys` 的 target / 文本对象 / find 字符、`cs` / `ds` / `S` 等待定界符）。`effectiveCount` 把 operator 前后的计数相乘（`2d3w` = `d6w`）。

**pending 的取消规则**：`r f t F T "` 等字符参数与 `i` / `a`、`g z [ ]` 前缀等待期间，Backspace / Delete / Enter / Tab / Insert / 方向键 / Home / End / PageUp / PageDown 这类会在 Monaco 里改动或移动的键（`EDITING_KEYS`）取消 pending 并**吞掉**，不会漏给 Monaco；F 键与修饰键不在此列，照常放行。例外是它们本身能当字符参数：`r<Space>`、`r<Enter>`（换行）、`f<Tab>` / `r<Tab>` 可用。leader 同理——编辑器正在等字符参数（`controller.isAwaitingCharArg()`，经 `IVimSurfaceActions.isAwaitingCharArg` 暴露）时，`Space` 是参数而不是 leader（`dispatchEditorSequence` 先判断它）。

### 加一个能力：该改哪里

| 想加 | 改哪里 | 要点 |
| --- | --- | --- |
| **motion**（如新的 `gj`） | `vimMotions.ts` 的 `VIM_MOTIONS` 加一条；`VimMotion` 联合加 id | `kind` 决定 operator 取范围的方式（linewise / inclusive / exclusive）；operator 下行为不同时给 `resolveForOperator`（`cw`=`ce`、`dw` 不跨行末、`d}` / `d{` 按 exclusive 终点落第 1 列的 o_v 规则收到上一行行尾）；需要再读一个字符加 `needsChar: true`；经前缀到达的 motion 的键写在 `PREFIX_TABLES`（`{ motion: 'gg' }`）而不是 `keys`；屏幕行相关设 `screenAware`；再补 `vimMotions.test.ts` |
| **operator**（如 `gq`） | `vimOperators.ts` 的 `VIM_OPERATORS` 加一条；`VimOperator` 联合加 id | `key` 即起始键，连按两次自动 linewise；`prefix: 'g'` 的会被 `g` 前缀表自动收录；`apply` 只通过 `VimOperatorHost` 产生效果（已有 `yank/deleteRange/transform/shiftLines…`，不够就扩 host 并在 `vimEdits.ts` 实现） |
| **前缀键**（如 `g` 之外的新前缀 / 现有前缀的新第二键） | `vimKeymap.ts`：新前缀要加 `VimPendingKind`、`PREFIX_STARTERS`、`PREFIX_TABLES`；只加第二键则在对应表加一项 | 表项三种形态：`{ motion }` / `{ command: count => VimCommand, description, normalOnly? }` / `{ operator }`；`allowedWithOperator: false` 表示前缀会取消待定 operator（`dz`）；`description` 会自动进速查表（别忘了 `vim.keyHelp.*` 本地化条目，`vimKeyHelp.test.ts` 会检查覆盖） |
| **单键命令**（如 `J`、`Ctrl+R`） | `vimKeymap.ts` 的 `SIMPLE_COMMANDS`（`visual: true` 表示 Visual 下也可用）或 `CTRL_COMMANDS`；`VimCommand` 联合加成员（如需）；`COMMAND_HANDLERS` 加 handler | `COMMAND_HANDLERS` 是 `Record` 覆盖全部 `type`，漏一个编译不过；会改缓冲区的命令记得同步 `vimSession.ts` 的 `isRepeatableChange` / `withCount`，否则 `.` 不会重放它 |
| **文本对象** | `vimTextObjects.ts` 的 `VIM_TEXT_OBJECTS` 加一条；`VimTextObjectId` 联合加 id | `keys` 可有多个别名（`(` / `)` / `b`）；`resolve({ lines, cursor, around, count })` 返回 `{ start, end(exclusive), linewise }` 或 null；`i` / `a` 的区别在 `around` 参数里；补 `vimTextObjects.test.ts` |
| **Visual 动作** | `vimVisual.ts` 的 `VISUAL_ACTION_KEYS`（或 `VISUAL_G_ACTION_KEYS`）加一条；`VimVisualAction` 联合加成员；`vimEdits.ts` 的 `visualAction` 加分支 | 块选区要考虑 `blocks` 逐行范围 |
| **速查表说明** | 不用手写：`vimKeyHelp.ts` 遍历注册表生成；只有 reducer 内联处理的键才加 `EXTRA_ROWS` | |

### Visual / `.` / 寄存器 / 光标

- **Visual**：controller 持有 `anchor` + `cursor` 两个**落在字符上**的位置并渲染成 Monaco 选区，从不回读 Monaco 的选区（所以 `o` 换端后选区在两个方向都是闭区间）。`v` / `V` / `Ctrl+V` 互相切换，同键再按退出；`gv` 重选上次区域；Visual 下 `i` / `a` 取文本对象并扩展选区：重复 `iw`/`ip` 扩到下一个，重复 `i(` / `a(` 等括号对象逐层向外扩展，反向选区（`o` 换端后）的 `iw` 向前扩展。`gv` 重选的区域按当前文档裁剪，越界不抛。undo / redo 后清掉残留选区（`collapseResidualSelection`；多选区时保留，交给 Esc 收拢）。子模式经 `onSubModeChange` → `vimModeService.setEditorSubMode`，对 context key 而言仍是 `vimNormalMode`，另有 `vimVisualMode`；状态栏文字区分 `VISUAL` / `V-LINE` / `V-BLOCK`。Visual 下的 `Esc`：有待定前缀先取消，再按才退出。
- **Surround**：`ys{motion|textobject|s}{char}` 复用 `d` 的范围推导包裹目标（垂直 motion 与 linewise 文本对象让定界符各占一行，并用 buffer 自己的 EOL；charwise 目标用 `getValueInRange` 取原文，CRLF 不被改写）。Visual 下 `(` `)` `'` `` ` `` 直接包裹选区，`S{char}` 是兜底（`"` `[` `{` `<` 等符号已被寄存器 / 段落 / 缩进 / 前缀占用）；Visual `S` 原先的「change 整行」语义随之移除，`R` 保留。`cs{old}{new}` / `ds{char}` 走 `findVimSurroundPair`（引号不吞相邻空白），找不到成对定界符即 no-op、不写 undo、不覆盖 `.` 的重放记录；Visual block 下 no-op。
- **Flash 标签跳转**：默认开启（`vim.flash.*`，全在编辑器 controller 直接读取，不进 `VIM_SERVICE_CONFIG_KEYS`）。`s` / Visual `s` → `flash-jump`，operator-pending `r` → `flash-operator`；`f/F/t/T` 与 `/ ? * #` 在「可视区内命中 ≥ 2」时才启动标签会话，否则原样走 motion / `vimSearchController`。find 会话在 `vim.flash.find.jumpToFirst`（默认开）下不从 `flash.targets` 取落点：`maybeStartFindFlash` 返回 `'none' | 'labels' | 'jump'`，`'jump'` 时 motion handler 继续执行原生 `resolveMotionAt` + `moveCursor`，标签只做叠加，因此落点、curswant、Visual 选区、`;` 重复与 `t/T` 语义都与原生 motion 一致；`handleDirectKey` 在 `autoJumped && typed === ''` 且按键不是任何标签前缀时 `cancelForKeyboard()` 并返回 false，让 reducer 在同一次 `handleKeyDown` 内执行该键；落地后 controller 调 `dropLandedTarget(getCursor())` 移除该处目标，并按剩余目标数重新生成标签（标签重绘与自动跳转同属一次按键任务，用户看不到重算前的集合），Enter 在 `autoJumped` 时只关闭标签而不重新 pick。已知边界：`t/T` 最近命中紧邻光标时原生 motion 为 no-op，落地处没有可移除的 label。autoJumped 且 `typed === ''` 时 `isAwaitingCharArg()` 不再占位，leader / 工作台 chord 先经 dispatcher 的序列引擎接管，并在接管前用 `releaseForEngine()` 取消标签；其他状态 direct 类（find / word）仍在 `handleKeyDown` 最前消费并在 `isAwaitingCharArg()` 期间占位，避免 Space 被 leader 抢走。label 阶段冻结目标，滚动只重排；label 阶段遇内容 / 模型变化、prompt 失焦、配置变更都会取消会话（search 的 pattern 阶段内容变化只重新收集标签）。prompt 与搜索框持有 DOM 焦点时，dispatcher 经 `isVimTextInputFocused` 让行，空格等键不会被 leader 抢走。pick 后：jump 走 `moveCursor`（Visual 自动扩展），remote 复用 `edits.runOperatorRange`（fold 展开、寄存器、undo、`c` 进入 Insert 全沿用），search 调 `acceptFlashPick` 写 last search 并关框；find / word 在会话启动时就记录 find / last search，取消标签后 `;` / `n` 仍可用。跨分屏只对 jump / search 开放（`FileEditorRegistry.entries()` + `focusEditor`）；Visual / remote / find / word 只收源编辑器。`.` 不重放 flash（目标无法可靠复现）。
- **`.` 重复**：`runCommand` 用 `changeFor` 记录最近一次可重复改动（yank 与移动不记）；开了 Insert 会话的改动（`cw`、`o`、`A`…）在会话结束时连同输入文本一并存档（`finishInsertSession`），`.` 重放时先跑命令再重放 Insert 会话。会话记录的是**按键流**（`VimInsertReplay`：`type` / `delete-left` / `delete-right` / `tab`），重放时以 `keyboard` 来源触发 Monaco 编辑命令，所以自动缩进 / 自动闭合会重新触发；记录期间出现方向键等移动则截断（只重放移动之前的按键）；按键流不可信（IME 组合、Ctrl 组合键、程序化输入）时退回字面文本（`typeText`）。Visual operator 存 `visualExtent`，重放时在光标处造同等大小的选区。`3.` 用新计数替换并成为后续 `.` 的计数。`.` 状态在 `vimSession.ts`，**窗口级**，跨分屏共享。块 `c` 因每行一个光标无法重放，不记录。
- **寄存器**：`vimRegisters.ts` 管 `""` / `"0` / 编号 `"1`–`"9` / 小删除 `"-` / 具名（大写追加）/ 黑洞；写入总会落到 `""`，只有无寄存器名的 yank 才写 `"0`（delete 不覆盖 `"0`）。无寄存器名的 delete / change 跨行（或整行）时推入编号寄存器 `"1`–`"9`（逐级后移），不跨行的写小删除寄存器 `"-`；Vim 里 `d%` `d/` `dn` `d{` 等总用 `"1` 的例外**未实现**（host 不向寄存器层传 motion）。`"+` / `"*` 及 `vim.useSystemClipboard`（让 `""` 与系统剪贴板互通）在 controller 里经 `readClipboardText` / `writeClipboardText` 异步读写；从剪贴板读回的文本若与自己上次写入的相同，则保留 linewise / blockwise 形态。读剪贴板失败会降级到内部寄存器，只 `console.debug`。异步粘贴带 `pasteGeneration` / `contentVersion` 守卫：等待剪贴板期间光标或内容变了就放弃，不会粘到错误位置。
- **Insert 进出**：进入前 `pushUndoStop`（上一步自成一个撤销单元）；`Esc` 时 `finishInsertSession` → 重复输入（`3ifoo`）→ `exitInsert`（再 `pushUndoStop` 关闭撤销组，**光标左移一格**，块插入后收成单光标）。因此 `u` 一次撤销整个 Insert。
- **块状光标**：Normal / Visual 下 `editor.updateOptions({ cursorStyle: 'block' })`，Insert 与 deactivate 还原为用户的 `editor.cursorStyle`。「编辑器选项桥」在任意桥接配置变化时会重设 `cursorStyle`，所以 controller 在配置事件里用 `queueMicrotask` 重新夺回。
- **Normal 空闲 `Esc`**：reducer 在「没有任何待定状态」时发 `search-highlight-clear`；handler 的优先级是**先关可见的 content hover → 再清 hlsearch 高亮 → 都没有才执行 `workbench.action.focusEditorTabs`**（把焦点交给标签栏）。hover 判断必须先于 `clearHighlights()`，后者即使返回 false 也会改 suppression 状态并取消 timer。取消待定前缀 / 计数的那一次 `Esc` 不会触发 `search-highlight-clear`，但仍会关 hover。编辑器区内的 `list` surface（Git / Perforce 图谱、Chat 时间线、设置 / 快捷键列表等）没有待退出状态时同样执行该命令（见上节 `escape` 的落点）。
- **`Ctrl+[`**：reducer 的 `isEscapeStroke` 把它视同 `Esc`（Normal / Visual / Insert 皆然）；dispatcher 的 Insert 分支同样放行 `ctrl+[` 给内核（编辑器上也会离开 Insert），保留集默认含 `ctrl+[`。
- **光标期望列（curswant）**：`j` / `k` 记住进入垂直移动前的列，穿过短行后回到原列；`$` 之后贴行尾（`END_OF_LINE_COLUMN`，下移到的每一行都停在行尾，Visual `$` 同样保留换行）；任何水平移动、或光标被别处移走，都会让记忆失效。`gj` / `gk` 单独记住**显示段内的字符偏移**，见下节。
- **折叠头行上的行级操作**：折叠闭合时，`dd` / `yy` / `>>` / `o` / `dj` 等行级命令把整个折叠当一行（作用于折叠头行到末行，`j` / `k` 计数同理）。
- **一个命令一个撤销步**：`3J` 一次 `u` 撤销；`J` 次数是 `count - 1` 次合并（`J` 单次合并两行）。
- **只读编辑器**：`isReadOnly` 为真时写命令（`isWriteCommand`）被 `refuseWrite` 拒绝——不改缓冲区、不进 Insert、Visual 的 `c` / `d` 直接退出 Visual；移动与 `y` 照常；Insert 中缓冲区变只读会被踢回 Normal。Swarm diff、提交变更、时间线已提交修订、Perforce shelved/提交、Explorer 对比等只读快照 diff 的两侧都是不可变快照；modified 侧挂 Vim 后移动、搜索、`y` 与 `]c` / `[c` 正常，写键被忽略。
- **文本对象与 `d}`**：`}` / `{` 是 exclusive charwise motion，`d}` 套用 Vim 的 o_v 规则（终点落在第 1 列时收到上一行行尾，起点在缩进内则变整行删除；停在末行时 `}` 取末行最后一个字符、inclusive）；引号对象按 Vim `current_quote` 取（光标前最近的引号开串、不看奇偶；光标前无引号则取之后的第一个）。`v$` 包含换行。`I` 到首个非空白字符，`gI` 到第 1 列。

### 多光标

Monaco 原生支持多选区、多光标输入与 undo 的 selection 快照，Vim 内核只需学会读写它，不另建光标引擎。**不持久化「多光标模式」**：每次按键前从 Monaco selections 派生 `MultiCursorKind`（`vimSelections.ts`）：

- `none`：单个空 selection（或 Visual 期间，见下）。
- `carets`：多个 selection 且全部为空。
- `selections`：至少一个非空 selection。单个非空选区也算——普通鼠标拖选后 `d/c/y` 直接作用于选区，与 VS Code / VSCodeVim 一致；代价是纯 Vim 的 `dl` 语义不适用于已有选区。

派生状态经 `reduceVimKey(state, input, tables, { multiCursor, selectionCount })` 传入 reducer，controller 不另存状态。`selectionCount` 让 reducer 区分「一个鼠标选区」和真正的多选区（单选区仍走空闲 Esc 的常规逻辑）。Visual 下强制 `'none'`：controller 自管 `anchor`/`cursor`，MultiCursor 分支若介入会与 `dropStaleVisual()` 冲突。`controller.multiCursorCommandsKind()` 只在 `carets` 或多选区时启用拒绝闸门与 `changeFor` 抑制；单个非空选区只把 `d/c/y` 路由到选区 operator，`p` / `.` / `J` 等 Normal 命令照常执行。

| 能力 | 落点 | 语义 |
| --- | --- | --- |
| `gb` | `DEFAULT_PREFIX_TABLES.g` 的 `b` 条目（`normalOnly: true`、`noOperator: true`） | 执行 `editor.action.addSelectionToNextFindMatch`；Visual 下由 `resolvePrefixKey` 拒绝、`vimPendingHints` 的 Visual g 表过滤 |
| `Ctrl+Shift+L` / `Ctrl+Alt+↓↑` | 不由 Vim 处理（`isNativeMultiCursorChord` 在 Normal 透传，Visual 吞掉） | 沿用 Monaco 原生命令。Visual 吞掉是为了避免 Monaco 改选区而 controller 的 `visual` 状态不同步 |
| motion | controller 的 motion handler | `carets` 下逐 caret 调 `resolveMotionAt()`；解析失败的 caret 原地不动；`setCursors()` 后清空 `desiredColumn` / `desiredDisplayOffset`。`selections` 下按运动方向收拢到选区边缘（`j/gj` 取归一化 end、`k/gk` 取归一化 start，对齐 Monaco 原生 ArrowDown/ArrowUp；其余 motion 仍取 active 端），再逐个 `resolveMotionAt()` 并 `setCursors()` 折叠 |
| `d/c/y` + motion | `edits.runOperatorAtCursors()` | 逐 caret 推导目标、按 range 去重，再把所有范围 `normalizeCharRanges()`（重叠合并、相邻独立）后才生成寄存器内容与删除范围——重叠的 `dj` / `yG` 不会在寄存器里出现两次。寄存器按文档序以 `\n` 连接，全部 linewise 时标记 linewise；linewise yank 的落点保留原列 |
| `selections` 下的 `d/D/c/C/y/Y` | reducer 产出 `multi-cursor-operator`（不进入 operator-pending）→ `edits.runSelectionOperator()` | 非空 selection 直接取范围，空 selection 退化为 `x/s/y` 的单字符语义（`X` 的方向会传进来）；同样 normalize + 去重。已有 `pendingOperator` 时不再短路，避免 `>` 后按 `d` 绕过「第二个操作符非法」的守卫 |
| `x/s/r/~/X` | `vimEdits.ts` 按 kind 分派 | 有非空选区时作用于每个选区（`X` 对空 caret 向左取字符），否则作用于每个 caret；`insertPositionsAt()` 为 `i/a/I/A` 逐 selection 放 caret（`I/A` 按行去重），直接 `editor.setSelections` 而非 `setPosition`，避免 Normal 的 clamp 把行尾插入挤回上一字符。`u` / `Ctrl+R` 仍走 undo / redo |
| 删除执行 | `deleteTargets()` / `changeTargets()` | 前者 `pushUndoStop()` → `setSelections(rangesToSelections(...))` → `trigger('keyboard', 'deleteLeft', null)` →（非 `c`）`pushUndoStop()`。后者供 `c` 使用：范围与「空目标处的 caret」一起交给 Monaco，范围为空时也进入 Insert。复用 Monaco 对每个非空 selection 生成独立 ReplaceCommand 的行为；删除与 `d` 命令各成一个 undo 组，`c` 之后输入的文本由 Monaco 的 typing operation 另起一步（与单光标 `cw` 一致，不是本功能引入的差异） |
| Esc | reducer 的 Normal 空闲分支 | 有待定前缀/计数/operator 时先取消；否则多 caret / 多选区发 `multi-cursor-collapse` 收拢到主 caret。单个非空鼠标选区保持常规空闲 Esc（清搜索高亮 / 交焦点）。Insert 的 Esc 走既有 `exitInsert()` |
| Insert | `InsertRecording.multi` | 输入完全交给 Monaco；多光标 Insert 不记录 `.`、不统计 typed text（`changeFor` 在真正的多光标下返回 null） |
| 首版不支持 | `multiCursorRefusal()` | `p` / `J` / `.` / search / linewise / text object / surround / Visual 系列，以及会只移动主光标的 `H/M/L` / `zt/zz/zb` / `[z/]z` 在多光标下拒绝并经 `onUnsupportedKey` 提示；只读检查先于拒绝。`y` 与 motion 不禁 |

`vim.multiCursor.ctrlD`（默认 `scroll`）为 `Ctrl+D` 提供显式 opt-in：`vimModeService.getEffectiveKeymap('editor')` 在值为 `addNext` 时把 `VIM_CTRL_D_ADD_NEXT_ENTRY` 加入基础表，合并后再检查 `ctrl+d`：若用户映射或其他内置条目也占用该键，则过滤掉 opt-in（`respectUserCtrlD`）。用户按 id 覆盖 `editor.multiCursor.addNext` 时仍从内置条目继承 `command` / `surfaces` / `when`。默认不抢半页下滚——这是 VSCodeVim 长期未解的冲突，`gb` 是推荐的等价主键。

后续阶段（未实现）：linewise 多光标、多选区 Visual、多光标 `.` / `p` / text object / surround、`gb` 的 core remap、每 cursor 独立期望列、状态栏光标计数。

### 编辑器滚动命令（`vimViewport.ts` / `vimEditorController`）

三个命令在 `VimCommand` 里是独立成员，不复用 `VimMotion`，因此 `vimMotions.ts` / `vimOperators.ts` 的穷举 switch 与 operator 语义不受影响：

| 命令 | 键 | Monaco 参数 | 语义 |
| --- | --- | --- | --- |
| `scroll-viewport` | `Ctrl+E` / `Ctrl+Y`（可带计数） | `editorScroll`：`{ to, by: 'wrappedLine', value: count, revealCursor: true, select: false }` | 按屏幕行滚动；`wrappedLine` 对齐 Vim 的屏幕行语义，`revealCursor` 负责光标被顶出视口时跟随 |
| `reveal-line` | `zt` / `zz` / `zb` | `center` 用 `revealLine`；`top`/`bottom` 用 `setScrollTop`（见下） | 目标行 `target` 默认光标行；**带计数时 count 是目标行号，并把光标移到该行（保持列）**；不带计数时光标不动 |
| `goto-viewport-line` | `H` / `M` / `L`（`H`/`L` 可带计数） | 控制器内 `setPosition`，不 reveal | 从 `getVisibleRanges()` 展开可见行序列：`H = 第 count 个可见行`、`L = 倒数第 count 个`、`M = 中间一个（忽略 count，同 Vim）`；列取首个非空白字符。直接调 `editor.setPosition` 而非会 reveal 的包装，避免二次滚动 |

普通移动（`j/k`、`w/b`、`gg/G`…）由 `moveCursor` / `renderVisual` 调 `editor.revealPosition`（Monaco `Simple`）：目标在视口内时视口不动，越界时只滚刚好容纳光标的最小距离，对齐 Vim `scrolloff=0` 的贴边滚动。不要换回 `revealPositionInCenterIfOutsideViewport`——那会在光标每次越界时把视图居中跳半屏；后者只保留给 flash 跨分屏落地这类显式跳转。Simple reveal 与 `zt/zb` 一样叠加粘性滚动的 padding（见下），开着粘性滚动时提前约 5 行开始逐行滚；要严格贴边可关 `editor.stickyScroll.enabled`。

`zt` / `zb` **不能**直接用 `revealLine` 的 `top` / `bottom`：Monaco 会在目标侧叠加 `cursorSurroundingLines` 与粘性滚动（`stickyScroll.maxLineCount`，默认 5）的 padding（`viewLines.js` 的 `_computeScrollTopToRevealRange`），目标行距边缘 5 行。改用 `setScrollTop(editor.getTopForLineNumber(target) - stickyScrollHeight)` / `setScrollTop(editor.getBottomForLineNumber(target) - editor.getLayoutInfo().height)`；`center` 不受该 padding 影响，仍走 `revealLine`（`lineNumber` 0-based）。

粘性滚动默认开启（`editor.stickyScroll.enabled`），它是不透明 overlay，`getVisibleRanges()` 仍会算上被盖住的行。控制器通过 `getContribution('store.contrib.stickyScrollController').stickyScrollWidgetHeight` 取实际高度：`zt` 从 `scrollTop` 里减掉它，`H`/`M` 的可见行索引起点也跳过这些行。`H/M/L` 遍历可见 ranges 而不是直接做 `first + count` 算术，折叠造成的空洞不会成为目标行。

移动类 motion（`j/k`、`Enter`、`w/b/e`、`gg/G`、`{/}`、翻页）按**可见逻辑行**计数：`j/k` 保持 Vim 的 buffer-line 语义，闭合折叠只占起始行，控制器从 `getContribution('editor.contrib.folding').foldingModel` 的 `getAllRegionsAtLine()` 取 `(start, end]` 隐藏区，落点隐藏时吸附到折叠起始行（向前且从起始行出发时取 `end+1`），因此不会触发 Monaco 200ms 的自动展开。搜索、`%`、undo 不在吸附范围内——它们本就属于 Vim 默认 `'foldopen'` 的展开场景。

`gj` / `gk` 才按软换行后的**显示行**计数（Vim 的 display-line motion），支持 count、Normal / Visual / operator-pending。几何只用公开 API：`getLayoutInfo().wrappingColumn > 0` 判定 wrap 开启，`editor.getTopForPosition(line, column)` 返回该列所在显示行的顶部，`createScreenOps` 在行内按列二分找段边界；布局未就绪（方法缺失、返回 -1 / 非有限值）时退回 `j/k` 的逻辑行路径。闭合折叠整体算**一个**显示行，折叠头自身的软换行也按一行计（与 Vim 及 `advanceVisibleLines` 一致；Monaco 实际渲染仍可能展开头行）。行内没有下一段时跨到下一可见逻辑行的第一段（向上则进入上一行的最后一段）。期望屏幕列按段内**字符偏移**记忆：跨短显示段被 clamp 后，下一次 `gj/gk` 仍回到原偏移（`desiredDisplayOffset`）；tabs / 全角 / `wrappingIndent` 下与 Vim 的视觉列可能有轻微偏差，段边界本身由 Monaco 几何决定。wrap 关闭时 `gj/gk` 完全等同 `j/k`，operator 语义为 linewise；wrap 开启时是 characterwise exclusive（`dgj` 可被 o_v 规则提升为 linewise），寄存器类型与 Vim 一致。Visual 的 `v$` sticky eol 只在光标真的落在模型行尾时才把换行纳入选区，避免显示行移动把长行中间的换行算进去。

待定 operator 时按 `H/M/L/z` 会取消 operator 并吞键（`dH`、`dz*` 等组合明确不支持）。自动换行下 `H/M/L` 与 `zt/zb` 按逻辑行近似；`Ctrl+E/Y` 用 `wrappedLine` 不受影响。

### 编辑器折叠命令

`z` 前缀下的折叠开关直接映射 Monaco 编辑器动作；`[z` / `]z` 因 Monaco 没有「跳到折叠结尾」命令而由控制器自算：

| 命令 | 键 | Monaco 参数 | 语义 |
| --- | --- | --- | --- |
| `editor-command` | `zc` / `zC` / `zo` / `zO` / `za` / `zA` / `zM` / `zR` / `zj` / `zk` | `editor.fold` / `editor.foldRecursively` / `editor.unfold` / `editor.unfoldRecursively` / `editor.toggleFold` / `editor.toggleFoldRecursively` / `editor.foldAll` / `editor.unfoldAll` / `editor.gotoNextFold` / `editor.gotoPreviousFold` | 编辑器动作经 `editor.trigger` 执行 |
| `fold-goto` | `[z`（start） / `]z`（end） | 控制器内 `setPosition` | 从 `getAllRegionsAtLine()` 的「最内层 → 最外层」中取第一个该边不等于当前行的折叠，跳到它的起始/结尾行，列取首个非空白字符。**只对打开的折叠生效**（关闭折叠的内部不可见），因此不会触发 Monaco 200ms 的自动展开 |

`<leader>z` 是 `editor.gotoParentFold` 的可发现别名（Monaco 原生命令，列是第 1 列）；`[z` / `]z` 严格按 Vim 语义移到第一个非空白列。`zm` / `zr` 未实现：Monaco 只有绝对层级 `editor.foldLevel1`~`7`，与 Vim 相对增减的 foldlevel 语义不一致。

### Output 面板（受限 surface）

`LogOutputView` 以 `kind: 'editor'`、`defaultMode: 'normal'` 注册，surfaceKey 为 `editor:${viewId ?? 'output'}`，`actions.handleStroke` 转发给 `outputVimController`。它与文件编辑器**共用 reducer**、只投影可执行子集：

- 只支持滚动类命令（`j/k`、`gj/gk`、`Ctrl+E/Y`、`Ctrl+D/U`、`Ctrl+F/B`、`gg/G`）与 `m`（优先打开宿主工作台菜单，未挂载时回退 Monaco 原生菜单），不会产生编辑 / 搜索 / Insert 命令；`v` / `V` / `Ctrl+V` 被吞掉并把共享 reducer 的状态拉回 Normal（只读缓冲区没有 Visual），不会再留下隐藏的 Visual 状态；未映射的可打印键吞掉，`Esc`（含 `Ctrl+[`）、方向键、`PageUp/PageDown` 仍交给 Monaco（查找框已打开时的 `Esc` 必须能关自己）。Normal 下 `Ctrl+F` 是整页下滚，不能用来打开查找框。
- 起了 operator 或除 `g` 外的前缀（`d`、`z`、`f` 等）会被立即丢弃，避免等待一个本 surface 永远不会执行的键。
- 翻页走 Monaco `editorScroll` 的 `by: 'halfPage' | 'page'`，按**视觉行**计量；Output 强制 `wordWrap: 'on'`，若用可见逻辑行数会把一条折成 20 行的日志算成 1 行。
- `gj/gk` 触发 Monaco `cursorMove`（`by: 'wrappedLine'`、`noHistory: true`），按视觉行移动并由 Monaco 保持期望列；它不调用 `onViewportScroll`——光标移动仍在跟随输出，只有 `Ctrl+E/Y` 这种纯视口滚动才需要释放 follow-tail。
- `Ctrl+E/Y` 不移动光标，因此控制器通过 `onViewportScroll` 回调让视图关闭 follow-tail（`setAutoScroll(false)`）；否则下一条日志 append 会把视口拽回底部。
- 控制器只跟踪 `onDidFocusEditorText/onDidBlurEditorText` 与 IME 守卫，blur 时重置计数；不写 `editorTextFocus`，避免 dirty-diff / inline completion 等命令误判。
- `Ctrl+E/Y` 与文件编辑器一样通过 window capture 的 Vim 分发消费，早于 `useGlobalKeybindingHandler` 的 document capture 安全网；后者只在 `vimNormalMode && editorTextFocus` 时兜底，Output 不满足该条件也无需满足。

### Session 输入框（prompt）

AI session 的输入框（`PromptMonacoEditor`）是内嵌 Monaco，直接接入编辑器内核：`attachVim` 的 `defaultMode` 取自 `vim.prompt.defaultMode`（`normal` / `insert`，默认 `normal`），`idleEscapeCommand: 'workbench.action.agent.focusTimeline'`，surfaceKey 为 `prompt:<sessionId>`。普通输入框仍走 dispatcher 的 editable guard 透传，prompt 是唯一例外（`vim.surfaces.editor` 同时控制两者）。

- 起始模式由 `vim.prompt.defaultMode` 决定，每次挂载时读取：默认 `normal`，聚焦后按 `i` 进 Insert 才能打字；设为 `insert` 则聚焦即可打字。切换设置后重新打开 session 输入框生效（已有模式记忆的存活输入框不受影响）。
- Insert 下 `Enter` 提交、`Tab` / `ArrowUp` 开候选或历史，都是输入框已有的本地行为，Vim 不截。Normal 的 `Enter` 是 Vim 的 `enter` motion，不发送消息。
- 浮层打开期间 dispatcher 对 editor kind 放行（分发顺序第 7 步）：方向键 / `Tab` / `Enter` 归 suggestion 命令，`Esc` 先关浮层且模式不变，再按一次才退出 Insert。
- 空闲 Normal `Esc` 执行 `workbench.action.agent.focusTimeline`，从时间线按 `i` 可回到输入框（`vimAppKeymap` 已有）。
- 焦点键仍是 `acpPromptInputFocused`，不桥接 `editorTextFocus`（见 `docs/development/monaco-embedding.md`）；因此 `useGlobalKeybindingHandler` 的 `inVimNormalSurface` 显式把 prompt 的 Normal 算进去，否则 User 键位让行后会被文本输入守卫吞掉。
- 没有通用编辑器菜单（只有图片 / 引用 chip 的鼠标菜单），因此**不注入** `showContextMenu`：Normal / Visual 下 `m` 走 `onUnsupportedKey('m')` 提示，Insert 下 `m` 正常输入。

### 右键菜单（`m`）

`m` 在编辑器内核里是一个普通命令（`VimCommand` 的 `context-menu`）：键盘只决定「何时、锚在哪」，菜单本身由宿主提供。

- **宿主契约**：`IVimEditorControllerOptions.showContextMenu?(anchor: VimPosition): boolean`。controller 在 Normal 用主光标、Visual 用选区左上角（`visual-line` 固定第 1 列）调用；返回 `true` 表示已打开。未注入或返回 `false` 时走 `onUnsupportedKey('m')`，状态栏提示 `Unsupported: m`，不静默吞键。`m` 不进 `isRepeatableChange`，`.` 不重放，也不接受计数（`3m` 只开一次）。
- **FileEditor**：复用 `MenuId.EditorContext` 菜单（与鼠标右键同一份内容），除原有剪贴板 / 排序 / Show All Commands 外，还包含按语言 provider 动态显隐的符号导航（Definition / Declaration / TypeDefinition / Implementation / References 的 Go to / Peek / Open to the Side）、Rename Symbol、Format Document / Format Selection（只读时隐藏改内容项）。`computeEditorContextMenuAnchor(editor, scrollType, position?)` 的第三参把菜单锚到 Visual 左上角，不传时保持 Shift+F10 的光标锚点。菜单的 `editorHasSelection` / `contextTag` 从 `getSelections()` 聚合，块选择主选区为空时不会漏掉选择类菜单项。执行导航与 Monaco 镜像命令时第一参传 `EditorActionTarget`（`input / groupId / editor / model`），避免操作到 active group 的其它编辑器；扩展与普通命令仍传 resource URI。
- **Visual 生命周期**：打开菜单不退出 Visual。FileEditor 的 `EditorContextMenu` 在 `onClose` 后一个 microtask 调 `dropStaleVisual()`；controller 另在 `onDidChangeModelContent` 后一个 microtask 检查 Monaco 选区与内容版本是否仍等于渲染时的快照。复制 / 取消保持 Visual；菜单命令改了选区（Select All、Cut）或内容（Sort 等，即使 Monaco 跟踪出的选区不变）时清掉 Visual，`lastVisual` 保留供 `gv`。
- **菜单打开期间的子模式记忆**：菜单持有键盘时 active surface 不再是编辑器，`syncContextKeys()` 仍始终用自身 surfaceKey 写模式；`attachVim` 的 `onSubModeChange` 带显式 key 调 `setEditorSubMode(mode, key)`。`refreshIfActive` 只在编辑器活跃时刷新根 context key / 状态栏，所以后台清理不会污染菜单的模式显示，菜单关闭重新激活后也不会残留 `VISUAL`。
- **Diff / Swarm** 的 `m` 与 Shift+F10、鼠标右键共用 `attachDiffContextMenu` → `attachEditorContextMenu` 的入口，菜单内容来自 Monaco `IMenuService.getMenuActions(MenuId.EditorContext, ...)`，渲染为 workbench-ui `ListMenu`（注册 `menu` Vim surface，支持 `j/k/h/l/gg/G/p/Esc`）。Normal 模式锚在主光标，Visual 模式锚在选区左上角。实时修改侧的导航项走适配模式，改用工作台命令和用户键位并通过 `EditorActionTarget` 路由；快照侧隐藏导航项；Output / Merge / InlineDirtyDiff 保留 Monaco 原始导航项。关闭 `contextmenu` 时返回 `Unsupported`。宿主未挂载菜单适配器时回退 Monaco 原生菜单。
- **Output / Merge / InlineDirtyDiff**：同样通过 `attachEditorContextMenu` 把右键与 `m` / Shift+F10 接到 `ListMenu`；Output 的 `m` 先走 `outputVimController` 注入的 `showContextMenu`，菜单关闭后再次 `m` 正常。Diff、Output 等菜单命令若只改选区，Visual 状态在下一次按键时由 `dropStaleVisual()` 清理。
- **列表 / 菜单 / 浮层**：`list.contextMenu` 只绑定 `list`（含树）与编辑器标签栏（`tabs.contextMenu`）。`menu` / `overlay` 没有实现 `actions.contextMenu`，此前按 `m` 是静默 no-op，收窄 surfaces 后改为提示 `Unsupported: m`。终端 Normal 通过 `createTerminalSurfaceActions(controller, { contextMenu })` 打开终端自己的 Copy / Paste `ListMenu`（键盘打开时 `autoFocusFirst`），锚在终端左上角。

## User 让行与保留集

`VimDispatcher` 用 `buildKeyString(event)` 得到 keybindings.json 形态的键串，然后调用：

```ts
KeybindingsRegistry.hasBindingAtOrAbove(
  keyString,
  KeybindingWeight.User,
  contextKeyService,
)
```

该函数按首键做桶索引（热路径不扫全表），忽略 negated 条目，检查 `when` 与二段 chord；weight ≥ 1000（`User`）才让行。保留集来自 `vim.reservedKeys`：多字符 token 转小写、`<leader>` 先替换，编辑器与 surface 共用。默认保留 `escape`、`ctrl+[`、`i`、`a`、`:`、`/`、`?`、`<leader>`。让行只在**没有待定序列**时判断。

排查工具：

- `workbench.action.vim.showActiveKeymap`（**Vim：显示当前键位映射**）把当前 surface 的有效 keymap（标注 `[this surface]` / `[kinds]` / `(user override)`）、`vim.keymap` 的覆盖与解绑、**解析问题与编辑器内核编译问题**、保留集、被 User 遮蔽的键写入 Output 的 **Vim Keymap** 通道。
- `workbench.action.vim.showKeymapCheatSheet`（**Vim：显示键位速查表**，`<leader>?`）：QuickPick 列出每类 surface 的有效键位（已合并用户覆盖 / 解绑，当前 surface 排最前并标 `(current)`），编辑器部分另含内核键位说明（`vimKeyHelp.ts`，动态 `import` 以免拖慢首屏）。支持按键位 / 命令 id / `when` 过滤。

## 反馈：状态栏与 which-key

- 状态栏有三个条目，都由 `VimModeService` 管理：
  - `vim-mode`：图标 + 文字（`NORMAL` / `INSERT` / `VISUAL` / `V-LINE` / `V-BLOCK` / `TERMINAL`），点击切换 `vim.enabled`。受 `vim.showStatusBar` 控制。
  - `vim-feedback`（紧挨着，priority 低 1）：编辑器内核的待定键（`"a2d3`、`g`、`ci`，`formatPendingKeys`）优先，否则是工作台序列引擎的「计数 + 前缀」（`3gg`、`<Space>w`）；若有 `Unsupported: <key>`（吞掉了一个没有映射的键；**`reportUnsupportedKey` 不再自己格式化，由调用方传展示串**——dispatcher 用 `formatVimKeys(tokens)`，编辑器内核传原始键名）则先显示它，1.5s 后自动消失，同键连发按 100ms 节流。切换 active surface 时这些反馈一并清空。
  - `vim-yank`（priority 再低 1）：编辑器 / 终端 Normal / Chat 卡片完成一次 yank 后显示 `Yanked N lines · M chars · "a`（`vimYankFeedback.ts`），1.5s 后自动消失；重复 yank 重置计时器并替换内容，悬停 tooltip 展示最多 8 行 / 240 字符的预览（超出加 `…`）。受 `vim.showStatusBar` 与 `vim.yankFeedback`（默认开）控制；切换 active surface、关闭配置或 `dispose()` 时清空计时器与条目。行数是 range 覆盖的 buffer 行并集，字符数不含换行；空 charwise、黑洞寄存器 `"_` 与 `d` / `c` 不触发。
- **yank 范围高亮**：编辑器用 Monaco decoration 高亮刚复制的 ranges（320ms 后清除，CSS 300ms 淡出）；终端用 xterm decoration 静态高亮 300ms；Chat 卡片用 `CSS.highlights`（`acp-card-vim-yank`，300ms 后 delete，API 缺失时降级为仅摘要）。`vim.yankFeedback=false` 同时关闭摘要与高亮；`vim.showStatusBar=false` 只隐藏摘要，高亮仍生效。
- **which-key**：dispatcher 是多键提示的唯一调度者，工作台引擎与编辑器内核共用同一浮层、300ms 延迟（`WHICH_KEY_DELAY_MS`）与 `vim.whichKey` 开关。
  - 工作台引擎：前缀 pending 后调 `computeWhichKeyItems`（按有效键位 + `when` 过滤，列出下一键及其命令标题，只开新分支的显示 `+N`）。
  - 编辑器内核：每次 Normal / Visual / Insert 击键后由 surface 的 `getPendingHint()` 拉取 `computeVimPendingHint`（`vim/editor/vimPendingHints.ts`）。覆盖 `g` / `z` / `[` / `]`、操作符等待（`d`/`y`/`c`/`>`/`<`/`g~`…）、`i`/`a` 文本对象与 Visual `g`；等待字符参数（`f`/`r`/`"`）和纯计数不弹。候选标题与速查表同源（`describeVimKeyHelp`）；用户内核映射按 `(mode, 上下文)` 叠加在派生列表上（同显示键替换标题、新键追加，首个重复映射胜出，不修改 memo 的缓存数组）。
  - 一旦打开，之后每次前缀推进**立即**刷新（`<Space>` → `<Space>w`、`d` → `di` 不再等 300ms），且引擎序列**暂停超时**（除非有 deferred 匹配）——只有 `Esc`、新一击或焦点切换才结束。`vim.whichKey=false` 关闭。`VimWhichKey` 组件经 portal 渲染到活动窗口 document，纯展示。
  - **补全优先**：编辑器 surface 在 `show()` 时检查全局 `suggestWidgetVisible`，为真则暂不弹（状态栏 pending 保留）；退出 Insert 时 controller 主动 `hideSuggestWidget`，避免补全残留到 Normal 后再被浮层压住。
  - `vim.keymap` 同时影响工作台引擎与编辑器内核前缀的候选（编辑器内核侧经编译后的用户映射叠加）；`vim.leader` 若与 `g`/`z`/`[`/`]` 同键，引擎先截获，提示跟随引擎键位表。

## 上下文键

| key | 写入方 | 含义 |
| --- | --- | --- |
| `vimEnabled` | `IVimModeService` | 全局开关 |
| `vimMode` | `IVimModeService` | 活跃 surface 的 `normal` / `insert` / `''` |
| `vimNormalMode` | `IVimModeService` | 活跃 surface 是否处于普通 Normal（Visual 视为 Normal；终端 Normal 为 false，由 `vimTerminalNormalMode` 表示） |
| `vimVisualMode` | `IVimModeService` | 活跃编辑器是否处于任一 Visual 子模式 |
| `vimSurface` | `IVimModeService` | 活跃 surface 的 kind |
| `vimSurfaceId` | `IVimModeService` | 活跃 surface 的 id（用于 `when`） |
| `vimTerminalNormalMode` | `IVimModeService` | 活跃终端是否 Normal |
| `vimSearchFocused` | 编辑器搜索控制器 | 编辑器 Vim 搜索框聚焦，Find 家族快捷键据此让行 |
| `webviewFocus` | `FocusContextKeyContribution` | 焦点在 iframe / webview 标记内（与 dispatcher 共用 `isWebviewElement`） |

这些 key 在 `ContextKeyContribution` 预建、在 `knownContextKeys.ts` 登记，供 Keyboard Shortcuts 编辑器补全。`vimNormalMode` 同时是全局分发器 paging 安全网的放行条件。被 `vim.surfaces.*` 关掉的 surface 视同不存在，其模式不会泄漏进这些 key。

## 模式记忆与 surfaceKey 约定

`IVimModeService` 用 `Map<surfaceKey, mode>` 保存**内存态**模式；`getMode(key, defaultMode)` 在无记录时返回默认值，`setMode` 触发 `onDidChangeMode` 并刷新活跃 surface 的 context key / 状态栏，`forgetSurface` 删除记录。编辑器的 Visual 子模式单独存（`setEditorSubMode`），换粗粒度模式时自动丢弃。焦点切换时 `useVimDispatcher` 调 `dispatcher.resetAll(doc)`：清掉待定计时器、状态栏 pending 与 which-key，并把该文档所有 surface 的序列引擎归零，避免 `5` 或未完成的 leader 从列表带进编辑器。

约定：

| surface | surfaceKey |
| --- | --- |
| 编辑器 | `editor:${groupId ?? 0}:${inputId}`（`editorVimSurfaceKey`）；同一文件两个分屏互不影响，关闭输入时 forget |
| 空白编辑区（Welcome 回退） | `editorArea:${groupId}`（`editorAreaSurfaceKey`）；`useEditorAreaVim` 挂在 `editor-group-body`，仅该组没有 active editor 时启用；复用 `vim.surfaces.editor` 开关 |
| Agent 输入框（prompt） | `prompt:${sessionId}`（`promptVimSurfaceKey`）；`kind: 'editor'`、默认取 `vim.prompt.defaultMode`（出厂 `normal`），卸载时 forget（重新打开按该默认值开始）；同 session 的两个分屏共享模式记忆 |
| 终端 | `terminal:${terminalId}`；默认 `insert`，终端在 panel / editor 间移动不重建键 |
| 筛选型 Quick Pick | `quickPick:${sessionId}`（`QuickInputService.currentSessionId`，每次打开自增）；`kind: 'quickPick'`，`insert`=FILTER、`normal`=BROWSE，起始模式由 `vim.quickPick.startMode` 决定（`last` 取 `_lastMode` 内存记忆），关闭即 forget |
| 列表 / 树 / 图谱 | `list:${viewId}`；无 id 时 `list:auto:<n>` |
| Monaco 引用 peek 树 | `list:peek-tree`（每文档一个，元素按焦点动态解析） |
| AI 聊天时间线 | `chat:${sessionId}`（`kind: 'list'`；`f` / `F` 走 per-surface 键位） |
| Markdown 预览 / 文档中心 / Trigger 报告 / 发行说明 / 扩展详情 README | `reader:auto:<n>` |
| 菜单 | `menu:auto:<n>`（菜单短暂，通常无需记忆） |
| 浮层 | `overlay:${id}`，如 `overlay:notifications` |
| 编辑器标签栏 | `tabs:${groupId}` |
| ActivityBar | `activityBar` |
| 视图容器标题 | `viewContainerTabs:${location}` |

## 终端 Normal Mode

终端不是列表：它有真实文本，所以终端 Normal 复用**编辑器 Vim 纯内核**（`reduceVimKey`、`VIM_MOTIONS`、`VIM_TEXT_OBJECTS`、`visualOperatorRange`、registers），与 `workbench/agents/cardVim/` 同构。

- **文本模型**：`terminalTextModel.ts` 把 `term.buffer.active` 投影成只读 `VimTextModel`。行 = xterm 物理 buffer 行（wrapped 拆开），列 = 行内字符串索引；`cellForColumn` / `columnForCell` 负责字符串索引 ↔ cell 列（宽字符占 2 cell、spacer 归前一字符），鼠标点击与 overlay 都走这套映射。
- **controller**：`TerminalNormalModeController`（`terminalNormalMode.ts`）持有 `VimState` + 虚拟光标 + Visual 选区，注册到 `terminalNormalModeRegistry`；命令按「当前 DOM 焦点所在的终端」找到它。
- **dispatcher 路由**：`vimDispatcher` 对 `kind: 'terminal'` 的 Normal 与编辑器同等对待——leader、进行中的序列、`Ctrl+O/I` 等修饰键和弦走共享序列引擎，其余裸键交给 `surface.actions.handleStroke`（即内核）。`vimAppKeymap.ts` **不再有终端裸键条目**（旧的 `TERMINAL_ENTRIES` 已删除），否则 `yj` 之类会被 `j` 的映射截胡。
- **白名单**：motion（`h/j/k/l/w/b/e/0/^/$/gg/G/f/t/;/,`、`H/M/L`、`{}`）、`Ctrl+E/Y` 纯视口滚动、`Ctrl+D/U/F/B` 翻页、`zt/zz/zb`、`y` + motion/text object、Visual `v`/`V`/`o`/`gv`/`y`、`/ ? n N * #`、`m`、`i/a/q`（退出）；写命令（`d/c/p/u/x/J/r/.`、surround 等）一律 `reportUnsupportedKey`，不碰 shell。
- **进入**：`Esc` / `Ctrl+[` 智能进入——普通 buffer 进入 Normal，alternate screen（vim/less/tmux）Esc 原样透传；策略由 `vim.terminal.escapeToNormal`（`auto` | `always` | `double` | `off`，默认 `auto`）控制。`workbench.action.terminal.enterNormalMode`（`ctrl+shift+\`，`when: 'terminalFocus'`）始终可用。
- **光标与选区**：`terminalVimOverlay.ts` 用 xterm `registerMarker` + `registerDecoration` 只画块状光标和 Visual 选区（跨行逐行装饰），Normal 下不绘制整行背景带；marker 偏移按 `line - (baseY + cursorY)` 换算。`registerDecoration` 是 xterm 的 proposed API，`TerminalXtermService` 构造 Terminal 时必须开 `allowProposedApi`。主题、`term.onResize`（reflow 改变列数与换行）与配置开关都会触发 `refresh()` 重画并 clamp 光标。已知边界：scrollback 满后顶部行被回收且用户未跟随输出时，虚拟光标按行号保留，可能相对内容偏移一行；跟随输出（光标在末行且视口贴底）不受影响。
- **yank**：`y`（`yy`、`yw`、`y$`、`yiw`、`yap`、Visual `y`）写 Vim register，并**始终**写系统剪贴板（终端没有其它粘贴面，不受 `vim.useSystemClipboard` 影响）；结束后留在 Normal。鼠标选区下 `y` 直接复制选区；带 count 时走 operator-pending，不触发该快捷路径。复制成功后报 `vim-yank` 摘要，`overlay.flashYank` 用 xterm decoration 静态高亮拷贝范围 300ms（下一次 `render()` / `clear()` 提前清除）；鼠标选区复制只报摘要，不保留高亮。
- **搜索**：`@xterm/addon-search` + `TerminalSearchWidget`（终端右上角浮层，真实 `<input>`）。`/ ?` 打开、实时预览、`Enter` 接受、`Esc` 取消回原位；`n/N` 从虚拟光标之后继续，`* #` 用与编辑器内核一致的 keyword 类（`findVimWordAtCursor`）搜**整词**（addon 的 `wholeWord`）。addon 只认真实选区，零长度 `select()` 会让它从头搜索，`find()` 因此种 1-cell 选区并先 `clearDecorations()` 清缓存，保证每次从传入 origin 起步。关闭搜索框会 `clearSearch()`（装饰 + 缓存 + 原生选区），否则输出写入时 addon 会重新选中旧匹配、污染 Normal 的鼠标选区语义。搜索框聚焦时 `isVimTextInputFocused` 让 dispatcher 让行，`syncInputMethod` 跳过英文锁（`isSearchFocused()`）；输入框失焦即取消搜索，避免 `isSearchFocused` 仍为真而按键已落进 xterm。
- **状态栏**：`terminal-normal` 显示 `NORMAL`（不再是 `TERMINAL`），Visual 子模式显示 `VISUAL` / `V-LINE`；`vimVisualMode` 对终端同样为真。`vimModeService.setSurfaceSubMode` 只写子模式，不动粗粒度 `terminal-normal`。
- **退出**：`i` / `a` / `q` 回 shell；存在 Visual 或鼠标选区时第一次只清选区并保持 Normal。`dispose()` 只是 detach（面板 ↔ 编辑器区 reparent）：释放输入法、清选区并把子模式归位 normal，但保留已记住的 Normal 模式，重新挂载后焦点仍在则继续持有英文；模式记忆只在终端进程移除时 `forgetSurface`。
- **Esc double 策略**：`TerminalInstance` 订阅 `term.onKey`，把非 Esc 按键传给 `noteInsertKey()` 重置计时——`double` 只认**连续**两次 Esc（中间打到 shell 的键会打断配对）。

## 输入法

Normal 下切英文是**应用级共享**状态（main 所有窗口共享一份「保存的输入法」与期望状态），所以所有请求都收口到 `vimInputMethod.ts`，且采用 **owner 模型**：

```ts
requestInputMethod(owner, service, desired) // 'english' | 'native'
reassertInputMethod(owner, service)         // 持有英文时突破去重再次确认英文
suspendInputMethod(owner, service)          // 为 Vim 自有的文本输入临时释放英文锁（保留 restore 目标）
releaseInputMethod(owner, service)          // 仅当 owner 正持有英文时才归还
borrowInputMethod(owner, service)           // Quick Pick 借用英文：先持有再 suspend
returnInputMethod(owner, service)           // 最后一个 borrower 归还打开前的状态
acquireEnglishOverride(owner, service)      // Quick Pick browse：快照基础状态后临时强制英文
releaseEnglishOverride(owner, service)      // 撤销覆盖，按快照恢复基础状态（不碰借用会话）
```

- `english` 会把窗口级所有权交给调用方（后到者替换前任持有者）；`native` 只有在「调用方持有英文」或「无人持有」时才生效，所以从没切过英文的 surface 无法撤销别人的切换。
- 只在 `english` ↔ `native` 迁移时发 IPC，调用串行化（快速 `Esc` → `i` 不会乱序）；`switchToEnglish` 失败会退回 `native` 状态，下次击键重试。
- **临时英文覆盖**（`acquireEnglishOverride` / `releaseEnglishOverride`）：用于在基础 owner 策略之上临时强制英文（Quick Pick browse），不直接改写 `englishOwner` 语义之外的借用 / 挂起会话。`acquire` 以 owner 为键快照当前 `{ state, owner, suspender, preserveUserChoice }`（同 owner 重复调用幂等，不同 owner 可嵌套），再 `requestInputMethod(owner, service, 'english')` 取得英文锁。`release` 删除快照后按快照恢复：快照为别人的 `suspended`（带 suspender）时恢复 renderer 的挂起字段（`englishOwner = null`、`suspendedBy = suspender`、原 `preserveUserChoice`）并串行补发 `service.suspend()` / `suspend({ preserveUserChoice: true })`，把 main 从英文交回挂起（成功守卫只看当前是否仍为 `suspended`，因此同 tick 内借用归还把挂起交还 terminal / flash 后仍会送达并保留策略）；快照是别的 owner 持英文时把所有权交还该 owner（状态未变则无额外 IPC / 切换）；其余（无英文 / 无挂起）回退 `native`。失败时降级 `native` 并排队 `restore`。覆盖不触碰 `borrowSession` / `borrowers`；`resetVimInputMethodForTests()` 同时清空覆盖表。
- **锁定期间外部切走自动拉回**：主进程 `VimInputMethodMainService.trackWindow` 在主窗口与辅助窗口上监听 `WM_INPUTLANGCHANGE`（`0x0051`）；`englishHeld` 为真且窗口聚焦时，`Win+Space` / `Alt+Shift` / 语言栏切走输入法会立即重发切回英文（500ms 窗口内最多重试 3 次以防外部工具死循环互抢）；切回前把用户手选的布局记入 `saved`，Insert 恢复的就是它。切换 / 恢复的目标一律取当前前台窗口（仅信任本进程的窗口，否则回退到上次操作的窗口），`saved` 里的 hwnd 已失效或指向旧窗口时重定向到正在使用的窗口；恢复失败不清 `saved`，下次再试。对于不触发 `WM_INPUTLANGCHANGE` 的同布局中英切换，`VimImeCoordinator` 观察裸 `Shift` 点按释放调 `reassertInputMethod`，编辑器 controller 另在 Normal / Visual 下监听 `onDidCompositionStart` / `onDidCompositionEnd` 撤销意外上屏文本、恢复选区并重申英文。
- **flash pattern 框挂起英文锁**（`vim.flash.englishInputMethod`，默认开，属于 `vim.autoSwitchInputMethod` 的子行为）：`s` / 操作符后 `r` 的 pattern 框是 Normal 下的真实 `<input>`，聚焦时 Monaco 文本区失焦。若不处理，`syncInputMethod` 的失焦分支会 `release` → main `restore()` 把进入 Normal 前的输入法（常为中文）切进框里；关闭框回到 Normal 后 `switchToEnglish()` 又会把框内手选的布局写进 `saved`，下次 `s` 继续中文。现在失焦且 `flash.inputFocused()` 时改调 `suspendInputMethod`：renderer 状态 `english → suspended` 并让出 owner；main 的 `suspend()` 尽力重申英文后置 `suspended`、清 `englishHeld` / `activeHwnd`，**保留 `saved`**；框内可手动切 IME，`reassertInputMethod` 在 suspended 下是 no-op。焦点回到 Normal 时 `requestInputMethod('english')` 走 resume——`switchToEnglish()` 见 `suspended` 调 `reassertEnglish(api, false)`，只重申英文、不把框内选择写回 `saved`。框被点走（prompt 失焦取消、未把焦点还给编辑器）时 `flashSession` 的 `onDismiss` 让 controller `releaseInputMethod` 归还，编辑器销毁同理；`suspend` IPC 失败且状态仍是 suspended 时回退 native 并补发 `restore()`。关闭该设置恢复旧行为（失焦即 `restore`）；修改只影响之后打开的框。
- **终端聚焦一次性切换**（`terminal.integrated.autoSwitchInputMethodOnFocus`，默认**关闭**，仅 Windows，与 `vim.autoSwitchInputMethod` 独立）：终端 Insert 模式下每次聚焦（打开面板 / 点进终端 / Alt+Tab 回来）由 `TerminalNormalModeController` 的 `_focusSwitchArmed` / `_focusSwitchApplied` 驱动。应用时依次调用 `requestInputMethod('english')` + `suspendInputMethod(..., { preserveUserChoice: true })`——**不能只调 `switchToEnglish()`**，否则会持续持有并把用户手切的布局拉回。`suspend` 让出 owner 但保留 restore 目标，因此用户可以手动切回中文；同一焦点内的普通 `syncInputMethod()` 在 `applied` 后直接返回，不重复请求也不 release。搜索框聚焦时 `isSearchFocused()` 让分支走 release，关闭搜索后重新武装并切一次。进入 Normal 会清掉 armed/applied；退出 Normal（`i` / `a` / `q`）会在 `setMode(insert)` **之前**重新武装，让 `setMode` 同步触发的 `syncInputMethod()` 再执行一次 `requestInputMethod('english') + suspendInputMethod(..., { preserveUserChoice: true })`（不锁定；只受本设置控制，`vim.autoSwitchInputMethod` 只决定 Normal 期间是否持有英文，不参与这次一次性切换）。re-arm 必须早于 `setMode`，否则 mode 订阅会先走 release/restore。失焦 / detach 才 release。
- **`preserveUserChoice` 条件恢复**（主进程判定）：策略随 `suspend(options)` 记入 `VimInputMethodSharedState`（`suspendedPreserveUserChoice`），延迟回放的 `applyDesired` 也保留各窗口最近一次 `suspend` 策略，因此 renderer 的 release、blur 的 `doRestore(true)`、`applyDesired` 回放、其它 owner 的 native 请求共用同一套判定。挂起期间 `WM_INPUTLANGCHANGE` 观察到非强制英文布局会置 `manualChangeWhileSuspended` 并记下手选的 `manualLayoutHkl`（覆盖切走又切回；layout 模式下 `PostMessageW` 异步未生效用带时间窗的 `englishSwitchPending` 防止误判为手选，过期后不再信任；用户手切后迟到的英文请求会在恢复时被手选布局压回）。`doRestore` 遇到 `preserveUserChoice` 时先检查 OS 当前状态是否仍是强制英文：layout 看 `GetKeyboardLayout` 是否仍为 en-US；conversion 看当前布局是否等于 `saved.layoutHkl` 且 `ImmGetConversionStatus` 的 `IME_CMODE_NATIVE` 位为 0。若用户已手切（标记为真或当前已非强制英文且无 pending 切换）则跳过恢复并清掉 `saved` / 策略 / 标记，保留用户选择；未变化则照常恢复；读取 OS 状态失败时保守恢复。重新持有英文（进入 Normal / Quick Pick 接管）若结束了手切过的 `preserveUserChoice` 挂起，会把手选布局采纳为新的 `saved`（手选最终是英文则清空 `saved`）；`doSuspend` 在 `saved` 为空时（首次切换失败或延迟回放）也会记录当前输入法作为恢复基线，同一挂起会话重复回放不会重置手选跟踪或把布局拉回英文。Normal 锁定路径、flash 框与 Quick Pick 默认仍为无条件恢复；Quick Pick 借用接管已有挂起时原样保留该策略。conversion 模式下同布局内 `Shift` 切走又切回不触发 `WM_INPUTLANGCHANGE`，只能按恢复时最终状态判断。
- owner 是任意对象（controller / coordinator 实例本身），测试里用 `resetVimInputMethodForTests()` 清理模块级状态。
- **Quick Pick 借用与 browse 强制英文**：筛选型 picker（`type: 'pick'`，含路径输入）由 `QuickInputImeContribution` **唯一**负责（`VimImeCoordinator` 不接管 `quickPick`），统一维护无 picker / filter / browse 三态：
  - **基础借用**：picker 打开（`state.type === 'pick'`）且 `quickInput.autoSwitchInputMethod !== false`（默认开，仅 Windows）时 `borrowInputMethod`：先确保英文，再 `suspend` 释放锁，可按 Shift 手切中文，Vim 的 reassert 不拉回；若打开前已有别的 surface 处于 suspended（flash 框 / 终端 Insert 一次性切英文），借用会**接管这次挂起**并原样保留其 `preserveUserChoice`，原 surface 的失焦 release 不会在 picker 打开期间恢复中文。`type: 'input'` 自由文本不参与；未纳入双态的 picker（`quickNavigate`、未声明 `itemNavigation` 的 `filterExternally` picker 等）沿用原借用行为、不进入 browse。
  - **browse 覆盖**：`IQuickPickVimService.isBrowsing()` 且窗口聚焦时叠加 `acquireEnglishOverride`，即使 `quickInput.autoSwitchInputMethod` 关闭或 filter 中手切过中文也强制英文。`vim.quickPick.startMode` 为 `browse` 或 `last` 命中 browse 时，会话建立即 `isBrowsing()` 为真，打开时立即叠加覆盖。覆盖期间基础借用的建立 / 归还（含设置开关变化）推迟到覆盖撤下之后，不在 browse 中 suspend / 抢回英文。
  - **退出 browse 回 filter**：只 `releaseEnglishOverride`，回到基础借用策略——仍应借用则维持借用 / 挂起，不强制英文、不恢复到打开前；若此时设置为关或 picker 已不在 pick 状态，再按基础层归还借用。
  - **窗口失焦 / 回焦**：失焦时释放 browse 覆盖，面板模式仍是 browse；回焦且仍 browse 时重新取得。
  - **关闭 picker（任意模式）**：先 `releaseEnglishOverride` 再 `returnInputMethod`；打开前有 Vim owner 就归还英文，否则恢复打开前输入法，或把挂起交还给原 suspended surface（原 `preserveUserChoice` 保留；同 tick 内覆盖释放的 `suspend` 与归还合并，最终按打开前状态恢复）。dispose 同理。设置 `quickInput.autoSwitchInputMethod`（默认开，仅 Windows）只控制 filter 基础借用，browse 覆盖不受其关闭影响。
- **多窗口仲裁**：`VimInputMethodSharedState` 共享 `saved/englishHeld/suspended/activeHwnd`、每个窗口服务的 `desired`、`focusedOwner` 和串行链。只有聚焦窗口应用 desired，后台窗口只登记；`trackWindow` 的 focus/blur 负责在窗口切换时重新应用。应用整体失焦时恢复用户基线但**保留 `saved`**，否则挂起中的 surface 回焦后会丢失要恢复的输入法。这样 A 窗口留下的英文不会粘住期望中文的 B，A 的中文也不会污染期望英文的 B。

三方各管各的：

| 谁 | 管什么 |
| --- | --- |
| 编辑器 controller | 文本聚焦且非 Insert → english；Insert / 关闭 → native；**没有文本焦点的编辑器从不 request**，只在 `syncInputMethod` 里 `release`，所以后台分屏 / 后台编辑器响应配置变化或被销毁时不会把焦点编辑器的英文抢回中文。flash pattern 框打开且 `vim.flash.englishInputMethod` 开启时，失焦分支改为 `suspend`（见上） |
| 终端 controller | `terminal-normal` 且有焦点 → english；退出 Normal（`i` / `a` / `q`）重新执行一次性 english + suspend（不锁定，带 `preserveUserChoice`），失焦 / detach → release；Insert 聚焦时一次性 english + suspend（同一 Insert 会话内不重复）；reparent 后重新挂载若焦点仍在则继续持有 / 重新切一次 |
| `QuickInputImeContribution` | 筛选型 Quick Pick（`type: 'pick'`）：按 `quickInput.autoSwitchInputMethod` 做基础英文借用（可手切中文）；Vim browse 时在借用之上叠加 `acquireEnglishOverride` 强制英文（仅窗口聚焦；失焦释放、回焦重取），退出 browse 只撤覆盖，关闭 picker 先释放覆盖再归还借用；`type: 'input'` 不参与。 |
| `VimImeCoordinator` | 其余 surface（列表 / 树 / 菜单 / 标签栏，以及声明 `coordinatorManagesInputMethod` 的 Output 面板）：活跃且 Normal → english，离开后只归还**自己拿过的**；内部文本输入（Output 查找框）聚焦时让回 native；跟踪所有工作台 document（主窗口 + 辅助窗口）的焦点，全部失焦时释放（Alt+Tab 到别的应用不带着英文走），回焦时重新声明。**`quickPick` 一律不接管**：`_desired()` 返回 `native`，焦点移入 quickPick 时释放自己先前的英文 hold，且不会释放 / 争抢外部（Quick Pick 覆盖）持有的英文 |

协调器看到终端 surface、以及注册时没有声明 `coordinatorManagesInputMethod` 的编辑器 surface 一律 `leave`（不插手），`quickPick` 同样 leave / native（由 `QuickInputImeContribution` 唯一负责），避免与它们各自的 controller / contribution 抢。声明了该标记的 editor surface（Output 面板）没有自己的 IME controller，由协调器按普通 Normal surface 管理；`IVimSurfaceRegistration.coordinatorManagesInputMethod` 同时上报到 `IVimActiveSurface`，两个上报点（dispatcher 每次击键、`useVimDispatcher` 焦点刷新）缺一不可。Chat 卡片不声明该标记：flash prompt 阶段必须保持英文标签键可用，coordinator 的 native 让回会恢复中文并让 `keyCode 229` 吞掉标签。

## 焦点位置与导航历史

`Ctrl+O` / `Ctrl+I` 在所有 surface 上都是 `goBack` / `goForward`，所以 view 焦点也进同一个 `IHistoryService` 栈，作为 `IHistoryViewEntry`（`kind: 'view'`，只有 `viewId`）与编辑器条目混排。

- **只在 `vim.enabled` 开启时记录**：`HistoryContribution` 订阅 `IFocusTrackerService.onDidFocusChange` 与精确 key `'vim.enabled'`；关闭时 `removeViewEntries()` 清掉两个栈里的 view 条目，非 Vim 行为与 VSCode 一致。开启期间 Alt+←/→、标题栏按钮、鼠标侧键走同一个栈（文本编辑器或对比编辑器中按住 Alt 的侧键改走下一处 / 上一处修改）。
- **哪些焦点算 view**：`services/history/historyLocation.ts` 的 `resolveHistoryLocation`。EditorArea（含辅助窗口）算编辑器；SideBar / Panel / SecondarySideBar 里带 `data-view-id` 且所在 Part 可见的算 view（过滤掉隐藏 Panel 里终端的瞬态焦点）；活动栏、状态栏、标题栏、quick input、菜单返回 undefined，保留上一次位置。
- **editor → view**：先 `_flushActiveEditor()` 落下失焦时的光标（同时取消待发的 debounce，否则它会压到 view 之上），再 `recordView`。**view → editor**：把编辑器当前位置 record 在 view 之上；Go Back / Go Forward 落地时这次 record 被目标的抑制窗口吞掉，forward 不受影响。
- **`recordView` 去重**：栈顶已是同一 view 时什么都不做（Ctrl+I 落地不清 forward）；否则删掉栈里旧的同 id 条目、合并因此相邻的同文件同行编辑器条目，再压栈并清 forward。所以在 view 和编辑器之间来回切换不会让栈增长。
- **提升**：在 view 里空格预览文件时焦点留在 view，预览的 record 压在 view 之上。`onWillNavigate` 先按 `document.activeElement` 现读位置（focus tracker 晚一个 task），若在 view 里就 `recordView` 把它提升到栈顶，否则 Ctrl+O 只会弹掉预览、落回当前 view。
- **count 在服务内部步进**：`goBack({ count, isStale })` 只 fire 一次 `onWillNavigate`，避免循环调用时每步都重新提升。`isStale`（`historyActions` 里用 `isViewAvailable` 判断 view 是否已注销或被 `when` 隐藏）为真的条目不消耗 count、直接丢弃；没有可落点时两个栈都不改。view 目标不设抑制窗口。
- **多窗口同文件副本**：带光标的位置条目记录 `IHistoryEntry.groupId`（`FileEditorRegistry.groupOf` 反查实际挂载组）；子阈值粘滞走 `updateCurrent(resource, selection, groupId)`，同组条目优先、无组条目补写组、已有其它组的停靠点不改写。`navigateTo` 的组搜索顺序是「条目记录组 → 当前聚焦窗口的活动组 → 其余组」，所以同一文件在主窗口与辅助窗口各有一份时，`Ctrl+O` 落在记录该位置的窗口；无位置的占位条目按当前聚焦窗口落地。
- **已知限制**：`LayoutService.focusView` 用静态默认容器，被拖到别的容器的 view 可能聚焦失败；失败时不回滚栈；view 条目不记录选中行。

## Webview

不做承诺：焦点在 iframe 内时，surface 仲裁不会命中工作台 surface；dispatcher 还会在 `isWebviewFocus` 为真时直接放行。`WebviewElement` / `HtmlPreviewEditor` 已加标记。不要再为 iframe 注入按键桥。

## 测试与 e2e

| 层 | 位置 |
| --- | --- |
| workbench-ui | `src/__tests__/vimSequence.test.ts`、`vimSurfaceRegistry.test.tsx`、`vimSurfaceAdapters.test.tsx`、`vimIndexActions.test.ts`、`vimDefaultKeymap.test.ts`、`vimSurfaceKeymap.test.tsx`、`ctrlNavigationRegistry.test.tsx` |
| platform | `src/__tests__/command/keybindingRegistry.test.ts`（含 User 覆盖 / `hasBindingAtOrAbove`） |
| 服务 / 键位 | `services/vim/__tests__/`：`vimModeService.test.ts`、`vimYankFeedback.test.ts`（摘要格式 / 单复数 / tooltip 截断）、`vimAppKeymap.test.ts`、`vimKeymapMerge.test.ts`、`vimKeyFormat.test.ts`、`vimCheatSheet.test.ts`、`vimCommandTitle.test.ts`；`services/inputMethod/__tests__/vimInputMethod.test.ts`（owner 模型、Quick Pick 借用/归还与临时英文覆盖的快照/恢复）；`services/quickInput/__tests__/quickPickVimService.test.ts`（Quick Pick 纳入/排除（含 `itemNavigation` 外部过滤）、会话生命周期、`vim.quickPick.startMode` 与 `_lastMode`、handle 绑定、模式投影、配置重算）；`contributions/__tests__/vimConfigKeys.test.ts`（保证 `VIM_SERVICE_CONFIG_KEYS` 覆盖 `SettingsContribution` 注册的 `vim.*`）、`QuickInputImeContribution.test.ts`（无 picker / filter / browse 三态、自动切换开关、窗口失焦回焦） |
| 分发 / 反馈 | `workbench/vim/__tests__/`：`vimDispatcher.test.ts`（含内核前缀的 300ms 打开、已打开时立即刷新、`suggestWidgetVisible` 抑制、engine 优先、`quickPick` filter/browse 与键位隔离）、`useVimDispatcher.test.tsx`、`vimImeCoordinator.test.ts`（含 `quickPick` 不接管 / 释放旧 hold）、`vimWhichKeyItems.test.ts`、`VimWhichKey.test.tsx`；`actions/__tests__/vimActions.test.ts` / `vimSurfaceActions.test.ts` / `vimCheatSheetAction.test.ts`；`workbench/quickinput/__tests__/QuickInputPortal.vimAttach.test.tsx` |
| surface 适配 | `workbench/editor/__tests__/useEditorTabsVim.test.tsx` / `EditorGroupView.vimEmptyArea.test.tsx`（空编辑区 surface 与关闭最后一个编辑器后的焦点交接）/ `DiffEditor.readOnlyVim.test.tsx`（只读快照 diff 的 Vim 接入）/ `useMarkdownKeyboardNav.test.tsx`、`activitybar/__tests__/ActivityBar.vim.test.tsx`、`paneComposite/__tests__/PaneCompositeHeader.vim.test.tsx`、`preferences/__tests__/SettingsEditor.vim.test.tsx`、`gitGraph/__tests__/useGraphKeyboardNav.vim.test.tsx`、`terminal/__tests__/terminalNormalMode.test.ts` / `terminalNormalMode.inputMethod.test.ts`（owner 模型下的焦点 / 归还）/ `terminalTextModel.test.ts` / `terminalVimOverlay.test.ts`（decoration 契约：Normal 只有块光标、Visual 逐行选区）/ `TerminalInstance.vimReparent.test.tsx`（面板 ↔ 编辑器区 reparent 保持 Normal） |
| 编辑器内核（纯） | `workbench/editor/vim/__tests__/`：`vimKeymap` / `vimMotions` / `vimOperators` / `vimTextObjects` / `vimRegisters` / `vimSearch` / `vimKeyHelp` / `vimPendingHints`（内核 which-key 候选）/ `vimUserKeymapCompile`（用户映射上下文 / 结构键保护 / 覆盖解绑）/ `vimYank`（yank 事件的行 / 字符计数与 ranges）/ `vimVisual` / `vimKeyUtils` / `vimViewport`（显示行几何与折叠，内联 mock `getTopForPosition`）`.test.ts` |
| 编辑器内核（绑 Monaco） | 同目录 `vimEditorController.test.tsx`（含 Insert 退出关补全、hover 关闭与 Esc 优先级、`getPendingHint`）、`vimEditorFeatures.test.tsx`（`.` / 寄存器 / Insert 分组等）、`vimEditorVisual.test.tsx`、`vimEditorRegressions.test.tsx`（审查修复的回归集：pending 取消、curswant、折叠、只读、`.` 按键流、输入法归属…），统一用 `fakeVimEditor.ts` 搭假编辑器 |
| Output | `workbench/panel/output/__tests__/outputVimKeymap.test.ts` / `outputVimController.test.ts` / `LogOutputView.test.tsx` |
| 视口滚动 | `packages/workbench-ui/src/__tests__/scrollViewport.test.ts`、`vimSurfaceAdapters.test.tsx`（Tree/FlatList/Overlay）、`gitGraph/__tests__/useGraphKeyboardNav.vim.test.tsx`、`agents/__tests__/ChatBody.test.tsx` |
| DI 脚手架 | `renderer/__tests__/_helpers/vimTestHarness.ts`（真 ContextKeyService + ViewDescriptorService，ActivityBar / 容器标题测试共用；新写 surface 测试先看它） |
| e2e | `vim/vimGlobal.spec.ts` / `vim/vimPriority.spec.ts`（@p0）、`vim/vimEmptyEditorArea.spec.ts`（@p0，空编辑区的 leader / `Ctrl+O/I` / `Unsupported` 反馈与关闭最后编辑器后的焦点交接）、`vim/vimFallback.spec.ts`（@p1，兜底 surface 的 leader / 局部键 / `Ctrl+O/I`）、`vim/vimQuickPick.spec.ts`（@p1，命令面板 FILTER→BROWSE→Enter 接受→`i` 回 filter→`Esc` 关闭；`quickNavigate` 排除）、`vim/vimMode.spec.ts` / `vim/vimKeymapNavigation.spec.ts` / `vim/vimTabs.spec.ts` / `vim/vimTerminalNormal.spec.ts` / `vim/vimSettings.spec.ts` / `vim/vimWebview.spec.ts` / `vim/vimChat.spec.ts` / `vim/vimPromptInput.spec.ts` / `vim/vimInteraction.spec.ts`（@p1；状态栏 VISUAL / V-LINE、文本对象与 `.`、leader 与内核前缀的 which-key、补全优先、速查表、空闲 `Esc`、`Unsupported:` 反馈、prompt 输入框的 Insert/Normal 与浮层让行）、`editor/diffKeyboardNav.spec.ts`（只读快照 diff 内部 Vim：`j`、`]c` / `[c`、写键被拒）；公共驱动在 `e2e/pages/vimHelpers.ts`（`setVimEnabled` / `statusIcon` / `statusText` / `feedbackText` / `yankText` / `openTextEditor` / `setText` / `focusExplorerTree` / 光标与文本读取 / `expectStableFor`——断言「一段时间内保持不变」，用于验证按键没有副作用） |

e2e 通过 `window.__E2E__.runCommand('_workbench.updateConfiguration', 'vim.enabled', value)` 开关（先 `whenUserSettingsInitialized`，冷启动早写会丢），并用 `getContextKey` / `getStatusBarEntries` / `getActiveEditorUri` 断言，不戳 Monaco 内部 DOM。

## 常见坑

- **xterm 的 textarea 是 editable**：终端默认 Insert；surface 仲裁对 `editor` / `terminal` / `quickPick` 设了 `allowEditableFocus`，dispatcher 又在 editable guard **之前**处理终端分支。把终端分支挪到后面会让 Normal 完全不生效。`quickPick` 的筛选输入框在 browse 下保持只读焦点，同样依赖该白名单与 editable guard 豁免。
- **Quick Pick 不复用通用 list 键位**：`baseEntriesFor('quickPick')` 返回空表，只认 surface 自带键 + 用户 `vim.keymap`；不要把 `quickPick` 加进通用默认表、leader / 应用导航或 `PRINTABLE_SWALLOW_KINDS`，否则 `Space` / `Tab` / 方向键等面板按键会被 Vim 截走或误报 `Unsupported`。IME 归 `QuickInputImeContribution` 统一管理，不要让 `VimImeCoordinator` 接管 `quickPick`。
- **带 `when` 的普通键位同键要加 weight**：这是 keybinding 注册表的通用规则（weight 高者优先，`when` 只过滤）。Vim keymap 的 `when` 排序是 dispatcher 内部逻辑，两者不要混为一谈。
- **`Action2.run(accessor)` 不能跨 await**：Vim 命令大多通过 `getActiveVimSurface(...)` 直接取 action，或在首个 await 前把 service 快照取完；新增异步命令照此办理（速查表命令先取 `IVimModeService` / `IQuickInputService` 再 `await import`）。
- **浮层宿主必须提供 `onEscape`**：`surface.escape` 会被 dispatcher 消费；`useOverlayListNavigation` 只把 Escape 转给宿主的 `onEscape`，没给就等于「按 Esc 什么都没发生」。
- **菜单零行必须 `enabled: false`**：菜单以虚拟焦点常驻，否则空菜单也会抢走方向键 / Vim 键。
- **不要新增 window 监听**：同一表面注册多个 capture 监听会让一次按键移动两次（`stopPropagation` 挡不住同 target 的其它监听）。只注册 surface。
- **编辑器不要用 `editor.addCommand`**：standalone Monaco 的 keybinding service 跨实例共享，会吞掉其它编辑器的键；编辑器 Vim 内核走 `handleStroke`。
- **editable guard 是刻意让行**：树 / 列表里的搜索框、行内输入框必须能正常打字；只有 `editor` / `terminal` / `menu` / `quickPick` 例外（`menu` 例外见分发顺序第 13 步，`quickPick` 见第 12–17 步与 Quick Pick surface 节）。
- **surfaceKey 必须稳定**：使用自动键的组件每次挂载都是新实例；需要跨卸载记忆的视图必须传稳定 id，并在真正该重置时 `forgetSurface`。
- **surface 自带键位的数组引用要稳定**：有效键位按数组引用缓存，在组件体里每次 `[...]` 新建会让每击都重新合并。
- **`vim.*` 配置订阅是精确匹配**：新增 `vim.*` 配置必须同时加进 `VIM_SERVICE_CONFIG_KEYS`（服务）或编辑器 controller 自己的 `affectsConfiguration` 分支，否则静默不生效；`vimConfigKeys.test.ts` 会兜底。
- **Ctrl 别名优先级**：菜单 / 浮层 / 对话框 / 配置栏 / 编辑器补全浮层聚焦或打开期间，`Ctrl+J/K/H/L` 在到达 Vim 前已被 `ctrlNavigationRegistry` 消费，因此这段期间 `Ctrl+K` 和弦不可用，这是设计代价（补全浮层只认领 `Ctrl+J/K`，`Ctrl+H/L` 仍归工作台）。纯列表 / 树不注册 layer，这四键保持全局含义，导航走裸键或方向键。
- **编辑器 hover 不会自己消失**：Monaco `ContentHoverController` 的隐藏只由 `editor.onKeyDown`（及鼠标 / 滚动 / 换 model）驱动，不监听光标变化；Vim 在 window capture 消费键后它收不到 keydown，所以 `handleStroke` 里必须主动 `dismissContentHover`。新增「完全走共享引擎」的编辑器键（不只是 leader）时，记得在 dispatcher 路径也调用 `dismissHover`。`K` / `gh` 是例外：第二次 `K` 依赖 Monaco 的 show-or-focus 聚焦语义。
- **模式是内存态**：重启不保留；不要把它当用户设置持久化。
- **编辑器内核命令分两路**：Monaco action（`editor.action.*`）用 `editor.trigger`；workbench 命令（`workbench.action.*`，如 `]c` / `[c`、`Ctrl+O`）必须走注入的 `executeCommand` 回调。把 workbench 命令塞给 `editor.trigger` 会静默 no-op。
- **内核键位说明是派生的**：别在速查表里手抄键位；加 motion / operator / 文本对象 / 前缀项 / Visual 键时说明自动生成，漏的是 `vim.keyHelp.*` 翻译（测试会提示）。
- **Normal 抢了 Ctrl 组合**：编辑器 Normal 下 `Ctrl+V`（块选择，不再粘贴）、`Ctrl+R`（重做）、`Ctrl+E/Y/D/U/F/B` 都归内核，`vim.keymap` 无法覆盖，只能 `vim.surfaces.editor=false` 或回 Insert；但用户可以写 `surfaces: ['editor']` 的同键修饰键条目，它会先于内核被引擎截走。`Ctrl+O` / `Ctrl+I` 在键位表里（`nav.back` / `nav.forward`），所有 Normal surface 同义、可改绑；它们会遮住列表上的全局 `Ctrl+O`（打开文件），editable 控件里不受影响。从 view 按 `Ctrl+O` 回到的是进入 view 前的编辑器位置，不是上一个编辑器条目（见[焦点位置与导航历史](#焦点位置与导航历史)）。
- **新增「到处都该生效」的键写进键位表**，不要再写进编辑器内核：内核私有键在其它 surface 落空后会掉到全局默认键（`Ctrl+O` 曾在 Explorer 里弹出打开文件对话框）。
- **多窗口**：provider 按 Document 隔离，`Workbench.tsx` 与 `AuxiliaryWindowHost.tsx` 各装一份 `useVimDispatcher`；新增窗口宿主也要装。

## 相关

- [命令、快捷键与上下文键](commands-and-context-keys.md)
- [浮层层级与裁剪](overlay-layers.md)
- [嵌入 Monaco](monaco-embedding.md)
