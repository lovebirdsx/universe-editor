# 辅助编辑器窗口

辅助窗口（auxiliary editor windows）让同一个编辑器工作区把编辑器拆到多个原生窗口里：拖出标签、移动/复制编辑器组、窗口级缩放与关闭。它不是第二份 workbench——所有窗口共享同一个 renderer 运行时、DI 容器、Monaco 与扩展宿主，只是每个窗口有独立的 `EditorPart`（编辑器布局）。

## 架构与数据流

```
main 进程
  auxiliaryWindowsMainService   每个父窗口一份：token 预登记 / window-open 策略 / 原生窗口生命周期 / 几何
  windowMainService             BrowserWindow 与 renderer 的父级绑定
        ▲ prepare(token, geometry) / setWindowOpenHandler / did-create-window
        │                    │
renderer（主窗口，唯一运行时）
  window.open('about:blank', frameName=token) ──► 子 BrowserWindow（同源、无独立 preload 的宽松面）
        │
  AuxiliaryEditorWindowService  领养 Window / 建 EditorPart / 记录 token ↔ window
  WorkbenchWindowService        全局窗口注册表：document ↔ window ↔ part、焦点窗口
  EditorGroupsService           全局枚举（groups / getGroup / mainPart / activeGroup）
        │
  AuxiliaryWindowHost           createPortal(<EditorArea part={entry.part}/>, auxDocument#root)
```

- **同一 renderer**：辅助窗口不是独立进程，`window.open` 返回的 Window 与其 Document 被主 React 树用 `createPortal` 挂载 `EditorArea`。React context、DI、Monaco model、扩展宿主全部继承主树，因此跨窗口打开同一文件共享文本模型。
- **每窗口一个 part**：`EditorPart` 持有该窗口的网格、活动组与布局；`EditorGroupsService` 提供全局枚举，命令与恢复逻辑必须走它，不能用单组假设。
- **主窗口标识**：`WorkbenchWindowService.mainWindow` 是 `isMain: true` 的窗口；辅助窗口的 `token` 是能力值，`undefined` 仅限主窗口。
- **页面恢复**：布局持久化按窗口记录 part/组，reload 后按 token 重建辅助窗口；`restoreEditorsToMainWindow` 是**产品选择**：把所有辅助 part 的编辑器合并到 `mainPart.activeGroup`，主窗口自身的多组布局保持不动。VSCode 的 `IMainEditorPart.mergeAllGroups` 只枚举当前活动 part 自己的组，不是跨窗口合并，二者语义不同，勿按 VSCode 名称反推。

## 窗口创建与 IPC 安全

1. renderer 先向父窗口绑定的 `IAuxiliaryWindowsMainService.prepareWindow(...)` 申请一次性 token（可带 `geometry` 或 `bounds`），main 记录 token、父窗口与解析后的几何。
2. renderer 用 `window.open('about:blank', token)` 打开；父窗口的 `setWindowOpenHandler` 只放行**已预登记且父级匹配**的 token，其余一律 deny。
3. `did-create-window` 完成登记。辅助窗口不注入完整 renderer preload/IPC；它通过同一 renderer 的 DOM 共享工作，主进程能力仍由父窗口的通道代理。
4. token 有 TTL；取消/失败/重复拖放要 `cancelPrepared`。关闭走 `requestClose` → renderer 决定是否否决（脏编辑器回迁）→ `finalizeClose`。

几何解析在 main：以 `screen.getDisplayNearestPoint` 取工作区，宽度/高度做 `MIN_*` 与工作区裁剪，位置再夹到可达范围内。拖出建窗传的是 `screenX/screenY`（CSS/DIP 坐标，与 BrowserWindow bounds 同空间）。

`preferOtherDisplayMaximized` 是给「在新窗口打开」手势用的几何提示：**只在没有显式 `geometry` 时生效**（显式几何是用户/恢复决定的落点，提示不得改写）。它按建窗请求来源窗口（同父级下当前聚焦的窗口，否则父窗口）所在显示器，从 `screen.getAllDisplays()` 里排除自身与完全同 bounds 的镜像屏，按两屏中心距离最近（同距离取 `id` 小的）选一块，返回该屏 workArea 居中的默认尺寸（`min(1000x700, 80% workArea)`）作为 normal rect + `displayId/displayBounds`，并置 `isMaximized: true`、`isFullscreen: false`；没有候选（单屏或全镜像）时原样走下面的级联逻辑，`isMaximized` 保持 false。**不要改成全屏**：原生全屏窗口不响应标题栏的 `-webkit-app-region: drag`，用户打开后无法拖动（Windows 上点一次最大化即可退出全屏并恢复可拖）；Windows 的最大化窗口可由 caption 拖动还原，macOS 的 maximize 是 zoom、可用窗口按钮还原，观感同样是铺满目标屏工作区。normal rect 不能取整块屏幕，否则「还原」或拖动最大化窗口后留下一个铺满屏幕的普通窗口。来源显示器用窗口**当前可见** bounds 判定——最大化/全屏时 `getNormalBounds()` 返回的是还原位置，可能仍停留在上一块屏。不要把它做成 renderer 侧枚举屏幕——显示器信息只属于 main。

旧版本（全屏路径）已经持久化到 workspace state 的辅助窗口几何会以「normal rect 完全等于 displayBounds」为特征被 `_migrateLegacyAuxiliaryFullscreen` 迁成最大化；该迁移只在非 macOS 生效（macOS 红绿灯全屏是合法用户入口），其他形态的 fullscreen 状态原样保留。这是按几何特征识别的永久启发式（没有一次性 schema 版本门槛）：以后若给辅助窗口新增真正的全屏入口，必须同步调整该判定，否则以 displayBounds 为 normal rect 的合法全屏会被误迁。

## 在新窗口打开编辑器（Alt 手势复用已有窗口）

`IAuxiliaryEditorWindowService.openEditorInNewWindow(editor, options)` 是「把某个 `EditorInput` 放进辅助窗口」的统一入口，替代调用方自己拼 `_createWindow` + `openEditor`：

- `mode: 'open'`（默认）：用于尚未打开的 input（新建的 `FileEditorInput`、`AcpSessionEditorInput` 等）。若该**实例**已属于任何组则拒绝——两个组共享同一 input 会在关闭一个时 dispose 掉另一个的标签页。拒绝条件是实例身份而非 id：id 相同但实例不同的 fresh/clone（如带 `:line` 的链接重新构造的 `FileEditorInput`）必须放行，否则「文件已在别组打开 + Alt+点击带行号链接开新窗口」会被误拒并回退到默认落点。失败时由调用方 dispose 自己创建的 input。
- `mode: 'move'`：把已在 `source` 组里的编辑器移过去，source 必须仍在且确实包含它。Agent 会话用它保持全局唯一标签页。
- `mode: 'copy'`：先 clone（要求 input 可 `serialize` 且注册了对应 `deserialize`），成功后在目标组打开 clone；clone 不可用时返回 `reason: 'uncopyable'`（已通知用户）。普通文件在新窗口打开时走这条，原标签页保留。

返回值 `{ ok: true, window, editor, group? }` 里的 `editor` 是目标组中的实例（copy 时是 clone），`group` 是实际落点组（复用窗口或 `activate:false` 时未必等于 `window.part.activeGroup`，调用方应优先用它）。建窗过程中以 `explicitEmpty: true` 防止窗口因空 part 自动关闭，落位成功后才置 false；失败统一走 `_discardFailedTarget`（空窗关闭、已有内容则保留）。`moveEditorToNewWindow` / `copyEditorToNewWindow` 只是该 API 的 boolean 薄封装，拖出建窗行为不变。

**`reuseExisting: true`（Alt+点击 / Alt+Enter 手势）**：默认 false，拖出、恢复、显式新建窗口保持每次新建。为 true 时在创建前同步选择窗口：

1. 目标已在某个辅助窗口（先按精确实例、再按 id 匹配，组按 part 内 MRU 遍历）→ 聚焦该窗口并激活标签，不移动、不复制；
2. 否则复用**最近聚焦的存活辅助窗口**（服务内维护辅助窗口 MRU；切回主窗口不丢历史，无历史时取最新创建）——用其 `activeGroupForOpen` 组，以新标签打开并保留已有标签；
3. 都没有才新建。`bounds` / `preferOtherDisplayMaximized` 仅在新建时生效；`activate: false` 只抑制窗口聚焦（不 `activateGroup/activatePart`、不请求窗口焦点，open 模式也不切换活动标签），copy/move 的底层转移仍可能切换组内活动标签。

复用分支与选择在首个 `await` 前完成，失败返回 `{ ok: false, reason: 'error' | 'uncopyable' }` 且**绝不** `_discardFailedTarget`——复用窗口属于用户。接入方：`openWithTarget.ts` 的 `auxOptions` 与 Quick Open 文件/符号、快速搜索、Agent 会话等直接调用点；`moveEditorToNewWindow` / `copyEditorToNewWindow` / `restore` / `createEmptyWindow` / `openEditorInWindow` 不传。

## 将编辑器移回主窗口

`IAuxiliaryEditorWindowService.moveEditorToMainWindow(editor, source)` / `moveGroupToMainWindow(group)` 是反向迁移入口，同步返回「是否已移动」，不负责关窗：

- 源校验：`source.part.isMain` 直接拒绝；单个编辑器还要过 `_isMoveSourceValid`（source 仍存活且仍含该实例），陈旧菜单参数由 `resolveTargetEditor` 先行挡掉。
- 目标组统一用 `_mainTargetGroup()`（主窗口 MRU 中第一个未锁定组；全锁时 `activeGroupForOpen`），与关窗迁移/salvage 一致。整组移动是并入该组，**不是**在主窗口新建分屏；源组的 `locked` 不复制到目标组。
- 落位校验必须走 `_moveEditorOrThrow`：`IEditorGroupsService.moveEditor` 对解析失败的 source/target 是静默 no-op，直接信任会把「没移动」当成成功。
- 整组移动按源组顺序逐个 move（sticky 由 `moveEditor` 保留，循环后再 `_restoreSticky` 兜底），最后恢复源组的活动编辑器。部分失败时已落位的留在主窗口、其余留在源组，返回 false。
- 成功后同步执行 `activateGroup(target) → activatePart(mainPart, { preserveFocus: true, updateOpenTarget: true }) → focusMainWindow() → preserveFocusOnActivation(false)`，把主窗口带到前台并让迁移的编辑器获得键盘焦点。顺序不能反：`activatePart` 读取 `mainPart.activeGroup` 来写 preserve-focus 意图和 open target，所以清除必须在最后。**显式迁移是 reveal，不是窗口激活**：不清除意图的话，晚挂载的编辑器会拒绝聚焦，表现为移动完成后要再按一次 Esc。这些同步逻辑先于 `_watchEmpty` 的 `queueMicrotask`，所以正在关闭的辅助窗口不会重新抢回活动状态。
- 源组移空且 part 还有其它组时删除空源组；若是 part 唯一的组则保留，由 `_watchEmpty` 自动关窗。
- 菜单门控用 `isAuxiliaryEditorWindow`：标签/标签栏右键走 `editorScopedContextValues` 里的 scoped 键（按被点击的 `group.part.isMain` 求值），命令面板走 `ContextKeyContribution` 维护的 root 键（跟随 `activePart.isMain`）。不要用 `precondition`：它按 root 求值并 AND 到每条菜单。

## 将编辑器 / 组移动到已打开的窗口

`openEditorInWindow(editor, source, target, { mode })` / `openGroupInWindow(group, target, { mode })` 把编辑器送到一个**已存在**的 `IWorkbenchWindow`（主窗口或辅助窗口）。与 `*ToNewWindow` 不同，这两个 API 是**同步**的：不建窗，没有 await 竞态；`mode` 默认 `'move'`，copy 走 `_cloneForCopy`。它们不替代 `moveEditorToMainWindow` —— move 到主窗口仍委托给后者以保持既有语义，copy 到主窗口才走通用路径。这两个**显式窗口选择**入口永不复用、失败永不关窗；Alt 手势的自动复用走 `openEditorInNewWindow(reuseExisting: true)`（见上节）。

- 目标组解析 `_targetGroupForWindow`：主窗口 `_mainTargetGroup()`；辅助窗口用该 part 的 `activeGroupForOpen`（锁感知，必要时新建组）。目标窗口被排除在源 part 之外，服务层还会复核 `getEntry(token)` + `_isEntryOpen`（选择器打开期间窗口可能已关）。
- 落位仍走 `_moveEditorOrThrow`；失败只记日志并返回 false，**绝不** `_discardFailedTarget`——目标窗口是用户的，不能被失败清理关掉。组 copy 先 clone 全部 input，不可复制时统一提示并全部 dispose，目标不会出现半组内容。
- 成功后的激活顺序 `activateGroup(target) → activatePart(target.part, { preserveFocus: true, updateOpenTarget: true }) → focusWindow/focusMainWindow → preserveFocusOnActivation(false)`，与「移回主窗口」同源；同步执行，早于 `_watchEmpty` 的 microtask。**显式转移（移动到窗口 / 复制到窗口 / 复用窗口打开）都是 reveal，最后一次窗口激活写入的 preserve 意图必须在 helper 的 `finally` 中清掉**，否则晚挂载的编辑器拒绝聚焦（「移动完成后要再按一次 Esc」即此）。`restoreAllToMainWindow` 同为显式恢复，激活后也清意图；纯窗口激活与关窗 salvage 保留意图不动。目标窗口的 `explicitEmpty` 不需要手动清：内容落入后 `_watchEmpty` 自动清。
- 跨组移动前调用 `_copyViewState` → `EditorViewStateCache.copyGroupEntries(fromGroupId, toGroupId, resource)`：目标组 id 与源组不同，不复制就会丢光标/滚动。只复制 input 自身 `resource` 对应的键（DiffEditor 的 viewState 也挂在 `diffInput.resource`），刻意不复制 diff 的 `originalUri` 共享光标键。该调用已接入所有跨窗口迁移路径（新窗口、回主窗口、关窗迁移/salvage）。目标组已含同一 id 的编辑器时不复制——`openEditor` 会用目标实例做 `migrateFrom`，目标窗口自己的光标/滚动不应被源窗口覆盖。
- 入口是四个 Action2 + 窗口 Quick Pick：`workbench.action.{move,copy}Editor{,Group}ToWindow`。窗口清单取 `IWorkbenchWindowService.windows`（含主窗口，按 part 身份排除源窗口），标签文本实时读 `document.title`。菜单门控用 root 键 `hasOtherEditorWindows`（`ContextKeyContribution` 订阅窗口增减，`windows.length > 1`），它同时满足命令面板与 per-tab scoped 菜单；编辑器命令的 `precondition` 另加 `hasActiveEditor`，整组命令在空组上直接返回（不弹选择器）。新增键必须同步 `knownContextKeys.ts` 的镜像表。
- 标签与标签栏的 `2_newWindow` 组顺序：`10 移到新窗口 / 20 移到窗口… / 30 移到主窗口 / 40 复制到新窗口 / 50 复制到窗口…`。

## 浮层与文档归属

每个窗口有自己的 Document，所有文档级浮层必须挂到**owner document**。解析顺序统一走 `@universe-editor/workbench-ui` 的 `useOwnerDocument(explicit?)`：**显式 prop > `OwnerDocumentProvider` > 全局 `document`**。`Workbench` 根部 provide 主文档，`AuxiliaryWindowHost` 为每个辅助 portal 子树重新 provide 该窗口的 document。

- React context 沿 React 树传播、**不沿 DOM portal 传播**：任何跨文档的 `createPortal` 子树都必须重新包一层 `OwnerDocumentProvider`，否则子树里的浮层仍会解析到主文档。通知/进度宿主、`ChatImage`、`WhenInputCell`、`PerforceGraphSyncDialog` 都按此处理。
- 原语内部解析，调用点不必逐个传文档：`AnchoredSurface`（菜单、hover、context view）、`useMenuNavigation`（键盘捕获）、`Select`、`FocusScopeOverlay`、`TooltipProvider`。显式 `targetDocument` 仍可覆盖，供宿主在 provider 之外使用。
- `FloatingPortal` 的 `root` 必须是 owner document 的 `body`，window capture 监听挂 owner document 的 `defaultView`；只改 portal 不改监听，会出现"菜单画在辅助窗口、方向键却由主窗口处理"。
- 直接 portal 的浮层（`ChatImage` 预览、`WhenInputCell`、`PerforceGraphSyncDialog`）自己解析 owner document，并用所选窗口的 `innerWidth/innerHeight` 做视口夹取。
- `DialogHost` 仍把发起时捕获的 Document 传给 `ConfirmDialog` → `FocusScopeOverlay targetDocument`；`RendererDialogService` 在**发起操作时**捕获活跃窗口的 Document，而不是在服务构造时固定；`QuickInput` 同理。
- Monaco 编辑器内容浮层（hover / suggest / find 详情）由编辑器自身创建，落在编辑器所在文档；`monacoWorkbenchLayoutService.getContainer(window)` 按目标窗口解析该窗口的 `#root`，平台级 hover 同样跟随目标文档。`activeContainer` 跟随当前活跃 workbench 文档（monaco 平台级 quick input / 无显式容器的 context view 因此在焦点窗口打开），`mainContainer` 固定主窗口，作全局无障碍/剪贴板锚点与辅助窗口关闭时的兜底（见 [overlay-layers.md](overlay-layers.md)）。

通用规则：**浮层跟随宿主文档，不跟随全局 `document`**。新增 overlay 时先问"它渲染进哪个 document"，优先让原语从 context 解析；只有跨文档 portal 才需要显式重新 provide。

**字体上下文**：主窗口的 chrome 排版来自 `.workbench`（`--workbench-ui-font-family` + `--workbench-ui-font-size`，13px）。辅助窗口的 portal 根（`AuxiliaryWindowHost.module.css` 的 `.root`）必须复用同一对变量；否则整棵 portal 树会继承 `body` 的 16px，peek 引用树、列表等继承字号在辅助窗口中比主窗口大一号。`window/auxiliaryWindowPeekTypography.spec.ts` 守护主/辅助窗口的字体、字号与 token 颜色 parity。

### 通知与进度：按发起文档路由

VSCode 的 `INotificationService` / `IProgressService` 是每个 workbench 窗口一份。本仓库只有一个 renderer、一份服务，因此用"**发起文档**"达到等价语义：

- `NotificationService.notify()` 在调用时捕获 `currentWorkbenchDocumentOrUndefined()`；真正需要指定窗口的调用方用 `notifyWithOrigin(origin, opts)`。origin 只存在于 renderer 内存（`notificationOrigins` observable），**绝不进入 platform 的 `INotification` 或持久化 JSON**；恢复的通知没有 origin，自然回落主窗口。
- `NotificationsToast` 按 `workbenchDocumentOrMain(origin)` 分组，每组 `createPortal` 到目标文档；每窗口最多 5 条。通知中心在 `toggleCenter()` 打开时捕获 `centerDocument`，关闭/文档注销时清空。
- 文档关闭后 origin 被清理，尚未处理的条目回落主窗口（`workbenchDocumentOrMain`）；通知**不会**跟着之后切换的活跃窗口漂移。
- `ProgressService.withProgress()` 在**进入时**捕获 origin（不是延迟 mount 时），notification 走 `notifyWithOrigin`，dialog 同时发布 `dialogDocument`；`ProgressDialogHost` portal 到该文档。来源文档注销时服务立即清空 `dialogDocument`，宿主回落主窗口；`QuickInputService` 在来源文档注销时直接 `hide()`，让挂起的 `pick()` / `input()` 结算，避免继续 portal 到死文档；`pick()` / `input()` 还在 storage 读取的 await 之前捕获 origin，读取期间切窗口不会把面板挪到新窗口。`RendererDialogService` 对来源文档注销的排队对话框以取消值 settle 并出队（死 entry 会永久阻塞后续对话框），`DialogHost` 再按 `workbenchDocumentOrMain` 兜底目标文档，并给对话框的 `FocusScopeOverlay` 传 `shouldRestoreFocus`：仅当 active workbench document 仍是目标文档、且焦点已随对话框卸载回落到 body 时才恢复，避免决议动作跨窗口激活或同窗口主动移焦后又被抢回。
- 通知的已读状态、`unreadCount`、清空/全部已读仍是应用级全局状态——只有"画在哪个窗口"按 origin 路由。
- **OS 桌面通知按来源窗口归属**：辅助窗口共享父 renderer 的 `IHostService`，`notify()` 的焦点门控、任务栏闪烁与点击聚焦默认会落在父工作区窗口。`ISystemNotificationOptions.originWindow` 三态声明归属：`workspace` 钉在主窗口、`auxiliary` 携带 token（主进程经 `AuxiliaryWindowsMainService.getWindowForToken` 解析为真实 BrowserWindow，并在点击时重新解析、窗口已关则回落主窗口），缺省跟随本 workspace 当前聚焦窗口。Agent 通知在 renderer 用 `findSessionEditor` 定位 session tab 所在 part 后传 token（tab 用 durable id 时再按 `sessionIdOnAgent` 查一次）；没有打开 tab 的后台会话显式钉主窗口，避免归属到用户碰巧聚焦的辅助窗口。macOS 的 `app.dock.bounce` 是进程级 API，无法按窗口。
- **主窗口标题只反映主 part**：`WindowTitleContribution` 读 `IEditorGroupsService.mainPart.activeGroup.activeEditor`，不读全局 `activeSession`——后者随焦点跨窗口漂移，会把辅助窗口的会话标题写进主窗口（Alt+Tab 里看起来像是主窗口的会话）。辅助窗口标题由 `AuxiliaryTitleBar` 按自己的 active editor 维护。

语义边界：origin 是"调用 `notify()` 时活跃的窗口"，不是"任务发起窗口"。后台任务完成时用户已切窗口，会落在当前窗口；需要固定归属的调用点应显式传 origin。

### 跨 realm 的 DOM 判定

辅助窗口是独立 JS realm：主 realm 的 `element instanceof HTMLElement` / `Element` / `Node` 对辅助窗口元素**恒为 false**（两者的构造函数不是同一对象）。所有"这是不是可编辑元素 / 是不是浮层祖先 / 是不是节点"的判定都必须按形状实现，入口是 workbench-ui 的 `isElementLike` / `isHTMLElementLike` / `isEditableElement` / `isNodeLike` / `isTagElement`（`dom/domRealm.ts`）。典型后果：

- `isEditableTarget` 若是主 realm 判定，辅助窗口里的 Quick Input 输入框不算可编辑元素，全局 keybinding dispatcher 会先手吞掉 `Ctrl+K` / `Ctrl+J`（和弦 / 切换底栏），quick-navigate 的列表导航失效。
- `focusout.relatedTarget` 跨 realm 时被 `instanceof Node` 拒绝，会误清 `acpChatFocused`（Copy Message 等行消失）。
- 对话框 Enter 判定、菜单/浮层的祖先遍历、焦点恢复的 `previousFocus` 捕获同理。
- **事件字段同样跨 realm**：`ev.target`、`ev.relatedTarget`、`document.activeElement`、`focusin/focusout` 的 `relatedTarget` 都可能是辅助窗口节点，不要写 `target instanceof Node/Element/HTMLElement`；用形状判定。这一条同时覆盖 click 委派、dragover 落点、tooltip 的宿主体内移动判定、焦点是否仍在容器内（`relatedTarget` 在容器内时不能当作移出）。

**创建 DOM 时优先跟随宿主 document**：Chromium 允许主文档方法遍历并插入辅助文档节点（会自动 adopt，通常不抛 `WrongDocumentError`），但 wrapper 的 prototype 仍属创建它的 realm，`instanceof` 结果与节点所在窗口不一致。辅助窗口里的代码块后处理等应先用 `root.ownerDocument` 建 walker / fragment / 节点，使 realm 与宿主一致（参考 `useFindInContainer.ts`、`codeBlockLinks.ts`）。反过来，**主 document 创建、随后被 adopt 进辅助 document 的节点，其 JS wrapper 仍属于主 realm**（React 异步提交、Swarm inline comment 的 zone 即此类），不要依赖 realm 判定来区分它。

**焦点恢复也要按 document 捕获**：react-aria 的 `FocusScope` 在 render 阶段用全局 `document.activeElement` 播种恢复目标，辅助窗口里会指向主窗口。`FocusScopeOverlay` 在解析后的 owner document 不是主 document（或显式传了 `shouldRestoreFocus`）时禁用 react-aria 的恢复，改用自己从宿主 `doc.activeElement` 捕获的 previous focus；新增模态浮层不要再绕过它直接使用 `FocusScope`。

platform 的 `part.ts` 不依赖 DOM 类型，因此只读容器的 `ownerDocument` 形状（`{ activeElement: unknown }`），不引入 `instanceof`。`apps/editor/src/renderer/__tests__/domRealmUsage.test.ts` 扫描 `packages/workbench-ui/src` 与 `apps/editor/src/renderer` 的生产代码，禁止对 DOM 构造器做 `instanceof`（`domRealm.ts`、测试与 e2e 除外）。happy-dom 的 `new Window()` 元素构造器与主 realm 共享、但 Document 构造器独立：它能覆盖文档归属语义，元素跨 realm 的 `instanceof` 失败仍无法在单测复现，由真实 Electron e2e（`window/auxiliaryEditorWindow.realm.spec.ts`）守护。

**owner-window API 必须用元素所属 window**。RO、rAF、事件构造器、`getComputedStyle` 都绑定 window，跨 realm 借主 window 会静默失效：

- **ResizeObserver**：Blink 在构造时把 observer 注册到该 window 的 `ResizeObserverController`，而 `LocalFrameView::NotifyResizeObservers` 只取**本 frame** `DomWindow` 的 controller：主 realm 构造的 observer 观察辅助 document 元素时，回调只在主窗口的渲染生命周期里投递。辅助窗口最大化遮住主窗口后主 frame 停帧，回调永不触发，Monaco 的内联 px 尺寸停在最大化前，画布只剩旧矩形。已修复 `GridLayout`（`packages/workbench-ui`）与 Monaco `ElementSizeObserver`（monaco patch，覆盖所有 `automaticLayout` 编辑器）；回归用例 `apps/editor/e2e/specs/window/auxiliaryEditorWindowResize.spec.ts`。新增任何驱动布局的 RO 时照此取 owner window。
- **rAF** 是绑定 window 的 WebIDL 方法，必须 `win.requestAnimationFrame(fn)` 调用，调度与取消必须同一个 window。循环/延迟任务（scroll 收敛、reveal、RO 回调、visible-window）保存 `OwnerFrame` token，cleanup 用 `cancelOwnerFrame`，不要裸 `cancelAnimationFrame`；一次性滚动/选区/focus 恢复同样改走 owner window。
- **事件构造器**：新建后要 dispatch 进 DOM 的事件（键盘右键菜单的 `contextmenu`）用目标元素 owner window 的构造器，否则辅助 document 收到的是主 realm 事件；从不进入 DOM 的合成事件（`createKeyboardContextMenuEvent`）没有 owner，保留全局构造器并注释原因。
- **`getComputedStyle`** 必须作为 owner window 的方法调用（`win.getComputedStyle(el)`）。

统一入口是 workbench-ui 的 `dom/ownerWindow.ts`：`getOwnerDocument` / `getOwnerWindow` / `getOwnerResizeObserver` / `getOwnerMouseEvent` / `getOwnerKeyboardEvent` / `getOwnerComputedStyle` / `requestOwnerFrame` / `cancelOwnerFrame`。`requestOwnerFrame` 在 owner window 缺失时依次回退全局 rAF → `setTimeout(0)`，token 的 `cancel()` 绑定实际调度的 window。**被 adopt 进辅助 document 的节点不豁免**（Swarm inline comment、conflict/dirty diff、xterm wrapper）：它们的 JS wrapper 属于创建它的 realm，但 owner-window API 要按节点**当前** `ownerDocument` 解析，因为 DOM 生命周期已经跟到新窗口。

### 缩放回归测试的冻结边界

Windows 下主/辅助窗口可共享 renderer 进程，CDP `Emulation.setVirtualTimePolicy: pause` 会连辅助窗口的 rAF 与 resize 一起冻结，不能用它模拟「主窗口被遮挡、辅助窗口仍布局」。缩放回归先记录真实 ResizeObserver 的窗口归属（初始化脚本须在辅助编辑器挂载前安装），再于恢复调度后检查 shrink/grow 两次尺寸同步；把 Monaco 改回主 realm 的裸构造器时，归属断言必须失败。

### 文档级全局监听

需要挂 `window`/`document` 监听的功能（鼠标侧键、全局拖放安全网、peek 导航）不能只挂主窗口。`installPerWorkbenchDocument(attach)`（`services/windows/workbenchDocumentEvents.ts`）对当前已注册文档和之后新增的文档各调用一次 `attach(doc)`，文档注销时自动 `dispose`，没有注册文档时回落全局 `document`。新增此类监听一律用它，不要自己维护文档集合。

跨窗口广播的自定义事件（打开设置/快捷键编辑器时聚焦搜索框、切换设置作用域）走 `workbench/preferences/preferencesFocus.ts`：向**每个已注册文档**派发，事件用目标文档 realm 的构造函数创建（主 realm 的 `Event` 不是辅助窗口 WebIDL 的 `Event`）；接收组件监听自己的 owner document。

### 文档级焦点跟踪

`RendererFocusTrackerService` 在构造时订阅主文档，并对之后 `registerWorkbenchDocument` 的每个辅助文档挂 `focusin`/`focusout`，注销时解绑。只盯主文档会让辅助窗口的焦点事件完全缺席，焦点历史与 `settled` 当前项永远停在主窗口。`workbenchFocusRestorer` 读取的是 `currentWorkbenchDocumentOrUndefined()?.activeElement`，不能用全局 `document.activeElement`。

**OS 切窗不会产生元素级 focusout**：主窗口被辅助窗口替代时，旧 document 不收到 `focusout`，`activeElement` 保留在最后的元素上；辅助 `about:blank` 文档的 `hasFocus()` 又恒为 true。因此任何由 DOM 焦点派生的全局状态（context key、`MarkdownPreviewRegistry.getActive()`、ACP chat 的 `focused`/MRU、Quick Input 可见性、breadcrumbs 键盘所有权）都不能只靠 focus 事件维护，必须在 active workbench document 变化时重算——否则会复现「辅助窗口里按 Alt+F，标签画回主窗口 session」这类串窗。

- **单一事件源**：`services/windows/workbenchDocuments.ts` 的 `onDidChangeActiveWorkbenchDocument`。`registerWorkbenchDocument`（首份文档）、unregister（active 移除后回退）与 `setActiveWorkbenchDocument`（生产侧唯一调用方是 `WorkbenchWindowService._setActive`）统一收口，只在 active document 真正变化时 fire。
- **判定入口**：`isWorkbenchDocumentActive(doc)` 与 `isElementFocusedInActiveDocument(el)`。语义是「元素属于 active document，且该 document 的 `activeElement` 在元素内」——不要用 `document.hasFocus()`（辅助文档恒 true），也不要只看容器自己的 `ownerDocument.activeElement`。
- **已按此作用域化**：`FocusContextKeyContribution` 的逐 Part 键与 `editorFocus`（`documentFocusReconcile` 订阅事件后无需真实 focusin）、markdown 阅读面的 link hints/find、ACP chat 焦点/Popover/turn/图片撤销、`quickInputVisible`、`breadcrumbsActive`、`acpPromptInputFocused`。
- **命令解析目标带 owner 校验**：`MarkdownPreviewRegistry.getActive()` 记录 controller 的 owner document，与 active document 不一致时返回 undefined，命令回落到当前活动组——辅助窗口里打开的是非 markdown 文件时自然 no-op。
- **多 host 共享键要仲裁 owner**：多个 markdown 阅读面（chat / preview / release notes）共写 `markdownLinkHintsAvailable` 等布尔键，后台实例的 cleanup 不能清掉前台实例刚写入的 true。统一走 `workbench/contextKeyOwnership.ts` 的 `createExclusiveBooleanContextKey`（`setOwned` 转移所有权、`seed` 仅在无 owner 时写默认值、`dispose` 只清自己的）。

## 文本剪贴板

`navigator.clipboard` 受**调用时文档是否有焦点**约束：辅助窗口聚焦时主文档 `hasFocus()` 为 false，Chromium 以 `NotAllowedError: Document is not focused` 拒绝 `writeText/readText`；而辅助窗口里的组件仍跑在主 realm，裸 `navigator` 指向主窗口的 Navigator。所以「在辅助窗口点复制」会必然失败（`CodeBlock` 曾把错误静默吞掉，表现为点击没反应）。文本剪贴板因此统一走主进程 Electron `clipboard`：

- 契约：`IHostService.writeClipboardText/readClipboardText`（`packages/platform/src/host/hostService.ts`）；main 实现用 Electron `clipboard.writeText/readText`，与焦点无关，和已有的图片剪贴板路径对齐。日志只记字符数，绝不记内容。
- 调用入口：workbench-ui 的 `dom/clipboard.ts` —— `writeClipboardText` / `readClipboardText` 供需要成功/失败反馈的调用方 `await`，`copyText` 是 fire-and-forget（内部 catch）。`main.tsx` 启动时用 `setClipboardHost(IHostService)` 注入宿主。
- **禁止新代码直接写 `navigator.clipboard`**：editor 内一律 import helper。workbench-ui 是无 DI 纯组件包，用模块级注入而不是新增服务依赖；未注入宿主时（单测、非 editor 宿主）helper 才回退 `doc?.defaultView?.navigator.clipboard` 或全局 `navigator.clipboard`。
- 图片剪贴板（`readClipboardImage/writeClipboardImage`）与文件剪贴板（`IFileClipboardService`）不受影响；`PromptInput` 只读 `ClipboardEvent.clipboardData` 的粘贴字节，也不经过这里。
- e2e 中 OS 剪贴板是跨 worker 的全局资源，覆盖复制行为的用例必须标 `@serial`；断言走 `electronApp.evaluate(({ clipboard }) => clipboard.readText())`。

## 标签拖放与拖出建窗

- `useDragHandle` / `useDropTarget` 经 `DragSessionContext` 共享 payload；context 穿过 portal，因此主↔辅、辅↔辅的拖放是同一个会话。
- 每个 Document 都挂一份 `useDragSessionDocument`：drop / dragend / Escape 在**落点窗口**也能清理或取消会话；主窗口的清理不再假定所有事件都会回到主 document。
- 拖出判定是纯函数 `decideTabDragOut`（`services/editor/tabDragOut.ts`）：校验配置 `workbench.editor.dragToOpenWindow`（默认 true）、payload 是否已被消费、是否 Escape 取消、坐标是否有效、落点是否仍在某个窗口内；通过后以落点为 `geometry` 建窗。
- 修饰键对齐 VSCode：Windows/Linux `Ctrl`、macOS `Alt` = 复制（clone input，保留 dirty 与 sticky）；否则移动。编辑区边缘 drop 走分屏，跨组 drop 按指针位置插入。
- 已消费的 drop 不再触发建窗；取消手势不建窗。

## 可移动编辑器的生命周期

窗口/组移动只改变 DOM 宿主，不应结束资源：

- **终端**：xterm 的持久 holder 被 reparent，React 卸载不 dispose 会话；PTY 生命周期绑在 `TerminalEditorInput.dispose()`。
- **Webview / 自定义编辑器**：`WebviewService.openPanel` 对同一 input 复用 panel，并在 `input.onWillDispose` 时关闭；`CustomEditorHost` 卸载时**不得**关闭 panel（否则扩展会收到 panel closed，移动一次就重新 resolve）。
- **未命名/脏编辑器**：移动保留 input 身份与 model；复制走 clone，未保存内容随序列化带走。

## 窗口级命令

`CloseWindowAction` 与缩放三命令按 `IWorkbenchWindowService.activeWindow` 路由：焦点在辅助窗口时只操作该窗口的 webContents，绝不误关主工作区。`ReloadWindow` 仍是整应用重启（所有窗口共享一个 renderer），这是当前架构限制；恢复后按持久化布局重建辅助窗口。

main 进程有两处不能只看"当前窗口 id"：

- **原生文件夹对话框**以焦点辅助窗口为父。`ElectronFolderDialog` 接受 `getDialogParent(fallback)`，`windowScopeFactory` 注入 `auxiliaryWindows.getDialogParent(win.id, fallback)`：焦点在属于该工作区的辅助窗口时，对话框挂在辅助窗口上；否则回落工作区窗口。`MainHostService` 已走同一规则。
- **`WindowMainService.getFocusedWindowId()`**：焦点窗口是工作区窗口时原样返回；是辅助窗口时经 `AuxiliaryWindowsMainService.getParentWindowId()` 映射回**存活的**父工作区窗口，再走 lastFocused/首个窗口回退。窗口级 IPC 服务仍绑定在父窗口上，返回辅助窗口 id 会让命令找不到服务。

## 标题栏与窗口控制

辅助窗口与主窗口用同一套 chrome：Windows/Linux `frame: false`，macOS `titleBarStyle: 'hidden'` + `trafficLightPosition`（保留红绿灯）。标题栏由 renderer 画（`AuxiliaryTitleBar`，复用主 `TitleBar.module.css`），因此能跟随 `--vscode-titleBar-*` 主题变量；原生 frame 由 OS 上色，做不到这一点。

- `prepareOpen` 把当前主 document 的 `--vscode-titleBar-activeBackground` 作为 `backgroundColor` 传给 main，避免窗口显示前的闪白/闪黑；主题变化后 CSS 变量会随主题服务镜像进辅助 document。
- 非 macOS 窗口按钮走 `WindowControlsView`（无 DI 的纯展示组件，主/辅共用），最小化/最大化切换经 `IAuxiliaryWindowsService.minimizeWindow/toggleMaximizeWindow` IPC 到 main；关闭仍走 `requestClose`，保留脏编辑器回迁事务。标题栏本身是 `-webkit-app-region: drag`，双击最大化交给 Electron/OS 的原生 caption 行为，不要给 `<header>` 挂 `onDoubleClick`（drag 区收不到指针事件，按钮上的双击反而会冒泡上来）。
- main 侧在 `maximize` / `unmaximize` / 全屏事件上立即 `emitState`（不 debounce），否则自绘的最大化/还原图标要等 500ms 的几何防抖才更新。
- **原生标题按窗口计算**：`document.title` 是窗口自己的标题（`{活动编辑器} — Editor Window`，空窗口为本地化的 `Editor Window`），由 `AuxiliaryTitleBar` 跟随活动编辑器与标签重命名同步。服务建窗时只写空标题；`mirrorDocumentChrome.syncChrome` **不得**把主窗口标题复制过来（同一份 workspace 标题会让所有辅助窗口看起来一模一样，且覆盖掉编辑器名）。

## 跨窗口激活与焦点

**`IEditorGroupsService.activateGroup` 只改 renderer 激活态，不移动原生窗口焦点。** 只调用它会出现"目标 tab 已高亮、键盘输入仍在原窗口"的现象（Alt+←/→、Ctrl+Tab、Ctrl+P 的旧 bug 即此）。

**聚焦窗口与打开落点是两个独立状态**（对齐 VSCode「文件打开在最后使用的编辑器窗口」）：

- **键盘所属窗口**（`WorkbenchWindowService.activeWindow`，决定输入和窗口命令归属）只跟随该 document 实际收到的输入或原生焦点：`WorkbenchWindowService` 在每个窗口的 `window` 上以 capture 阶段监听 `keydown` / `pointerdown`（早于 Vim/方向导航的 capture 监听，输入入口先恢复所有者），并监听原生 `focus`；辅助窗口的 main `onDidChangeWindowState` 只在 `isFocused === true` 时调用 `noteKeyboardOwner`，`false`（窗口失焦/应用整体失焦）不改变归属——此时没有工作台窗口接收按键。`focusin`、程序化聚焦和激活请求都不算取得键盘：后台窗口可以先选好下一个焦点目标，键盘仍在原窗口。
- **聚焦 part / 聚焦组**（`IEditorGroupsService.activePart` / `activeGroup`）：当前拥有键盘焦点的编辑器表面。「活动编辑器」类操作全部读它——Ctrl+W、Ctrl+S、分屏、关闭组、Pin、Escape 回编辑器、`activeEditor*` context key、标题栏、组/标签高亮。它跟随**键盘所属窗口的 part**：每次取得键盘都会经 `onDidAcquireKeyboard` 把 part 重设为该窗口的 part（重复输入同一窗口也会触发），所以后台命令程序化激活的 part 不会在下一键继续生效；辅助窗口整窗即编辑器，取得键盘时同时把 open target 切回自己；主窗口还承载侧栏/面板，因此 window→part 桥在主窗口获得焦点时只切 activePart（`updateOpenTarget: false`），主 part 也由 `EditorArea` 根节点的 capture `pointerdown/focusin` 激活（`preserveFocus: true`；`focusin` 仅在该 document 是活动文档时生效，后台窗口的程序化聚焦不重定向 part/open target）。
- **打开落点**（`openTargetPart` / `openTargetGroup`；`activeGroupForOpen` = `openTargetPart` 的锁感知组）：**最后使用的编辑器表面**，所有打开入口（`IEditorService.openEditor`、`ensureSideGroup` 默认源、预览/侧开/会话 reveal）都读它而不是 activeGroup。只有显式编辑器表面激活才移动它：辅助窗口激活、`EditorArea` 的 capture 监听传 `{ updateOpenTarget: true }`；主窗口仅因 Alt+Tab 获得焦点**不移动**（桥传 `false`）。所以「辅助窗口编辑 → 回主窗口 Explorer 打开」仍落辅助窗口，点主窗口编辑区才把落点也切回主窗口。**不要**按调用点逐个改打开目标——打开型入口统一读 open target，命令型统一读 activeGroup。
- **视图目标**（`IEditorViewTargetService`，`services/editor/EditorViewTargetService.ts` 的 `targetGroup` / `targetEditor`）：信息型 View（Outline、Timeline、Explorer auto-reveal、@ / @:、Session Changes / Sessions）的数据源，取值 = `openTargetGroup` 的组与活动编辑器。它同样**不随窗口焦点移动**：Alt+Tab 回主窗口、点主窗口侧栏后 Outline 仍显示辅助窗口编辑器的内容；点主窗口编辑区（`EditorArea` capture）才切回。命令/context key/标题栏继续读 activeGroup，两者不可混用。
- **打开后定位必须用 `openEditor` 的返回值**：`IEditorService.openEditor` 返回实际拥有 tab 的实例（同一身份已在落点组打开时为已有实例，调用方新建的 input 已被 dispose）。不要用 `activeEditor` 当 reveal 目标——它跟随聚焦 part，恰在「辅助窗口是落点、主窗口是焦点」时指向另一个窗口（搜索结果 Enter 曾因此只打开不跳转）。统一走 `openEditorAndReveal`（`services/editor/revealEditorPosition.ts`）。
- 落点与焦点分离后，`onDidRemoveWindow` 必须同时兜底两者（salvage 关窗保留 part 时回落主窗口）；open target 的静默回落（关窗/自动收组/恢复）**不 fire** `onDidActivateOpenTargetGroup`，否则关闭动作会把窗口拉到前台。

**`setKeyboardOwnerPart(part, options?)`** 是输入入口恢复命令目标的专用入口，不移动原生窗口焦点。每次调用都会更新该 part 的激活基线（activeGroup、`activationId`、组激活修订）；当该 part 正拥有键盘且是 activePart 时，窗口内的活动编辑器切换（`onDidChangeModel` 的 `active` 事件）、activeGroup 变化和组激活会持续刷新基线——这些是用户在当前窗口内真实发生的操作，窗口仅重新获得键盘时（基线未变，或离开期间只是关闭导致的自动激活）写入 `preserveFocusOnActivation(true)`，不抢窗口内现有 DOM 焦点；离开期间发生过显式 open/reveal/组激活时保留当时写下的 focus 意图，供晚挂载编辑器读取。若离开期间最后一次是显式组激活，以该组当前 `lastActivationPreservedFocus` 为准，不再读取更早自动激活留下的 `lastActivationWasOpenIntent`，否则会覆盖显式 reveal 写下的 `preserveFocusOnActivation(false)`。`options.updateOpenTarget` 只对辅助窗口（整窗都是编辑器表面）传 `true`，让重复输入也把被后台命令改走的 open target 恢复回来；主窗口侧栏/面板取得键盘时传 `false`，打开落点由活动文档内的 `EditorArea` capture 更新。`activateGroup` 的路径同理，不改变原生窗口焦点。

**`activateGroup(group)` 语义**：tab 点击、Ctrl+Tab、`revealEditor` 等只更新 part 内部 activeGroup 与打开落点（`IEditorPartHost.activateGroup(part, group, previousGroup)`），**不移动聚焦 part**。窗口前置由 `EditorGroupView` 的聚焦 effect 负责：以 `isActiveGroup || isOpenTargetGroup` 触发（订阅 `onDidActivateOpenTargetGroup`，跨窗口时调用 `focusGroup` 把窗口带到前台），**跨窗口前置后**清掉 `preserveFocusOnActivation`，避免窗口激活写入的 preserve 意图让晚挂载的 `FileEditor`/`DiffEditor`/`MergeEditor` 拒绝聚焦。`activateGroupAndFocus` 自己也要清（见下）——组此前既不是 active 也不是 open target 时，`EditorGroupView` 的清理分支走不到。后台自动激活（关标签、终端退出、外部删除）不算打开意图，不前置窗口。恢复路径（`workbenchFocusRestorer` 的回落组）仍先 `preserveFocusOnActivation(true)` 再激活。所以 Explorer Enter、侧开、搜索结果、终端/AI 链接等非预览打开都会把目标窗口带到前台；单击/Space 预览（`preserveFocus`）不抢窗口。

统一入口：

- `activateGroupAndFocus(group, ctx, editor?)`（`services/editor/activateGroupAndFocus.ts`）：若传入 `editor` 先 `group.setActive(editor)` → `activateGroup` → focusStack push → `IWindowFocusService.focusGroup(group)` → `preserveFocusOnActivation(false)` → `focusEditorInput(...)`。**用户显式 reveal**（历史导航、Ctrl+Tab、Ctrl+P、Git Graph、扩展 `showTextDocument` 等）统一走它；后台打开/`preserveFocus` 路径不请求窗口聚焦。`focusGroup` 只异步请求原生焦点，不再同步改写 part/preserve 意图；原生焦点确认与 DOM 聚焦允许任意顺序到达，键盘归属确认到达时 `setKeyboardOwnerPart` 通过激活基线判断出「离开期间发生过显式激活」，因此保留这里写下的 false，晚挂载的编辑器不会因迟到确认被改回 preserve 意图而拒绝聚焦（Ctrl+Tab 从辅助窗口切回主窗口后台 tab 后无光标）。`EditorGroupView` 的 open/activate 聚焦路径只在另一个 part 拥有键盘时请求窗口激活；应用整体失焦（`isFocused: false`）不产生窗口归属变化，因此窗口内的 open/reveal 只准备 DOM 焦点，不额外请求 OS 前台，用户切回应用后按键直接进入已准备的编辑器。
- `IWindowFocusService`（`services/windows/windowFocusService.ts`）：主窗口用 `IWindowsService.getCurrentWindowId()` + `focusWindow(id)`，辅助窗口用 `IAuxiliaryWindowsService.focusWindow(token)`；请求本身不改变键盘归属；只有目标窗口收到原生焦点或输入后，`WorkbenchWindowService` 才切换。同一窗口的重复请求在一次 IPC 在途期间会被合并；IPC 失败只记 debug，不让命令失败。请求**总是**下发，由 main 侧 `BrowserWindow.isFocused()` 去重（见下），renderer 不读 `document.hasFocus()` 判断原生焦点。
- `LayoutService.focusView/focusPart` 只在 `source: 'command' | 'user'` 时请求窗口聚焦；`'restore'` 与未指定来源绝不抢焦点。`focusPart(PartId.EditorArea)` 按全局 `activeGroup` 解析所属窗口（编辑器组可能在辅助窗口），再走 `activateGroupAndFocus`，不硬编码主窗口。
- `workbench.action.navigate*`（Vim `<leader>w h/j/k/l`）先走当前窗口的组间网格、再走主窗口的 parts，最后按屏幕方位找其它工作窗口（`services/focus/windowDirection.ts`）：主窗口 part 的视口 rect 先经窗口 `screenX/screenY` 换算到屏幕坐标，辅助窗口直接用原生窗口矩形；`document.visibilityState === 'hidden'`、已关闭、零尺寸窗口不作为候选（避免方向键把用户最小化的窗口弹出来）；窗口候选沿用 part 的规则（位于方向侧且垂直投影有重叠）。命中后：若目标是辅助窗口，聚焦其 `part.activeGroup`（整窗即编辑器）；若目标是主窗口，先用同一屏幕坐标 origin 在主窗口可见 Part 间再选一次最近的 Part（例如右侧 SecondarySideBar 的 Outline 会胜过 EditorArea），命中的不是 EditorArea 时走 `layout.focusPart(part, { source: 'command' })`（它会先 `focusMainWindow` 再恢复该 Part 上次的 View），否则回退聚焦 `part.activeGroup`。两者都不用全局 `activeGroup`（后者仍指向原窗口），空组再 `focusGroupBody` 兜底。
- `MainThreadEditor.$showTextDocument` / `WebviewService.revealHostPanel` 等扩展入口必须保留 `preserveFocus` 语义：传了 `preserveFocus: true` 就只激活组、不请求窗口聚焦。
- 自动揭示（错误日志、扩展后台调用 `showOutputChannel`）传 `source: 'restore'`，可移动主窗口内的 DOM 焦点但绝不把窗口拉到前台。
- **命令把焦点移入主窗口独占的界面必须请求原生焦点**：Panel / SideBar / 标签栏等 chrome 只在主窗口渲染。用户命令（包括从辅助窗口触发）要让焦点进入这些界面时，必须走 `LayoutService.focusView/focusPart` 并带 `source: 'command'`；直接 `part.focus()` 或 `ITerminalManagerService.focus()` 只改 DOM `activeElement`，键盘仍留在辅助窗口。终端统一走 `services/terminal/terminalPanelFocus.ts` 的 `focusTerminalPanel(layout)`，输出面板走 `services/output/revealOutputPanel.ts`。`TerminalInstance` 的隐式 active 聚焦只在宿主 document 持有原生焦点时执行，避免后台 reveal 把全局 `terminalFocus` 误置为 true（否则 ``Alt+` `` 的 `when: '!terminalFocus'` 会静默拦掉终端聚焦命令）。
- **QuickInput 关闭时的焦点恢复不能抢回窗口**：`FocusScopeOverlay` 默认在卸载时把焦点还给打开前的元素，但 Ctrl+Tab 这类同步命令会在 React 卸载面板之前就完成跨窗口激活；随后这次恢复会触发主 document 的 focusin → 活动窗口被切回主窗口（落在主编辑区时活动 part 也会跟着切回）。`QuickInputPortal` 因此传 `shouldRestoreFocus`，仅在当前 active workbench document 仍是面板宿主 document 时才恢复。
- **窗口激活不是编辑器聚焦意图**：窗口取得键盘时 `AuxiliaryEditorWindowService` 调 `setKeyboardOwnerPart(part, { updateOpenTarget: !isMain })`（每次输入都会触发，重复输入同一辅助窗口也会恢复其 open target）；若离开期间该 part 的 activeGroup/激活状态没有变化（或只是关闭导致的自动激活），平台侧落到组的 `preserveFocusOnActivation(true)`，`EditorGroupView` / `FileEditor` 的自动聚焦据此跳过；若离开期间发生过显式激活，则保留那次激活写下的 focus/preserve 意图，不被迟到的原生焦点确认覆盖。否则激活链路会在 `focusView` 之后把焦点抢进编辑器（表现为"命令执行了，焦点却不在目标视图"）。这是意图区分，**不要用延时规避**。
- **后台文档的 Part 不算聚焦**：Part 容器的 `isFocused()` 读自己的 `ownerDocument.activeElement`，但失去 OS 焦点的文档会保留最后的 activeElement。凡是"当前是否聚焦在某 Part/视图"的产品判定（context key、`Ctrl+Shift+E` 等 toggle 命令）必须在 `isFocused()` 之外再要求该 Part 的 document 等于当前 active workbench document（`services/focus/partFocus.ts` 的 `isPartFocusedInActiveDocument`），否则在辅助窗口打字时主窗口会误判侧栏仍聚焦，命令执行成"关闭侧栏"而不是"显示 Explorer"。`FocusContextKeyContribution` 的 `Part.onDidFocus` intent 写入同样要求 part 属于活动 workbench document，避免后台文档里程序化 `part.focus()`（如 `space+e`）把全局 `sideBarFocus` / `editorAreaFocus` 翻成 true。
- **焦点竞争还来自两处细节**：`LayoutService.focusView` 的落点确认读元素自己的 `ownerDocument.activeElement`（主文档判定对辅助元素恒 false）；`_focusPart` 只在没有显式目标视图时才委派给该 Part 上次记住的视图，显式 `focusView(A)` 不能先打开/聚焦记住的视图 B。
- **复用辅助窗口的激活顺序与迁移一致**：`_openInReusedEntry` / `_focusAuxiliaryWindowShowing` 成功后走 `_activateWindowAfterMove`（`setActive → activateGroup → activatePart(preserveFocus) → focusWindow → preserveFocusOnActivation(false)`）；`activate: false`（Alt 打开但保留焦点）只抑制窗口聚焦与组/part 激活，copy/move 的底层转移仍可能切换组内活动标签；返回的真实 `group` 不受影响。**显式复用打开必须在最后一次窗口激活之后清掉 `preserveFocusOnActivation`**（该 helper 统一负责，`_activateReusedWindow` 另在 `finally` 兜底）：否则晚挂载的编辑器会把这次窗口激活当成「非聚焦意图」而拒绝聚焦，表现为新 tab 已在辅助窗口高亮、键盘输入却仍留在原处。

两个关键细节：

- **原生焦点去重放在 main**：共享 renderer 里的 `document.hasFocus()` 描述的是进程内最后一次 DOM 焦点，不是接收按键的原生窗口（辅助 `about:blank` 文档在后台也恒报 true）。所有窗口请求一律下发，main 侧用 `BrowserWindow.isFocused()` 去重（已聚焦且未最小化才跳过，避免 always-on-top 窗口闪烁）。`WorkbenchWindowService.activeWindow` 同样不用于原生焦点判定；它只在收到输入或原生焦点后更新。
- **异步命令必须在第一个 `await` 之前取完 `IWindowFocusService` / `IContextKeyService`**：`ServicesAccessor` 在首个 await 后失效。main 侧两个 `focusWindow` 都先 `restore()` 被最小化的窗口——Windows 上对最小化窗口 `focus()` 是 no-op，且两个 entry 的 `isFocused()` 去重都必须排除最小化，否则会跳过 restore 永远回不到前台。`WindowFocusService` 与 `EditorGroupView` 都不再读 `document.hasFocus()` 判断原生焦点。

## 测试与已知限制

- 核心 E2E：`apps/editor/e2e/specs/window/auxiliaryEditorWindow.spec.ts` 覆盖建窗、移动/复制、单编辑器/整组移回主窗口与菜单可见性、关闭、恢复、菜单归属、dialog 归属、ACP 会话菜单/图片预览/通知归属、窗口命令、标题栏主题跟随、跨窗口焦点（Ctrl+P / Alt+← / Ctrl+Tab、辅助窗口 Ctrl+Tab 回主窗口后台 tab 后光标/方向键可用）、聚焦窗口与打开落点分离（Alt+Tab 回主窗口后 Ctrl+W 关主窗口标签、打开仍落原辅助窗口）、辅助窗口内 `Ctrl+Shift+E` 不误关侧栏、quick-navigate 的改键释放与 `Ctrl+J/K` 归属、原生标题随编辑器更新、搜索结果 Enter 在已开/新开辅助编辑器中的跳转定位，以及 DnD；`move/copy into an open window` 覆盖移到/复制到已打开的辅助窗口、整组移到空窗口与 `explicitEmpty` 清理、`hasOtherEditorWindows` 门控，以及转移后目标编辑器持有 DOM 焦点（移动/复制/整组/移回主窗口）；`window/auxiliaryEditorWindowViewTarget.spec.ts` 用 markdown 标题大纲验证视图目标跨窗口跟随（侧栏聚焦不回切、点大纲项前置辅助窗口并 reveal、点主编辑区切回、关窗回退）；`window/auxiliaryEditorWindow.monaco.spec.ts` 用真实 tsserver 验证 hover 落在辅助文档；`window/auxiliaryEditorWindow.realm.spec.ts` 用真实辅助窗口守护跨 realm 判定（tooltip、markdown Shift-drop、prompt drop overlay、配置浮层文档归属与焦点交还、代码块文件链接、代码块复制绕过失焦的 `navigator.clipboard` 走主进程剪贴板、webview iframe 消息桥在窗口间移动后仍双向可达）；`agents/chatLinkHintsAuxiliaryWindow.spec.ts` 守护聊天 Alt+F 标签跟随 active document（切到辅助窗口后不得再画回主窗口 session）。owner-window 与 clipboard helper 的单测在 `packages/workbench-ui/src/__tests__/`；find 高亮写入 owner registry 的单测在 `useFindInContainer.test.tsx`。服务层单测在 `services/windows/__tests__/auxiliaryEditorWindowService.test.ts`（含 `move/copy into an existing window` 的拒绝矩阵与 view-state 迁移），`EditorViewStateCache.test.ts` 守护跨组复制，`actions/__tests__/auxiliaryEditorActions.test.ts` 守护菜单门控与选择器过滤。
- **DevTools 属于主 renderer**：辅助窗口共享主窗口的 JS realm 与 webContents，`toggleDevTools` 只能打开主窗口的开发者工具，无法按辅助窗口分别打开。这是同 renderer 架构的直接结果，不是遗漏；要按窗口调试需等辅助窗口拥有独立 renderer。
- **Monaco 平台容器按活跃窗口解析**：`monacoWorkbenchLayoutService.activeContainer` 跟随当前活跃 workbench 文档，`containers` 汇总各窗口的 `#root`；monaco 自带的 quick input（Go to Line / Go to Symbol / Go to Match、change tab size 等）与无显式容器的 context view 因此在焦点窗口打开并持有输入焦点。`mainContainer` 仍固定主窗口——它是 monaco 全局无障碍类名与剪贴板兜底监听的锚点，也是辅助窗口 unregister 时 quick input 的兜底 reparent 目标。新增依赖 `activeContainer` 的平台浮层不再假设主窗口。
- **Monaco 活跃文档按最后聚焦窗口解析（vendored patch）**：同一 renderer 下 Electron 对主文档与每个辅助 `about:blank` 文档同时报 `document.hasFocus() === true`，monaco 原生 `getActiveDocument()` 取「第一个 hasFocus 的文档」永远命中主窗口，辅助窗口编辑器因而永不满足 `editorTextFocus`。典型症状：peek 的 Escape 绑定 `referenceSearchVisible && (editorTextFocus || !inputFocus)` 在焦点回到辅助窗口宿主编辑器后不匹配（EditContext 宿主被 `isEditableElement` 算作 input，`inputFocus=true`），Esc 关不掉内联 peek，主窗口正常。`patches/monaco-editor@0.55.1.patch` 在主、辅助文档的捕获阶段用 `focus` / `pointerdown` 更新活跃窗口：`focusin` 晚于 EditContext 自身的 `focus` 处理器，而再次点击仍是 `activeElement` 的输入框根本不会产生新的焦点事件。回归用例 `e2e/specs/window/auxiliaryWindowPeekEscape.spec.ts`（移除补丁后必失败）。
- **ContextKeyService 必须补挂构造前已注册的窗口（vendored patch）**：monaco 原生 `ContextKeyService` 构造时只给 `mainWindow` 挂 `FOCUS_IN`，其余窗口靠 `onDidRegisterWindow` 补挂。启动恢复的辅助窗口在 React 挂载前就 `registerWindow`，而 Eager 的 `ContextKeyService` 随首个编辑器挂载才构造，它们永久缺监听：`inputFocus` 卡在主窗口最后的值，引用树获焦（`editorTextFocus=false`）时 peek 的 Escape 规则 `... || !inputFocus` 不匹配，ESC 静默无效；运行时新建的辅助窗口正常。补丁让构造时遍历 `getWindows()` 补挂并继续订阅未来窗口。回归用例：`auxiliaryWindowPeekEscape.spec.ts` 的 `restored auxiliary window`（Vim 开启 + 引用树焦点），单测 `contextKeyServiceMultiWindow.test.ts`。
- **直接运行 Monaco action 前必须聚焦目标编辑器**：standalone quick input 的 `activeService` 只认 `getFocusedCodeEditor()`，焦点在窗口控件、树等非编辑器元素上时，`editor.action.gotoLine` / `editor.action.quickOutline` 会抛 "Quick input service needs a focused editor to work."。本仓有两类绕过 VSCode `EditorAction` 包装的入口：命令面板的 monaco 项（`CommandsQuickAccessProvider` → `editor.getAction().run()`）和 `CommandsRegistry` 镜像命令（`monacoActionsBridge` → `editor.trigger()`）。二者都不会碰焦点，执行入口必须像 `gotoLocationActions` 一样先 `editor.focus()`；`getFocusedCodeEditor() || getActiveCodeEditor()` 只解析目标编辑器、不改变焦点，兜不了底。
- 跨窗口焦点用例在 main 进程猴补 `BrowserWindow.prototype.focus/showInactive` 记录焦点请求，再断言最后一次请求指向辅助窗口（`about:blank`）。静音 E2E 下 `focusWindow` 走 `showInactive()`，窗口不真正抢焦点，也不派发原生 `focus`；断言"请求后完成归属切换"的用例调用 `pages/auxiliaryWindow.ts` 的 `grantNativeFocus(page)` 显式派发 DOM `window` 的 `focus` 事件。该 helper 只触发渲染器 window listener（`noteKeyboardOwner`），不经过 main 的窗口状态 IPC，也不触发旧窗口 `blur`；main 侧 `isFocused` 去重与状态路径另有 `WindowMainService` / `auxiliaryEditorWindowService` 单测覆盖。`@regression` 的 `space+e` 场景（`auxiliaryEditorWindowNavigation.spec.ts`）用它验证：确认前辅助窗口仍处理 `j`；确认后主窗口 Explorer 的第一次 `j` 真正移动树选中行（Explorer 先 auto-reveal 了辅助窗口的 a，三个文件下确认后从 a 移到 b），且主编辑器光标保持 line 2。
- Playwright/CDP 不能发起跨两个 BrowserWindow 的原生 OS 拖拽。跨窗口 DnD 用例把 `DragEvent` 合成进真实 React 树：处理器、共享 DragSession、screen 几何、IPC 建窗与编辑器迁移都真实执行，但**不是**原生 OS 拖拽测试；没有用探针直接调 `moveEditorToNewWindow` 冒充拖拽。
- 拖出建窗的落点断言按 main 侧同样的"工作区可达范围"公式校验，避免把窗口管理器的边缘裁剪误判为产品错误。
