# 前台等待反馈（Pending Activity）

编辑器里「点击 → 等磁盘/子进程/网络 → 才有结果」的操作，必须有挂在**触发对象或即将出现的目标**上的反馈；失败可见、可重试，取代与取消语义明确。本文是这套约定的单一入口。

## 两条形态

| 形态                             | 何时用                                                                                                  | surface                                   | 表现                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------- |
| 导航（先建目标后填内容）         | 目标已知：打开文件/预览/图片/diff、Compare Files、自定义编辑器/webview 宿主                             | `tab:<inputId>` + `pane:<inputId>`        | 标签立即出现（图标转 `Spinner`），内容区先占位，取到后填入        |
| 原地动作（触发对象就地 pending） | 目标未知或动作不产生新 tab：markdown 链接、commit/change 行、SCM 行、graph 刷新、远程目标行、列表首载等 | `item:<scope>:<id>` / `link:<scope>:<id>` | 被点的行/按钮/链接就地 spinner 或 `aria-busy`；视图面板可显示骨架 |

命名助手都在 `apps/editor/src/renderer/services/pending/pendingActivityService.ts`。scope 用所属域（`markdown`、`gitGraph`、`perforceGraph`、`scm`、`commitChanges`、`remoteTarget`、`remoteRecent` 等），id 用稳定身份（input id、resourceUri、hash、change id 或调用方生成的消息 id）。

## 基座

- **`IPendingActivityService`**（renderer 单例，`services/pending/pendingActivityService.ts`）
  - `run(spec, task(signal))`：登记一次活动并在成功/失败后自动清理 surface。同 `key` 复用同一个 in-flight promise；同一 surface 上的新活动会取代旧活动（旧 `signal` abort、旧的 promise 以 `PendingActivityCancelledError` reject，调用方用 `isPendingActivityCancelled` 忽略）。
  - `begin(spec)` / `end(key)`：两阶段写法，给「命令 A 先建占位 tab、后续由命令 B 填充」的跨命令流程用（如 `_workbench.openPendingDiff` → `_workbench.openDiff` / `_workbench.closePendingDiff`）。
  - `cancel(key)`：按 key 中止并清理未完成的活动（abort signal、reject `PendingActivityCancelledError`、清 surface）；不存在时 no-op。用于用户取消选择/切换目标时显式撤掉旧请求（如 graph 选 change）。
  - spec：`key`、`surfaces`、`label`、`delayMs`、`escalateAfterMs`、`cancellable`。
- **React 桥**：`usePendingActivity(surfaceId)`（`workbench/pending/usePendingActivity.ts`，`useSyncExternalStore`）；无服务时返回 `undefined`，组件按无 pending 降级。
- **占位组件**（`packages/workbench-ui/src/feedback/pending/`，经 `@universe-editor/workbench-ui` 导出）：`LoadingPlaceholder`（Spinner + 具体文案，`role="status"`）、`Skeleton`（骨架行，`aria-hidden`）、`ErrorPlaceholder`（标题 + detail + Retry，`role="alert"`）、既有 `Spinner`。
- **错误通知 + Retry**：`notifyActionError(notification, title, error, retry?)`，生成 sticky Error 通知，Retry 动作重跑同一操作。

## 时序与升级

- **0ms**：新出现的 tab/pane 立即显示占位；显式点击触发的原地动作（SCM 行等）传 `delayMs: 0`。
- **150ms（默认）**：行内/链接类 pending 等 150ms 再显示，避免快操作闪烁。
- **升级**：只有显式传 `escalateAfterMs` 才升级（常用 `1000`）。升级调用 `IProgressService.withProgress`：普通走 `ProgressLocation.Window`（状态栏，无取消），`cancellable: true` 走 `ProgressLocation.Notification`（带取消按钮）。受 `escalateAfterMs` 约束，`delay` 为 `max(delayMs, escalateAfterMs)`。
- **已自带进度的命令不重复升级**：如 `RemoteTargetsView` 对 `ConnectToHostAction` / `ConnectToWslAction` / `OpenFolderOnHostAction` / `ResumeConnectionAction` / `OpenWorkspaceInCurrentWindowAction` 只保留行内 pending，不再 `escalateAfterMs`，进度由命令内部的 `withProgress` 负责。
- **取消语义诚实**：Notification 取消只 abort `signal`、清理 surface 并 reject；后端不支持中断时不假定其回滚。
- **文案**：写具体动作 + 对象（`Fetching change 12345 from Perforce…`、`Opening foo.md…`），不用泛化 `Loading…`。

## 失败与取代约定

- 编辑器内容加载失败在目标内显示 `ErrorPlaceholder` + Retry（FileEditor、MarkdownPreviewEditor、ImageEditor、DiffEditor 等），不叠加 toast。
- 动作失败：就地 pending 清除后 `notifyActionError`；可重试的操作传 Retry 回调。
- 后台刷新失败：**保留旧数据**并弹错误通知（Extensions 搜索/刷新、Explorer 刷新、Timeline load more、Graph revalidate 等），不把旧数据当新对象展示。
- 切换对象（选 change、切仓库、切文件）：先清旧 payload/行，进入目标面板骨架或行 pending；请求带代次/seq 守卫，新请求取代旧请求，晚到的旧结果丢弃。
- 列表首载快速路径：优先由目标已有数据决定是否显示占位；无法拿到目标数据时用 `LoadingPlaceholder`（如 Sessions 列表用 `hydrating` observable）。

## 已接入场景

**编辑器内容**

- `FileEditor`（本地/远端文件读失败不再吞错）、`MarkdownPreviewEditor`、`ImageEditor`、`HtmlPreviewEditor`、`CustomEditorHost`、`WebviewPanelHost`、`DiffEditor`。
- `EditorGroupView` 读 `tab:` surface 显示标签 `Spinner` / `aria-busy`。
- `DiffActions`：`_workbench.openPendingDiff` 先建 pending diff tab，`_workbench.openDiff` 填充并在所有退出路径 `end` pending，`_workbench.closePendingDiff` 用于失败/无可展示内容时关闭并提示。`fileCompareActions`、git `Repository.openChange`、p4 `openGraphFileDiff` 走两阶段打开。
- `OpenDiffAction` 支持 `modifiedUri`（跨文件比较身份）。

**Markdown**

- 预览链接（`useMarkdownFileLink` + `MarkdownView`）：`link:markdown:<linkId>` 就地 pending，`delayMs: 150`、`escalateAfterMs: 1000`、`cancellable: true`；工作区搜索阶段可取消，失败可见。
- Markdown 文件引用（`markdownFileReferencesActions`）：`ProgressLocation.Window` + `delay: 150`。

**视图内切换与动作**

- Commit Changes：graph 选中/点击显示 panel 骨架与行 pending（`COMMIT_CHANGES_PANEL_SURFACE`），清空旧 payload，失败 `ErrorPlaceholder` + Retry，`graphFollow` 同 surface 取代。
- Git / Perforce Graph：commit 行 pending、切仓库/刷新/load more 的按钮与列表态、失败通知 + Retry；p4 `load` 的 loading 结束按代次判断。
- Timeline：切文件清空旧列表并进入加载态，load more 带 busy 防重入，失败通知；ExtensionEditor readme 切条目重置 + `LoadingPlaceholder` / `ErrorPlaceholder`；Sessions 首载 `hydrating` 显示加载占位；Perforce Sync History 刷新/加载更多 busy；Explorer 刷新按钮 spinner + 失败通知；Remote Targets / Remote recent 行 `pendingItemSurface` + `RemoteRow busy`；SCM 文件行动作行级 pending + 错误通知；Extensions 搜索/刷新失败可见并保留旧结果。

**长任务收口**

- 打开文件夹/远程 recent：`services/workspace/openFolderWithProgress.ts` 统一 `withProgress(Window)`；远程 URI 用 `IRemoteConnectIntentService.begin/end`（refcount，支持嵌套）登记连接意图，首次建连期间状态栏显示连接中。用于 Open Folder / Open Recent / Open Workspace in Current Window / Welcome recent / Remote Explorer。
- `ResumeConnectionAction`：`withProgress(Window)` + connect intent begin/end（finally 保证清理）。
- `RestartExtensionHostAction`：`withProgress(Window)` 包 `refreshExtensions()`，失败 `notifyActionError` + Retry。
- VSIX 安装：`InstallExtensionFromVsixAction` 与拖放入口 `ExtensionsWorkbenchService.installVSIX` 均包 `withProgress(Window)`。
- TypeScript 扩展 `typescript.restartTsServer`：`window.withProgress(Window)`。

**Agent**

- `ChatBody`：初始连接（`status === 'connecting'` 且无 `recoveryState`、非历史回放）显示 `SessionConnectingBar`（`data-testid="acp-session-connecting"`）；热重连仍由 `RecoveryBar` 表达，不叠加。
- 排队 prompt：`AcpSession.queuedPromptMessageIds`（`IAcpSession` 可选 observable，缺失按空集处理）在连接未就绪时入队添加、开始 dispatch 时移除、失败/关闭时清空；`UserMessageItem` 与 `StickyUserMessageBar` 显示 `QueuedPromptIndicator`（`data-testid="acp-user-message-queued"`）。

## 新增场景怎么接

1. **目标已知的导航**：先打开目标 tab/pane（扩展命令走 `_workbench.openPendingDiff` 或渲染层先 `openEditor`），随后 `pendingActivity.begin({ key, surfaces: [pendingTabSurface(id), pendingPaneSurface(id)], label, delayMs: 0, escalateAfterMs: 1000 })`，完成 `end(key)`/失败 `closePendingDiff`；或直接在组件 effect 内用 `pendingActivity.run({ ..., delayMs: 0 }, task)` 并在失败时设错误态。
2. **原地动作**：`pendingActivity.run({ key: 'scm-action:…', surfaces: [pendingItemSurface('scm', uri)], label: title, delayMs: 0, escalateAfterMs: 1000 }, execute)`，组件用 `usePendingActivity(surfaceId)` 驱动 `Spinner`/`aria-busy`/禁用；失败 `catch` 中忽略 `isPendingActivityCancelled` 后 `notifyActionError`。
3. **长任务且已有全局可见性需求**：直接用 `IProgressService.withProgress({ location: ProgressLocation.Window, title, ...(可取消 ? { location: ProgressLocation.Notification, cancellable: true } : {}) }, task)`；需要「deferred 进度条 + 后续完成」就用 `begin/end` 的 pending 升级，或直接调用 `withProgress` 并保留返回的 `Progress`。
4. **在 `withProgress` 外包了 pending 的场景**：不要再设置 `escalateAfterMs`，避免行内和状态栏双重进度。
5. **错误与重试**：编辑器内用 `ErrorPlaceholder onRetry`；动作/后台刷新用 `notifyActionError`（含 Retry 回调）；不要在 catch 里静默吞错。
6. **新增文案**：用户可见文案走 `localize()`，zh-CN 译文放 `apps/editor/src/shared/i18n/messages/zh-CN.ts`（扩展自己的 nls）。
7. **测试**：服务层测延迟/去重/取代/升级/取消（参考 `services/pending/__tests__/pendingActivityService.test.ts`）；组件测 pending/错误态与 `aria-busy`。

## 本批未做（需要后端支持或另立状态机）

- 远程连接、更新下载、agent 二进制下载的取消与真实进度。
- 文件复制/移动/删除、搜索 Replace All 的进度与取消。
- AI 历史会话「注册前空窗」、agent 二进制后台预取提示。
- TS 语言服务就绪后单次 LSP 请求的进度（Monaco 内部触发，无挂点）。
