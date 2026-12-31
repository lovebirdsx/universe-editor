# 手机网关（Mobile Gateway）

> 状态：**M1 已落地**（协议包、main 网关与配对、PC 设置页、手机 PWA 骨架）；
> **M2 只读镜像后端已落地**（协议 v2、每窗口会话桥、main 侧收件箱/会话聚合、`acp-view-model`
> 抽取）；**M3 交互后端已落地**（协议 v3：命令路由、审批仲裁、倒计时下沉、新建会话、
> 幂等与审计）；**M4 通知已落地**（协议 v4：共享 attention 信号、前台 WS 通知、Web Push / VAPID、
> PC 焦点抑制、通知偏好与深链）；**M5 打包与加固已落地**（`resources/mobile`、局域网自签
> HTTPS / 证书轮换与指纹、CSP / 审计轮转 / 连接与设备上限、Tailscale / WSL 文档与冒烟）；
> **M6 会话附件已落地**（协议 v6：图片 / 文件附件经 HTTP 上传到 PC 临时目录，图片走 ACP
> `image`、文件走 `resource_link`，时间线展示缩略图与文件卡）；**M7 Fork / Rewind / 侧边任务已落地**
> （协议 v6：非激活分叉与恢复、回退 dry-run 预览、侧边任务列表 / 打开 / 级联删除）；
> **M8 会话目录已落地**（协议 v7：历史会话搜索与恢复）；**M9 受信设备曾落地**（协议 v9：
> PC 逐设备授权高风险操作；v23 已整体移除，见 M18）；**M10 会话目录覆盖最近工作区已落地**（协议 v10：
> 历史目录同时读取已打开窗口与最近打开工作区的落盘历史，点击未打开工作区的行会自动开窗恢复）；
> **M11 手机交付已落地**（协议 v14：手机确认后把子 worktree 的提交交付到 main——预检、提交信息
> side task、临时树 cherry-pick、冲突 agent 解决、待推送、推送与 worktree 同步、撤销）；
> **M12 手机推送分支已落地**（协议 v16：把会话分支直接发布到远端，不改 main、绝不 force，
> 远端分支名可改为 `tasks/...`）；**M13 手机会话目录删除已落地**（协议 v18：历史行可由手机删除，
> 仅限 PC 已打开窗口所属行；live 行仍走既有删除链路）；**M14 新建会话支持工作区内子目录已落地**
> （协议 v21：只读命令 `listDirectory` 逐级浏览，`newSession.workspace.relativePath?` 指定会话
> cwd；范围仅工作区内）；**M15 新建会话目录记忆与项目根已落地**（协议 v22：只读命令
> `getNewSessionOptions` 读取工作区上次创建目录与 `acp.projectRoots`，目录 Sheet 顶部提供
> 「项目根」快捷区）；**M16 手机 `#` 两步引用已落地**（协议 v22：`commit` / `chatContext`
> 搜索入口与 `resolvePromptRef`，commit 走手机列表，扩展在 PC 弹选择器后回传结果）；**M17
> 会话内参数配置已落地**（协议 v23：只读 `getSessionSettings` + 子模型写入 / 立即重启 +
> 会话级 MCP 启停，见 §6h）；**M18 手机权限与 PC 一致已落地**（协议 v23：移除设备 trust，
> 手机可直接切换 bypass 与持久授权，见 §8）；**M19 手机后台常驻已落地**（托盘、关窗隐藏、
> 后台模式下的隐藏开窗、空闲回收、登录自启与 `--background` 无窗口启动，见 §2 / §11 / 决策 16–23）。
> 相关阅读：远程开发见 [remote-dev.md](remote-dev.md)，WSL 下的 e2e 环境见
> [wsl-e2e.md](wsl-e2e.md)，ACP 会话层见
> [renderer/services/acp/CLAUDE.md](../../apps/editor/src/renderer/services/acp/CLAUDE.md)。

## 1. 产品定位与范围

手机是 PC 编辑器里 ACP agent 会话的**遥控器**：不跑 agent、不存会话、不做第二套 agent 运行时。
编辑器**进程**完全退出时手机才离线；开启后台模式后关闭窗口只是隐藏到托盘，窗口里的 renderer、
会话与网关都继续运行，手机保持在线。手机不接管执行。

| 维度     | 定位                                                                |
| -------- | ------------------------------------------------------------------- |
| 形态     | PWA，由 PC 编辑器内置网关提供页面；手机浏览器打开后「添加到主屏幕」 |
| 数据归属 | 会话、agent 进程、工作区全部留在 PC；手机只持设备凭据与本地缓存     |
| 核心场景 | 离开工位后收到审批/提问，远程看一眼、批一下、发一句话               |
| 离线语义 | 编辑器**进程**退出才整体离线；后台模式下关窗只是隐藏，仍在线；手机不做离线队列与本地执行 |

**第一期界面**

| 界面         | 内容                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------- |
| 收件箱       | 按待审批 / 运行中 / 已完成 / 出错分组；显示 agent、工作区、PC 在线状态                            |
| 会话页       | 摘要优先；工具调用默认折叠；diff 只读；可发 prompt、停止、切换模式与模型                          |
| 审批底部卡片 | 权限请求 + elicitation；先到先得，双端只有一次生效                                                |
| 新建会话     | 选 agent、工作区；可在工作区内逐级选择会话子目录                                                  |
| 输入附件     | 会话输入框可拍照 / 选图 / 选文件；图片作为 ACP `image`，普通文件以 PC 本地 `file:` URI 交给 agent |
| 通知         | 仅「等待审批 / 提问 / 完成 / 出错」四类                                                           |

**第二期**：语音输入、多台 PC 切换、中转服务器（脱离局域网/ Tailscale）。

**明确不做**：文件内容浏览 / 编辑、终端、MCP 定义与供应商配置的新建 / 编辑、扩展管理。手机可做
**会话内**参数配置（v23）：选择子模型、启停本会话的 MCP server（只写会话白名单，不改定义），
见 §6h。新建会话支持在工作区内逐级选目录（v21），并默认继承该工作区上次创建会话的目录、快捷
选择 `acp.projectRoots`（v22），但手机不读写文件内容、不接触绝对路径。

**设计依据（竞品共识）**：移动端只做监工 / 审批 / 验收 / 通知；首屏是任务收件箱而不是会话列表；
ACP 生态目前没有成熟的移动客户端，因此协议与 view-model 需要自建。

## 2. 架构

```
手机 PWA ──HTTPS / WSS──▶ main：MobileGatewayMainService
                          配对 / 设备凭据 / 审计 / 收件箱聚合 / seq 补齐 / 推送
                                │ 每窗口一条反向通道（ServiceChannels.MobileBridge）
                                ▼
                        各窗口 renderer：MobileBridgeService
                          订阅 IAcpSessionService / IAcpSession observables
                          → 快照 + 增量；命令映射到现有方法
```

**网关放 main**：

- renderer 沙箱不能监听端口；
- 需要跨窗口汇总收件箱；
- 需要调用 `IWindowMainService.getOpenWindowInfos` / `openWindowForFolder` 查窗、开窗；
- 必须跨 renderer 重载存活，设备连接与 seq 不能随页面刷新丢失。

**桥放 renderer**：会话状态与权限 Promise 只存在于 renderer（见
`apps/editor/src/renderer/services/acp/CLAUDE.md` 的跨进程边界），桥只做投影与命令转发，**不复制状态**。
main 侧不直接读 `AcpSession`。

**后台常驻（M19）**：`BackgroundModeMainService` 拥有托盘与「关闭窗口后保持后台运行」判定，**不直接
操作 BrowserWindow**——窗口服务经窄接口 `{ isActive, shouldHideOnClose }` 读取它（两者固定顺序构造，
避免循环依赖）。后台模式 = 网关启用（`gateway.json` 的 `enabled` 或 `UNIVERSE_MOBILE_GATEWAY=1`）
且 `keepRunningInBackground` 为真，并且托盘创建成功（E2E 下以主进程探针放行）。激活时建托盘、启
30 秒空闲扫描；停用时先恢复全部隐藏窗口再销毁托盘，若已无窗口则创建主窗口，杜绝「无窗口又无
托盘」的隐形进程。关窗只隐藏不销毁窗口，因此 renderer、ACP 会话与网关都继续运行；详见 §11 工程
结构与决策 16–23。

**通道与注册**：

- 新增 `ServiceChannels.MobileBridge`（`apps/editor/src/shared/ipc/channelNames.ts`），不扩展
  `RendererSessions` / `sessionSwitcher`——后者是 Alt+S 会话切换器的窄契约
  （`apps/editor/src/shared/ipc/sessionSwitcher.ts`），语义与生命周期都不同。
- renderer 侧照 `apps/editor/src/renderer/main.tsx` 中 `RendererSessions` 的
  `ProxyChannel.fromService` 方式注册桥服务；main 侧照
  `apps/editor/src/main/ipc/registerMainServices.ts` 的 `toService` 绑定。
- 窗口创建时由 `apps/editor/src/main/services/window/windowScopeFactory.ts` 把该窗口的桥句柄交给网关，
  网关按 `windowId` 维护反向通道与 renderer epoch。

**按订阅启停**：没有手机订阅时，桥不序列化 timeline、不计算增量、不发 IPC。会话本身仍按原有
16ms / 64ms 批次更新，桥只在存在订阅者时挂接。

## 3. 会话桥：快照与增量

**数据源**（全部来自 renderer 现有 observable）：

| 数据                   | 来源                                                                        |
| ---------------------- | --------------------------------------------------------------------------- |
| 会话集合与活跃会话     | `IAcpSessionService.sessions` / `activeSession`                             |
| 时间线、消息、工具调用 | `IAcpSession.timeline` / `messages` / `toolCalls`                           |
| 计划                   | `IAcpSession.plan`                                                          |
| 状态与展示状态         | `status` + `computeSessionDisplayStatus`（`session/acpSessionStatus.ts`）   |
| 待审批 / 待提问        | `pendingPermission` / `pendingElicitation`                                  |
| 配置、用量、只读、路径 | `configOptions` / `usage` / `readOnly` / `cwd` / `authority`                |
| 斜杠指令               | `IAcpSession.availableCommands`（agent 通告的 `available_commands_update`） |
| 收件箱分组             | `statusBucketFor`（`session/acpSessionFilterService.ts`）                   |

`statusBucketFor` 已把展示状态折叠为四档，正好对应收件箱四组：
`input_needed` → 待审批，`in_progress` → 运行中，`completed` → 已完成，`failed` → 出错。

**DTO 规则**：协议 DTO 必须纯可序列化——不能携带 `resolve` / `cancel` 函数、observable、URI 类实例。
服务端在序列化前把 observable 读成值；客户端拿到的只是快照。

**增量**：

- 所有增量按 `id` 幂等 upsert；客户端重复收到同一条不产生重复行。
- 流式文本只发 `append`；当前缀不匹配（rewind、replay、终端输出头部截断）时改发 `textReplace`。
- 工具调用与消息的详情不随主列表下发，见下文「大内容裁剪」。

**节流**：

| 层级     | 节奏                  | 说明                                                                                |
| -------- | --------------------- | ----------------------------------------------------------------------------------- |
| 会话状态 | 已有 16ms / 64ms 批次 | 重负载流使用 64ms（`acpSession.ts` 的 `STREAM_BATCH_MS` / `STREAM_HEAVY_BATCH_MS`） |
| 桥合帧   | 约 50ms 一帧          | 重流（replay / 大量 append）放宽到约 100ms                                          |
| 单帧体量 | < 1MB                 | `MAX_SERVER_FRAME_BYTES`；超限快照丢弃最早 timeline 项并标记 `truncated`            |
| 出站队列 | 每连接 1MB            | `ws.bufferedAmount` 超限时丢弃中间增量，回 `resync_required{scope:'session'}`       |

**大内容裁剪**：

| 内容               | 主列表下发                                          | 详情按需                                            |
| ------------------ | --------------------------------------------------- | --------------------------------------------------- |
| 工具调用           | preview（≤1KB）+ `hasDetail` + diff 增删行数        | `getToolCallDetail`，上限复用 `acpContentLimits.ts` |
| 消息               | 正文 + `hasNonText`；`memoryTrimmed: true` 时无正文 | M2 无消息详情命令                                   |
| diff               | 统计信息                                            | M2 无 diff 详情命令                                 |
| 附件               | 元数据（id / kind / name / size）                   | 手机按 id 经 HTTP 懒加载，WS 不下发 base64          |
| 已被内存裁剪的内容 | `memoryTrimmed: true`                               | 显示「内容已释放」，不重新拉取                      |

## 4. 协议

**包位置**：新建 `packages/mobile-protocol`。运行时**零依赖**，SDK 侧只用 `import type`。

- 不放 `packages/primitives`：primitives 有零依赖红线与 URI 内核定位，塞协议会污染其职责。
- 不放 `packages/platform`：PWA 不应依赖编辑器内核，也不应把 Electron/Node 语义带进浏览器。

**版本与握手**：`MOBILE_PROTOCOL_VERSION = 31`（v2 增加会话镜像帧；v3 增加交互命令、`requestId`、
`allowedOnMobile`、`permission_cleared` 元数据与命令幂等；v4 增加 `notification` 边沿、Web Push
订阅、`client_state` 可见性与通知偏好；v5 增加工具卡的 `subagent` / `requiresUserDecision` 标记，
供手机端「仅消息」过滤对齐桌面语义；v6 增加附件（`sendPrompt.attachmentIds`、消息
`attachments`、`summary.imageSupported`、`attachment_not_found`）、fork / rewind / 侧边任务
（对应命令、agent 能力位、消息锚点与侧边任务关系字段）与 `closeSession` 命令；v7 增加会话目录
（`listSessionHistory` / `openSession`、`MobileSessionHistoryEntry` 与 `history` 能力位）；v8 增加
工作区 git 状态（`MobileWorkspaceCandidate.windowId?` / `gitDirty?`）与工具卡的 `startedAt` /
`durationMs` / `settleReason` / `syntheticDenial`（供手机端「仅消息」尾部当前进展行对齐桌面：
实时已运行时长、失败原因与上游中断判定）；v9 增加受信设备：`hello_ok.trusted` 与
`device_trust_changed` 帧；v10 让会话目录覆盖最近工作区：`MobileSessionHistoryEntry.windowId`
改为可选并新增 `folder?`，`openSession` payload 新增 `folder?` / `authority?`，网关在目标工作区
未打开时先自动开窗再恢复；v11 增加 agent 斜杠指令：快照 `availableCommands` 与
`available_commands_snapshot` 增量，供手机输入 `/` 时做内联补全；v12 增加消息图片：
`MobileTimelineMessageItem.images?` / `MobileMessageUpsertEvent.images?` 只下发
`{ index, mimeType, size, truncated? }` 元数据，字节经同源 HTTP `/api/sessions/image` 与
`/api/sessions/file` 按需读取（见 §7b）；v13 增加双端草稿同步：
`session_snapshot.draft`、`session_delta` 的 `draft_update` 事件、客户端 `draft_update` 帧与
`sendPrompt.draftImageIds` / `draftFileIds`（见 §7c）；v14 增加交付（`previewDelivery` /
`startDelivery` / `getDelivery` / `confirmDeliveryPush` / `retryDelivery` / `undoDelivery` /
`openDeliveryMainWorktree`、`MobileDeliveryPreview` / `MobileDeliverySummary` /
`MobileDeliveryDetail`、会话摘要的 `delivery?` / `deliveryAvailable?` 与四个 `delivery_*`
错误码，见 §6d）；v15 增加 `hello_ok.webBuildId`：网关从当前 `index.html` 的入口脚本名生成构建
标识，手机端与自身已加载的入口脚本名比对，不一致时提示刷新（协议版本不变时也能发现 PC 重建）。
v16 增加分支推送：`previewPushBranch` / `pushBranch`、`MobilePushBranchPreview` /
`MobilePushBranchResult` 与四个 `push_*` 错误码（只发布会话分支，不碰 main，见 §6e）；v17 让
光标 / 选区退出草稿协议：`draft_update` 删除 `baseRevision`、draft 删除 `caret`，origin 回显只作
ack（见 §7c）；v18 增加会话目录删除：`deleteHistorySession` 命令与 `{ durableId, windowId? }`
payload，只删除 PC 已打开窗口所属的历史行（未打开工作区的行无入口），live 行优先走
`deleteSession`（见 §6c）；v19 增加 `hello_ok.notificationPrefs`：握手时回传该设备已保存的通知
偏好（`enabled` / `kinds?` / `alwaysNotify`，含 `enabled:false` 的记录），手机端据此回填设置抽屉，
避免用默认值覆盖已保存偏好。v20 增加输入框引用补全：只读命令 `searchPromptRefs` 与
`sendPrompt.refs`（手机 `@` 文件 / `#` 符号、本地修改、打开的编辑器、文档，见 §7d）；v21
增加工作区目录浏览：只读命令 `listDirectory`、`MobileDirectoryListing` 与
`newSession.workspace.relativePath?`（工作区相对、`/` 分隔；手机只回显服务端给的路径、不接触
绝对路径，见 §6f）；v22 增加新建会话选项：只读命令 `getNewSessionOptions` 与
`MobileNewSessionOptions`（上次创建目录 + 工作区内 `acp.projectRoots`，见 §6g）；v22 同时增加
`#` 两步引用：`commit` / `chatContext` 两类 suggestion（`commitHash?` / `chatContextHandle?` /
`text?`）与 `resolvePromptRef` 命令——commit 返回最近提交列表，chatContext 在 PC 打开扩展自己的
选择器（见 §7d）；v23 增加会话内参数配置：只读命令 `getSessionSettings`（子模型当前值 / 候选 +
按 agent 过滤的 MCP 池 / 选择 / live 状态）、写命令 `setSubagentModel` / `restartAgentProcess` /
`setSessionMcpServers` 与 `MobileSessionSettings` DTO（见 §6h），并删除 `hello_ok.trusted`、
`device_trust_changed` 帧与 `MobileConfigOption` / `MobileConfigOptionValue` /
`MobilePermissionOption` 的 `allowedOnMobile`：手机与 PC 权限完全一致，可直接切换 bypass /
full-access 并提交持久授权选项。v24 增加触发器会话摘要：`MobileSessionSummary.automation?`
（`triggerName` / `verdict?` / `summary?` / `outcome?`），收件箱行显示「⚡ 触发器名」与判决摘要。
v25 增加 `usage_changed` 增量（`usage?` 全量替换，缺省表示清空），会话头部据此实时显示上下文用量。
v26 把触发器判决枚举收敛为 `info` / `escalate`：`MobileSessionSummary.automation.verdict?` 与 PC 历史同口径，旧的 `auto-approve` / `reject` 不再下发。
v27 增加子 Agent 卡片的 `subagentTail?`：运行中子 Agent 的最近一步（从末尾回溯、跳过 agent 文本的
思考或工具 child），PC 下发其压缩形态（思考首行摘要，或工具的标题 / 状态 / 首个路径 / 秒表 / 失败原因
字段），手机端在卡片底部显示该子 Agent 的当前进展。该行在运行期间常驻（尚无步骤时显示「正在思考…」占位），
避免多个并行子 Agent 卡片随 tail 变化反复增减高度而抖动；桌面 `getSubagentHiddenActivity` 与手机同语义，
并额外用 `subagentRunStartedAt` 锚点覆盖「spawn 卡已 settle、子 Agent 仍在运行」的场景。
v28 增加会话重建帧 `session_restarting { ref }` / `session_replaced { ref, next }`（MCP 变更的「关闭+替换」不再被手机当成会话关闭，见 §4「会话重建」）。
v29 增加只读命令 `getAccountUsage`，供手机会话状态行使用。PC 按 Agent 和主机汇总各窗口的读数，同一组优先选官方订阅，同来源取最新读数；不下发凭据，也不从会话上下文用量推算。返回 `complete` 标记登记窗口是否全部应答，不代表每个 Agent 都有额度。网关共用 20 秒预算：非强制读取不唤醒休眠 Agent，收到首个实际读数后最多再等 2 秒；协议的 `force: true` 使用完整预算。手机只发非强制请求，并按当前会话的 Agent 和主机筛选，收件箱不读取额度。会话处于前台时，页面进入、重连、回到前台、打开详情、回合结束或额度到期会触发按需读取，共用 30 秒自动请求间隔和在途去重。手机不做固定间隔轮询，不持久化额度结果。
v30 增加自动重试标记：`MobileTimelineMessageItem.autoRetry?` / `MobileMessageUpsertEvent.autoRetry?`。恢复机制自动补发的 user 消息（`继续` 等）在手机端渲染为单行「自动重试」状态条，正文只在悬停提示里，与桌面一致；这类消息不算首条用户回合，也不带 fork / rewind 锚点。
v31 增加压缩后分叉：`MobileTimelineNoticeItem` 的 `forkAnchor?` / `canFork?`（仅成功且有锚点的 compaction notice；`canFork` 在 agent 支持 fork 且会话可写时为 true；校验器拒绝在非成功或非 compaction notice 上携带这两个字段），`forkSession` payload 增加 `afterCompaction?`（与 `messageId` 互斥），手机端压缩卡片可打开操作菜单从压缩后分叉；同一 notice 原地变更（如迟到锚点）在 delta 里仍是 remove+add，手机 store 会在同帧内按原位置替换，不把它挪到末尾。
WS 建立后第一帧必须是
`hello { protocolVersion, token, clientVersion, capabilities }`，服务端回
`hello_ok { ..., serverTime, capabilities, webBuildId?, vapidPublicKey?, notificationPrefs? }`；
v7 起的 `hello_ok.capabilities` 为

`['inbox', 'commands', 'notifications', 'history', 'draft', 'attachments']`（`draft` 恒在；`attachments` 仅在附件服务可用时出现），旧客户端可以只看 `inbox`。
`webBuildId` 只反映静态资源构建（Vite 每次构建会改入口脚本哈希），不参与协议兼容判断；
`vapidPublicKey` 只在网关可推送
时出现，VAPID 公钥走握手而不是额外 HTTP 端点。**token 不放 URL query**，避免进入访问日志与
Referer。

**客户端 → 服务端**

| 消息                                        | 作用                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `hello`                                     | 协议版本、设备 token、客户端版本、能力                                                             |
| `subscribe_inbox` / `unsubscribe_inbox`     | 订阅或退订收件箱                                                                                   |
| `subscribe_session` / `unsubscribe_session` | `{ ref, afterSeq? }`，订阅单个会话                                                                 |
| `command`                                   | `{ requestId, kind, payload, idempotencyKey? }`                                                    |
| `push_subscribe`                            | `{ subscription:{endpoint,keys}, prefs? }`，注册 Web Push（端点必须命中推送服务允许列表）          |
| `push_unsubscribe`                          | 注销本设备的 Web Push 订阅                                                                         |
| `set_notification_prefs`                    | `{ enabled, kinds?, alwaysNotify? }`，按设备保存通知偏好                                           |
| `client_state`                              | `{ visible }`，前台 / 后台声明；前台连接优先收 WS 通知                                             |
| `draft_update`                              | `{ ref, clientUpdateId, draft }`，draft 只含共享文档字段；origin 以回显作 ack（不做 command 应答） |
| `ping`                                      | 心跳，服务端回 `pong`                                                                              |

**命令 kind（v3 已实现）**：

| 分类        | kind                                     | payload                                                                         | 说明                                                                                                                                                      |
| ----------- | ---------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 详情        | `getToolCallDetail`                      | `{ ref, toolCallId }`                                                           | 工具调用详情按需拉取                                                                                                                                      |
| 会话        | `sendPrompt`                             | `{ ref, text, attachmentIds?, draftImageIds?, draftFileIds?, refs? }`           | 空文本 + 附件合法；`draftImageIds` / `draftFileIds` 指向已物化在 PC 草稿中的附件；`refs` 为结构化 `@` / `#` 引用（见 §7d）；桥在 prompt 被接受后立即返回  |
| 会话        | `searchPromptRefs`                       | `{ ref, trigger, query, limit? }`                                               | 只读补全：`trigger` 为 `'@'` / `'#'`，`query` 最长 256，`limit` 默认 20、上限 50；返回 `{ entries }`（见 §7d）                                            |
| 会话        | `resolvePromptRef`                       | `{ ref, kind: 'commit'\|'chatContext', query, limit?, handle?, label? }`        | 两步选择：commit 返回最近提交（`limit` 默认 50、上限 200）；chatContext 在 PC 弹扩展选择器，取消时无 `entry`；会在 PC 打开 UI，按可修改命令处理（见 §7d） |
| 会话        | `cancelTurn`                             | `{ ref }`                                                                       | 停止当前 turn                                                                                                                                             |
| 审批        | `resolvePermission`                      | `{ ref, requestId, optionId, feedback? }`                                       | 选项必须是本会话审批请求中下发过的                                                                                                                                            |
| 审批        | `cancelPermission`                       | `{ ref, requestId }`                                                            | 取消/关闭待审批卡片                                                                                                                                       |
| 审批        | `resolveElicitation`                     | `{ ref, requestId, action, content? }`                                          | `accept` / `decline` / `cancel`                                                                                                                           |
| 配置        | `setConfigOption`                        | `{ ref, configId, value }`                                                      | `string`（select）或 `boolean`                                                                                                                            |
| 配置        | `getSessionSettings`                     | `{ ref }`                                                                       | 只读：子模型当前值 / 候选 + 按会话 agent 过滤的 MCP 池、选择与 live 状态（见 §6h）                                                                        |
| 配置        | `setSubagentModel`                       | `{ ref, model }`                                                                | `model` 为 `null`（跟随主模型）或候选模型 id；写入会话主机的 `~/.claude/settings.json`（见 §6h）                                                          |
| 配置        | `restartAgentProcess`                    | `{ ref }`                                                                       | 请求重启该会话的 agent 进程，使子模型 env 生效；手机 UI 在运行中先二次确认                                                                                |
| 配置        | `setSessionMcpServers`                   | `{ ref, servers }`                                                              | `servers` 为 `null`（恢复默认）或名字白名单；只写当前会话，不改 MCP 定义（见 §6h）                                                                        |
| 自动执行    | `pauseAutoResolve` / `resumeAutoResolve` | `{ ref, requestId }`                                                            | 暂停 / 继续 plan 倒计时                                                                                                                                   |
| 会话管理    | `newSession`                             | `{ agentId, workspace: { folder, authority?, relativePath? }, initialPrompt? }` | 见 §6 / §6f                                                                                                                                               |
| 会话管理    | `renameSession`                          | `{ ref, title }`                                                                | 会话标题                                                                                                                                                  |
| 会话管理    | `closeSession`                           | `{ ref }`                                                                       | 结束活跃会话并关闭 PC 标签页，保留历史（等价 PC 关标签页）                                                                                                |
| 会话管理    | `deleteSession`                          | `{ ref }`                                                                       | 复用 PC「Delete Agent Session」的 plan → 执行链路                                                                                                         |
| 分叉 / 回退 | `forkSession`                            | `{ ref, messageId?, afterCompaction? }`                                         | 从用户消息之前、压缩之后或末尾创建新会话；`messageId` 与 `afterCompaction` 互斥；**不激活 PC**                                                           |
| 分叉 / 回退 | `previewRewind`                          | `{ ref, messageId }`                                                            | 回退 dry-run：只返回文件影响，不修改会话                                                                                                                  |
| 分叉 / 回退 | `rewindSession`                          | `{ ref, messageId, rewindFiles? }`                                              | 截断到锚点之前；`rewindFiles:false` 保留文件                                                                                                              |
| 侧边任务    | `createSideTask`                         | `{ ref, quote? }`                                                               | 以父会话历史为上下文创建只读侧边任务                                                                                                                      |
| 侧边任务    | `listSideTasks`                          | `{ ref }`                                                                       | 直接子任务（含历史行），只读                                                                                                                              |
| 侧边任务    | `openSideTask`                           | `{ ref, sideTaskId }`                                                           | 非激活恢复；历史行也可打开                                                                                                                                |
| 侧边任务    | `deleteSideTask`                         | `{ ref, sideTaskId }`                                                           | 级联删除该任务及其子树（含历史行）                                                                                                                        |
| 枚举        | `listWorkspaces`                         | `{}`                                                                            | 打开窗口 ∪ 最近工作区，带 `isOpen`；打开候选带 `windowId`，前 20 个候选尽力探测 `gitDirty`（见 §6）                                                       |
| 枚举        | `listAgents`                             | `{}`                                                                            | 由第一个已注册窗口桥返回                                                                                                                                  |
| 额度        | `getAccountUsage`                        | `{ force?: boolean }`                                                           | 只读汇总各窗口，返回 `{ entries, complete }`；部分窗口未应答时保留已读取的结果                                                                              |
| 枚举        | `listDirectory`                          | `{ folder, authority?, relativePath? }`                                         | 只读列出工作区内一层子目录；`relativePath` 省略/空 = 根；只返回目录，超出预算带 `truncated: true`（见 §6f）                                               |
| 枚举        | `getNewSessionOptions`                   | `{ folder, authority? }`                                                        | 只读读取该工作区上次创建会话的相对目录与配置的项目根（均工作区内，见 §6g）                                                                                |
| 会话目录    | `listSessionHistory`                     | `{}`                                                                            | 已打开窗口 + 最近工作区（前 N 个，N 可配、默认 20）的可恢复历史行，只读；已排除侧边任务、归档、无消息与跨工作区行                                         |
| 会话目录    | `openSession`                            | `{ durableId, windowId?, folder?, authority? }`                                 | 按 durable id 非激活恢复历史会话；目标工作区未打开时先自动开窗再恢复；带幂等键                                                                            |
| 会话目录    | `deleteHistorySession`                   | `{ durableId, windowId? }`                                                      | 删除 PC 已打开窗口所属的历史行；live 竞态走 `deleteSession`；无 owner 回 `session_not_found`；带幂等键                                                    |
| 交付        | `previewDelivery`                        | `{ ref }`                                                                       | 交付 dry-run：源 / 目标 / 提交列表 / blocker / 期望 heads；不改 git                                                                                       |
| 交付        | `startDelivery`                          | `{ ref, expectation }`                                                          | 重新校验 preview 的 heads 后启动后台交付，成功即返回 `deliveryId`（后续阶段经 inbox 下发）                                                                  |
| 交付        | `getDelivery`                            | `{ ref, deliveryId }`                                                           | 详情：阶段、错误、commit 列表、冲突文件、worktree 同步结果                                                                                                |
| 交付        | `confirmDeliveryPush`                    | `{ ref, deliveryId }`                                                           | 用户确认后只做校验 / 加锁 / 落 `pushing`，成功即返回；前移 main、push、同步 worktree 在 renderer 后台继续（阶段经 inbox 下发）                              |
| 交付        | `retryDelivery`                          | `{ ref, deliveryId }`                                                           | 失败后重新走 preview + start（旧的临时树与锁会先清理）                                                                                                    |
| 交付        | `undoDelivery`                           | `{ ref, deliveryId }`                                                           | 撤销最近一次交付：未推送回滚 main；已推送 revert + 非 force push + 同步                                                                                   |
| 交付        | `openDeliveryMainWorktree`               | `{ ref, deliveryId }`                                                           | 在 PC 打开 main worktree（复用已开窗口）                                                                                                                  |
| 分支推送    | `previewPushBranch`                      | `{ ref }`                                                                       | 推送 dry-run：源分支 / 远端分支 / 分叉状态 / blocker / 期望 heads；不改 git                                                                               |
| 分支推送    | `pushBranch`                             | `{ ref, expectation }`                                                          | 重新校验后 `git push`（绝不 force）；远端分支名由客户端传入，可改名为 `tasks/...`                                                                         |

`forkSession` / `previewRewind` / `rewindSession` 的 `messageId` 是 **SDK 消息锚点**
（`AcpMessage.messageId`，仅 user 消息会有），不是本地的 `AcpMessage.id`；首条用户消息可回退、
但不可用于 fork。`forkSession` 省略两个锚点表示从末尾分叉；`afterCompaction` 是不透明的压缩锚点
（成功 compaction notice 的 `forkAnchor`），与 `messageId` 互斥，转发为 agent 的
`_meta.forkAfterCompaction`。

未知 kind 仍回 `command_result { ok: false, error: 'not_supported' }`，不会导致解析错误。

**幂等**：会修改状态的命令可带 `idempotencyKey`。网关在内存中缓存首个结果 5 分钟
（`COMMAND_IDEMPOTENCY_TTL_MS`），并对同时到达的同 key 请求共享同一个 in-flight Promise；
只读命令（如 `getToolCallDetail`、`previewRewind`、`listSideTasks`、`listSessionHistory`、
`searchPromptRefs`、`listDirectory`、`getNewSessionOptions`、`getSessionSettings`）不缓存。
客户端重试不会重复发
prompt、重复建会话或重复分叉。`resolvePromptRef` 语义只读，但会在 PC 弹出提交列表或扩展选择器，
因此也按可修改命令处理：带幂等键，重连 resend 命中 in-flight / 缓存，避免重复弹窗。
`forkSession` / `rewindSession` / `createSideTask` / `openSideTask` /
`deleteSideTask` / `openSession` / `deleteHistorySession` / `setSubagentModel` /
`restartAgentProcess` / `setSessionMcpServers` 都按可修改状态命令处理；交付中的 `startDelivery` /
`confirmDeliveryPush` / `retryDelivery` / `undoDelivery` / `openDeliveryMainWorktree` 同样处理
（`previewDelivery` / `getDelivery` 只读，不缓存）。

**超时**：网关对每条命令设上限，避免坏桥挂死连接：`sendPrompt` 15s（附件读盘 + 桥转发），
`searchPromptRefs` 10s（手机端 12s；桥内文件列表 5s、兜底搜索 3s、`#` provider 并行 6s），
`resolvePromptRef` 按 kind 分档：commit 20s、chatContext 120s（等用户在 PC 上完成选择；手机端
125s + 5s 宽限），
`cancelTurn` 5s；审批、配置、自动执行、重命名、`closeSession` 10s；`deleteSession` /
`deleteHistorySession` / `newSession` / `previewRewind` 30s；`forkSession` / `rewindSession` /
`createSideTask` / `openSideTask` / `deleteSideTask` 120s（要等 agent fork RPC 与 resume），
`listSideTasks` 10s；`listDirectory` 20s（手机端 25s，只读命令无宽限；远程工作区首次浏览可能
触发建连，超时后重试即可）；`getNewSessionOptions` 20s（手机端 25s，只读；读取本地桶与工作区
设置，远程 `IFileService` 探测可能触发建连）；
`getSessionSettings` 20s（手机端 25s，只读；可能读远端 settings.json 并刷新 MCP 池），
`setSubagentModel` 30s（手机端 30s，写远端 settings.json；不额外加宽限），
`restartAgentProcess` / `setSessionMcpServers` 10s（手机端 10s）；
`listSessionHistory` 8s（逐窗口等桥就绪最多 5s + 桥读取；每个关闭工作区读盘额外 2s 上限），
手机端 20s 覆盖网关最坏耗时；
`openSession` 从入口起共用一份 100s 总预算：live 查找、owner 扫描、开窗、等桥、历史轮询与恢复都
只花剩余时间，只有 owner 立即回 `session_not_found` / `forbidden_operation` 才换下一个 owner，
不会把多个 100s 串联。无 owner 时先按 payload `folder` 或磁盘反查定位工作区，再开窗、等桥、
轮询新窗口的 history 就绪后恢复；超时回 `session_not_found` 或 `workspace_not_open`。手机端
120s + 5s 宽限仍等得到。交付命令的网关超时：`previewDelivery` / `startDelivery` /
`confirmDeliveryPush` / `retryDelivery` / `undoDelivery` 110s（手机端 120s），
`getDelivery` / `openDeliveryMainWorktree` 10s；跨窗口 busy 探测每窗口 5s。超时回
`command_result { ok: false, error: 'internal' }`。`startDelivery` / `confirmDeliveryPush` 与
`retryDelivery` 的重新交付 / 失败推送重试分支只等预检、锁与 record 落盘（`pushing`），不再等
提交信息 side task 或 push / worktree 同步；110s 保留给 inspect、锁竞争与异常兜底，真正的流水线
在 renderer 后台执行。同步重试与撤销仍是同步命令。手机端 `sendPrompt` 同样是 15s，避免手机先
超时重发。

**服务端 → 客户端**

| 消息                                 | 作用                                                 |
| ------------------------------------ | ---------------------------------------------------- |
| `hello_ok`                           | 握手成功                                             |
| `inbox_snapshot` / `inbox_delta`     | 收件箱全量 / 增量                                    |
| `session_snapshot` / `session_delta` | 单会话全量 / 增量                                    |
| `command_result`                     | 按 `requestId` 返回成功或错误码                      |
| `notification`                       | 前台通知                                             |
| `resync_required`                    | 队列溢出或 seq 缺口，客户端重拉快照                   |
| `server_error`                       | 服务端内部错误                                       |
| `device_revoked`                     | 设备被吊销，客户端清凭据并断开                       |
| `pong`                               | 心跳响应                                             |

**seq 与会话 key**：

- 每个 scope（收件箱 / 每个会话订阅）各自单调递增 `seq`；快照带当前 seq。
- **M2 不留环形缓冲**：订阅/重连一律回全量快照，`afterSeq` 被忽略；增量只在订阅建立后转发。
  订阅时若快照生成期间已有增量，网关先暂存、快照发出后再补发。
- 连接 `bufferedAmount` 超过 1MB 时丢弃中间增量并回 `resync_required{scope:'session', ref}`；
  该订阅随后停止转发，客户端重新 `subscribe_session` 即恢复。
- 会话 key 优先 `durableId`（`sessionIdOnAgent`）；`ref` 始终带 `windowId + localId`，
  `durableId` 可选。会话消失时发 `session_removed`。
- **会话重建**（目前只有改会话 MCP 的「关闭+替换」，`_reloadSessionForMcpChange`）：
  `IAcpSessionService.onWillReplaceSession` / `onDidReplaceSession` 包住整个重建；bridge 在此期间
  暂扣旧行的 removal，发 `replace{phase:'start'|'done'}`；网关对订阅者发 `session_restarting`，
  成功后发 `session_replaced { ref, next }` 并取消旧订阅（新旧 local id / durable id 都可能不同），
  失败则回 `resync_required` 让手机重新订阅（会话已关就得到 `session_removed`）。手机收到
  `session_replaced` 后保留旧 timeline、订阅 `next`，并用 `replaceState` 把 URL 换成新 key。
- 手机端路由 key 跟随当前 ref：durable id 变化（空会话热重连重建）时同样 `replaceState`。
  `session_removed` 后若收件箱先去掉该行、之后又出现同 durable id 的行（PC reload、PC 上重新打开），
  手机自动重新订阅；行一直在则不重试，避免订阅风暴。
- 快照超 1MB 时从最早 timeline 项开始丢弃，并带 `truncated: true`。

**M2 快照与增量事件**：

- `MobileSessionSnapshot { seq, summary, timeline, plan, configOptions, availableCommands,
usage?, pendingPermission?, pendingElicitation?, isReplayingHistory, truncated? }`。
- `summary` 含 `ref / agentId / agentName? / title / status / displayStatus / bucket /
workspaceName / cwd? / authority? / readOnly / hasPendingPermission /
hasPendingElicitation / backgroundTaskCount / imageSupported? / updatedAt`（会话最近活动时间，
  取会话历史的 `lastUsedAt`，不是快照生成时刻）；v6 增加可选
  `forkSupported / rewindSupported`（agent 能力位）与 `sideTaskOf`（父会话 durable id）/
  `sideTaskChildCount`（直接子任务数）。
- `timeline` 为判别联合：`message`（正文、`streaming`、`hasNonText`、`attachments?`、
  `images?`；v6 对 user 消息额外带 SDK 锚点 `messageId` 与 `canFork`；v30 对恢复机制自动补发的
  user 消息带 `autoRetry: true`，手机端据此渲染单行状态条）/ `toolCall`
  （`toolKind`、`status`、preview、diff 增删行数；可带 `subagent` / `requiresUserDecision`
  标记，手机端「仅消息」据此保留子 Agent、计划确认与需决策卡片；v8 另带可选的
  `startedAt` / `durationMs` / `settleReason` / `syntheticDenial`，用于底部当前进展行的
  秒表与失败原因；v27 子 Agent 卡片另带可选 `subagentTail`，只在子 Agent 运行中且存在思考 / 工具
  child 时出现）/ `notice`
  （compaction / resurrection；v31 成功的 compaction notice 可带 `forkAnchor` 与 `canFork`，
  `canFork` 同样受只读会话与 agent fork 能力限制）。`canFork` 在首条用户消息、
  只读会话或 agent 不支持 fork 时为 false；`messageId` 只在 user 且非 autoRetry 时出现。
- `session_delta.events`：`message_upsert`（`textAppend` 后缀或 `textReplace` 全量）、
  `tool_call_upsert`、`timeline_item_added/removed`、`plan_snapshot`、
  `config_options_snapshot`、`available_commands_snapshot`、`usage_changed`、`summary_changed`、
  `permission_upsert/cleared`、`elicitation_upsert/cleared`。
- `availableCommands` 只含展示所需字段：`{ name, description, inputHint? }`。`name` 由桥在投影时
  去掉前导 `/` 并按小写去重；空名或含空白的条目直接丢弃（否则网关的整帧自校验会失败）。
  上限 100 条，name ≤128、description ≤256、inputHint ≤128 字符；快照与增量都发全量列表。
- v3 的 `MobilePendingPermission` 带 `requestId`、选项列表，并可能带
  `autoResolve { optionId, deadlineAt?, paused }`；`permission_cleared` 带
  `{ requestId, reason, source }`，让手机区分 PC / 手机 / 自动执行与「被新请求取代」。
- `message_upsert.attachments` / `images` 缺省表示不变、`[]` 表示清空；`hasNonText` 只表示未被
  `attachments` / `images` 表达的非 text block（避免缩略图与「[包含附件]」占位重复）。
- `summary_changed` 比较时忽略 `updatedAt`，避免每次合帧都发；`usage` 变化走 `usage_changed`
  （上下文 `used/size` 与费用，手机头部元信息行显示环形百分比，点按切换为 token 数）。

**错误码**

| 错误码                 | 语义                                                                             |
| ---------------------- | -------------------------------------------------------------------------------- |
| `unauthorized`         | token 缺失/无效/已吊销                                                           |
| `forbidden_operation`  | 命令被拒绝：审批选项未下发过、跨 worktree 限制、远程会话附件等非策略限制         |
| `session_not_found`    | 会话不存在或已关闭                                                               |
| `session_read_only`    | 只读预览会话不能写                                                               |
| `stale_request`        | `requestId` 已不在等待中（重复点击 / 另一端先处理）                              |
| `workspace_not_open`   | 目标工作区没有打开窗口且不能自动开窗（会话目录开窗恢复同样用此码）               |
| `not_supported`        | 当前档位/版本不支持该命令                                                        |
| `unsupported_by_agent` | 当前 agent 未声明 fork / rewind 能力                                             |
| `invalid_anchor`       | 消息锚点不存在、已回退，或不能用于该操作（如首条用户消息用于 fork）              |
| `session_busy`         | 会话正在运行，fork 被拒绝                                                        |
| `rate_limited`         | 触发速率限制（含附件配额已满）                                                   |
| `attachment_not_found` | 附件不存在、已过期或属于其他设备                                                 |
| `delivery_busy`        | 同一仓库已有交付在运行（含其它窗口或 CLI 持锁），或交付期间该仓库的会话被占用 / 删除 |
| `delivery_not_found`   | 交付 id 不存在、已被清理，或不属于该会话                                         |
| `delivery_conflict`    | main / 远端已移动、push 被拒或冲突无法自动解决，需要人工处理                     |
| `delivery_unsupported` | 仓库形态不满足交付条件（bare / detached main / 无唯一 upstream / 合并提交等）    |
| `push_busy`            | 同仓库正在交付 / 推送，或会话仍在运行                                            |
| `push_conflict`        | 远端分支已移动或分叉，需要先在 PC 上同步                                         |
| `push_unsupported`     | 分支不可推送（detached / 无远端 / 无可推送提交 / 分支名非法等）                  |
| `push_failed`          | push 本身失败（网络、鉴权、远端拒绝）                                            |
| `internal`             | 未分类的服务端错误                                                               |

`stale_request` 表示这次点击基于过期卡片：请求可能已被 PC 或另一端处理。客户端应直接按
快照/增量收敛 UI（卡片消失），不要把它显示成操作失败，也不要自动重发。

`canRewind:false` 不是错误：`previewRewind` / `rewindSession` 正常返回 `ok:true` 并带 agent 的
`error` 说明，手机只展示原因、不提供应用按钮。

## 5. 审批仲裁

**已实现**：`onRequestPermission` / `onCreateElicitation`
（`apps/editor/src/renderer/services/acp/session/acpSessionService.ts`）都带 `settled` 守卫，
**首个 resolve / cancel 生效，后续调用整体 no-op**。重复点击、PC 与手机竞速、手动与自动同刻
都只结算一次，`persistAllow` 与 telemetry 不会重复落。

**DTO 与事件**：

- `AcpPendingPermission` / `AcpPendingElicitation` 带稳定 `requestId`。
- 结算 API 记录来源：`resolveWithSource(optionId, 'pc' | 'mobile' | 'auto', feedback?)`、
  `cancelWithSource(source, reason?)`；旧的 `resolve` / `cancel` 等价于 `'pc'`。
- service 发出 `onDidSettlePermission { requestId, outcome, optionId?, source, reason }` 与
  `onDidSettleElicitation`；被新请求取代时 `reason: 'superseded'`。
- 桥把结算元数据附到 `permission_cleared { requestId, reason, source }` 广播；手机据此区分
  「自己在另一端点过」「PC 处理」「自动执行」。

**双端行为**：

- PC 与手机订阅同一个 observable；任一端处理后，另一端卡片自然消失。
- 手机重连靠快照恢复待审批卡片；不在内存里重放旧请求。
- renderer 重载导致的取消显示「请求已失效」，不显示为用户取消。
- 手机通过未匹配当前 `requestId` 的请求时回 `stale_request`（见 §4 错误码）。

**plan 自动执行倒计时已下沉到 service**：

- `AcpPendingPermission.autoResolve` 由 `AcpSessionService` 创建并持有定时器，状态为
  observable：`{ deadlineAt?, paused, remainingMs, cancelled }`。
- 暴露 `pause()` / `resume()` / `cancel()`；`resume()` 从剩余时间重新计时。
- `PermissionCard` 不再自己 `setTimeout`，只读状态并在 hover / focus 时暂停、离开时恢复，
  取消勾选调用 `cancel()`。
- 到点由 service 以 source `'auto'` 结算；**会话 tab / 卡片未挂载时也照常执行**。
- 手动选择与自动到点的竞速由 §5 的 `settled` 守卫收敛为一次结算。
- 倒计时相关逻辑有单测覆盖（service 层，不依赖 UI）；行为变更已同步到
  `docs/user/zh-CN/ai-agent/modes-and-thinking.md`。

**通知抑制**：带 `autoResolve` 的审批不产生手机通知，与现有
`apps/editor/src/renderer/contributions/AgentNotificationContribution.ts` 的边沿保持一致。

## 6. 新建会话

**工作区候选**：已打开窗口（`IWindowMainService.getOpenWindowInfos`）∪ 最近工作区
（`IRecentWorkspacesService`，`apps/editor/src/main/services/workspace/recentWorkspacesMainService.ts`）。
按 canonical folder 去重，路径身份走 `hub` 的 `isSameWorkspace`（scheme / authority 相等 +
`arePathsEqual(fsPath, fsPath, normalizePlatform(process.platform))`），**不手写
`fsPath.toLowerCase()` / 反斜杠折叠**。远程工作区标记 authority。

**顺序即契约**：响应里已打开窗口在前、最近工作区随后；两组都按 `lastOpened` 倒序
（已打开工作区用其在最近列表中的位置排名，不在最近列表里的排在组尾并保留窗口顺序）。手机端只按
`isOpen` 稳定分组（已打开 / 最近），不再按名称重排——字母序会覆盖最近打开时间。

**工作区 git 状态**：`listWorkspaces` 尽力为候选附带 `gitDirty`（`true` 有未提交修改、`false`
干净、省略为未知）。本地 `file:` 工作区（含 UNC）由 main 的 `WorkspaceGitStatusService` 直接执行
`git status --porcelain -z`（`GIT_OPTIONAL_LOCKS=0`、`buildChildEnv` 清洗环境、单次 1.5s 超时、
8MB 输出上限），结果按路径身份键缓存 5s，并合并同路径的在途请求；已打开的远程工作区走该窗口
renderer 桥的 `getWorkspaceGitDirty`——git 扩展跑在远端 extension host，桥读取本地
`IScmService` 中 `id === 'git'` 的 `count > 0`（含未跟踪文件），1.5s 超时；仅最近、未打开的远程
工作区返回未知（手机也不能从它创建会话）。探测覆盖所有已打开候选（收件箱依赖），其余用较新的
最近候选补足到 20 个，4 并发、总预算 2.5s；非 git 仓库、git 不可用、超时、renderer 未就绪
（冷启动 git 扩展尚未报数）都静默省略字段，UI 不显示任何标记。收件箱用候选的 `windowId` 与
`session.ref.windowId` 关联，因此不给会话摘要新增路径字段。

**三种路径**（`MobileGatewayHub._newSession`）：

| 目标工作区状态                        | 行为                                                                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 已有匹配窗口                          | ping 探活通过后调用该窗口桥的 `newSession`（覆盖 renderer reload）                                                                     |
| 仅在最近列表                          | `openWindowForFolderInBackground` 自动开窗；**后台模式且当前无可见窗口时以隐藏方式创建**（不带到前台），有可见窗口时保持原有「带到前台」，复用已隐藏窗口时只发命令、不 show/focus。等 main 侧桥注册，再 ping 到 renderer 的 `MobileBridge` 通道应答后才发命令 |
| 都不在 / 等待桥超时 / ping 始终无应答 | 返回 `workspace_not_open`                                                                                                              |

**后台模式下的开窗**：`MobileGatewayHub._newSession` 调 `MobileGatewayWindowProvider.openWindowForFolderInBackground`
→ `WindowMainService.openWindowForFolderInBackground(folder)`，其中
`hiddenCreate = backgroundMode.isActive() && getVisibleWindowCount() === 0`。隐藏创建时 `createWindow`
传 `{ hidden: true }`，ready-to-show / did-finish-load / 4 秒兜底三处都受 `allowShow` 守卫，不会
在会话建立过程中闪出窗口。目标工作区或祖先工作区已由某个隐藏窗口持有时，只向它发送
`ue:open-session` / `ue:new-agent-session`，**不 restore / focus**——用户在工位外操作手机时，不应把
他刚刚关掉的窗口又弹回前台。

**为什么必须 ping**：`createWindowScopedServices` 在 `loadURL` **之前**就调用了
`mobileGateway.registerWindowBridge(...)`，`waitForBridge` 只能证明 main 侧反向代理存在；
renderer 的 `ServiceChannels.MobileBridge` 要等 bundle 启动到 `main.tsx` 才注册。此前直接发
`newSession` 会撞上这个窗口期：帧被 `ElectronProtocol.send` 静默丢弃（或命中未注册通道），
RPC 永不返回，手机端只看到工作区被打开、会话没创建。

**就绪门覆盖所有跨进程调用**：`_ensureWindowReady` 不只用于 `newSession`——inbox 快照与
`listSessions`（每窗口 5s）、会话快照（就绪 + `getSnapshot` 共用 10s）、`listAgents`（就绪 +
调用共用 10s，低于手机端命令超时）都会先等 ping 应答；renderer 未就绪时 `_syncWindow` 完全
不发送 `startStreaming` / `startAttention` 帧，探活成功后再一次性建立事件订阅与 streaming 接线。
探测失败会清掉旧的事件订阅并把 streaming/attention 标志归零（不向可能已消失的旧 renderer 发
stop），下一次成功探测重新订阅并重发幂等开关，因此 renderer reload 后事件流能自愈。

**参数槽位陷阱**：`newSession` 的 `initialPrompt` 用 `string | null` 而非可选参数。代理在发送前
会剥掉参数数组尾部的 `undefined`，若省略 prompt，取消 token 会被前移进 prompt 槽位（renderer
把 token 当 prompt、真正的 token 变成 `undefined`），超时取消随之失效。`null` 原样过线，槽位稳定。

**预算**：打开窗口、等通道就绪、创建会话共用一个 25s deadline（低于手机端 30s 命令超时），
超时返回 `workspace_not_open` / `internal` 而不是让手机先超时。每次 ping 带 500ms 超时 +
100ms 间隔，并用 `CancellationToken` 取消，避免被丢弃的 RPC 在 channel client 里堆积。
`newSession` 超时会取消底层请求，避免手机已收到超时后 renderer 又创建出「幽灵会话」。

**远程**：已有远程会话可以镜像到手机；最近列表里的远程工作区与本地工作区一样，由手机请求自动开窗。
远程连接随后由新窗口 renderer（`RemoteStatusContribution`）与 ACP host 的
`getConnection(authority)` 异步建立，连接失败体现为会话自身的连接错误，而不是
`workspace_not_open`。后者只用于工作区既不在打开列表也不在最近列表、开窗失败、等桥超时或
renderer ping 无应答。

**时序**：`createSession` 同步返回；桥立即回 `{ localId, durableId? }`，初始 prompt 先入队，
客户端可以立即 `sendPrompt`，由会话保证在 ready 后按顺序投递。`listWorkspaces` 返回
`{ folder, name, authority?, isOpen }`；`listAgents` 返回 `{ id, name, isDefault }`。
新窗口的 renderer 在创建会话 / 列出 agent 前会等 `IUserSettingsSyncService.whenInitialized`
（`ConfigInitContribution` 的 hydration 是 fire-and-forget），否则自定义 `acp.agents` 可能还没进内存。

## 6b. Fork / Rewind / 侧边任务（v6）

三项能力都复用桌面 `IAcpSessionService` 的既有实现，桥只做守卫、参数归一与结果裁剪，不复制算法。

| 命令             | 关键行为                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `forkSession`    | `sessions.forkSession(id, messageId, { activate:false, afterCompaction? })`；运行中回 `session_busy`（锚点分叉仍允许）；首条用户消息 / 未知或不成功的压缩锚点回 `invalid_anchor`；手机分叉不抢 PC 焦点 |
| `previewRewind`  | `rewindSession(..., { dryRun:true })`；只回 `canRewind / error / filesChanged 数量 / insertions / deletions`，**不把文件路径发给手机**    |
| `rewindSession`  | 默认回滚文件，`rewindFiles:false` 保留文件；成功后把锚点原文放进响应 `text`，只用于手机输入框回填，**不写 PC 的 `AcpPromptReplaceInbox`** |
| `createSideTask` | `forkSideTask` 以父会话完整历史为上下文、抑制 replay 基线、强制只读；quote trim 后截到 8000 字符，标题取折叠空白后的前 60 字符            |
| `listSideTasks`  | 按父会话 durable id 列直接子任务；含历史行；`live` 只表示当前窗口已 resident，不是正确性信号                                              |
| `openSideTask`   | 历史行走 `resumeSession(id, { activate:false })`；已 resident 直接返回 ref；只允许直接子任务                                              |
| `deleteSideTask` | `collectSideTaskDescendants` + `deleteSideTasks` 级联删除子树（含历史行）                                                                 |

**焦点**：`resumeSession` / `forkSession` 增加可选 `activate`，手机一律传 `false`。`resumeSession`
的 in-flight 去重（`_resumingBySessionId`）在 await 之后按 `wantActive` 补 `setActive`，否则手机先发起的
非激活 resume 会让 PC 后到的主动 resume 无法成为 active。

**history 初始化**：所有新命令（以及 `startStreaming` / `listSessions` / `getSnapshot`）先
`await _ensureHistory()`；`IAcpSessionHistoryService.initialize()` 失败只 warn，不阻塞 live 操作。
side task 字段与列表依赖 history，未初始化时表现为字段缺失 / 空列表。

**失败映射**：`AcpForeignWorktreeError` → `forbidden_operation`；能力位缺失 →
`unsupported_by_agent`；锚点不存在 / 非 user / autoRetry / 首条用户消息用于 fork → `invalid_anchor`；
运行中 fork → `session_busy`；其他 → `internal`（日志只记错误消息，不记 prompt / quote / 正文）。

## 6c. 会话目录与恢复（v7，v10 扩展范围）

**范围**：手机目录 = 已打开窗口的历史（renderer 内存镜像，最实时）∪ 最近打开工作区中未被打开
窗口覆盖的前 N 个（main 只读读取各自的落盘历史）。`N = gateway.json` 的
`sessionHistoryWorkspaceLimit`，默认 20、范围 1–100；已打开窗口不受 N 限制。收件箱仍只显示
live 会话，不读盘。没有新增 main 侧历史存储，也不改变「PC 是唯一真相」的边界。

**落盘位置**：历史仍由 renderer 的 `AcpSessionHistoryService` 通过 `PersistedStateBase` 写入
WORKSPACE 桶 `<userData>/workspaces/<id>.json`，键 `acp.sessionHistory`，payload 为
`{ schemaVersion, entries, deleted }`。桶 id 与 `WorkspaceMainService` 完全一致：
`sha1(folderUri.toString()).slice(0,16)`。`folderUri` 来自最近工作区列表的 canonical URI 字符串，
因此远程工作区（`remote-ssh://authority/...`）也能算出正确桶，无需额外映射。

**读盘**（`workspaceSessionHistoryReader.ts`）：main 直接 `readFile` + `JSON.parse` 桶文件，
**不走 `createStorage`**——后者遇到坏 JSON 会把文件改名为 `.corrupt`，而手机目录读取必须是纯只读。
文件缺失、坏 JSON、超过 16MB、`schemaVersion` 不在 1–6（与 renderer 的兼容范围一致）都返回空并
打 debug 日志，绝不写盘。条目归一化与 renderer 一致（`id !== sessionIdOnAgent` 时取后者），并应用
同一套可恢复过滤：排除侧边任务、归档、`hasMessages === false`、空 id、`deleted` 墓碑，以及
`isForeignWorkspaceSession` 判定的跨工作区行。过滤规则抽在
`apps/editor/src/shared/mobileGateway/sessionHistoryFilter.ts`，renderer 桥与 main 读盘共用。

**聚合**（`MobileGatewayHub._listSessionHistory`）：已打开窗口照旧逐窗口 `_ensureWindowReady`
→ 桥 `listSessionHistory`；某个窗口无法应答（renderer 未就绪 / 超时 / 重载）时，回退只读该窗口
所属工作区的落盘桶，避免它的历史整体消失。随后对最近工作区的前 N 个关闭工作区读盘（并发 4，
每桶 2s 上限）。按 durableId 去重：**已打开窗口的行绝对优先**（窗口之间仍按 pinned / 较新
`lastUsedAt` 取一行）；磁盘行之间复用同一套 pinned / 较新规则，且只在没有同 id 的打开行时补入。
最后 pinned / `lastUsedAt` 降序，最多 200 行。打开行盖 `windowId` + `workspaceName`；磁盘行不带
`windowId`，盖 `folder` + `authority` + `workspaceName`。`folder` / `authority` 是身份而非展示
文本，不做截断：超过协议长度上限（`folder` 对齐 `openSession.folder` 的 `MAX_TEXT_LENGTH`，
`authority` 对齐 `MAX_WORKSPACE_NAME_LENGTH`）时直接省略该 hint。空 `durableId` / `agentId` 或
时间戳非有限值的坏行直接丢弃，避免手机端整份列表校验失败。行的 `durableId` 即
`AcpSessionHistoryEntry.id`（`sessionIdOnAgent`）；首条 prompt 截到 280 字符。

**打开**（`_openSession`）：入口计算一次 100s 总预算（`deadline = now + 100s`），live 查找、owner
扫描、开窗、等桥、历史轮询与 `bridge.openSession` 全部使用 `deadline - now` 的剩余预算；同一
durable id 的并发请求共享一个 in-flight promise。先在 inbox 与各窗口 `listSessions` 中找 live ref
（命中直接返回，避免二次 resume）；未命中时优先使用请求里的 `windowId` hint，否则扫描各窗口
`hasSessionHistory` 找 owner；按 owner 顺序 `bridge.openSession` →
`sessions.resumeSession(durableId, { activate: false })`。只有 `session_not_found` /
`forbidden_operation` 会换下一个 owner，其他错误立即返回，不把多个 resume 串成超长等待。

**未打开工作区**：所有窗口都没有该会话时：

- payload 带 `folder` → 直接使用；
- payload 不带 `folder`（深链 / 刷新丢失 hint）→ 在「未打开的最近工作区前 N 个」的落盘历史中按
  durableId 反查，命中则用该工作区（含远程 authority）。

随后复用 `newSession` 的开窗流程（`openWorkspace` → `waitForBridge` → renderer ping 就绪），
再以 300ms 间隔轮询 `bridge.hasSessionHistory(durableId)`，确认新窗口的 workspace 历史桶已加载
（renderer 可能仍停留在 GLOBAL 作用域）后才调用 `bridge.openSession`。轮询与开窗共用同一份 100s
预算；超时仍未命中回 `session_not_found`，开窗或等桥失败回 `workspace_not_open`。远程工作区同样
由 main 调 `openWindowForFolder`，随后由新窗口的 `RemoteStatusContribution` 与 ACP host 异步建立
远程连接，连接本身的失败仍体现为会话连接错误。**不切换 PC 焦点到某个会话**，但自动开窗会把窗口
带到前台（与新建会话一致，已接受）。

**手机**：`/sessions` 独立页把目录与 inbox live 行按 durableId 合并；live 行直接订阅，历史行才发
`openSession`。来自未打开工作区的行显示「将在 PC 上打开此工作区」，点击时把 `folder` / `authority`
随 `openSession` 发给 PC。搜索、全部 / 活跃 / 已关闭过滤与按天分组都在本地完成，网关不接收查询
参数。深链 `/s/<durableId>` 落到已关闭会话时，会话页提供「重新打开」按钮（同一 durable id 原地
订阅，不新增 URL）；此时 payload 通常没有 `folder`，由网关在前 N 个关闭工作区的落盘历史中反查
并自动开窗。从目录打开的会话返回时保留搜索词、过滤条件与滚动位置。

**删除**：每行左滑或长按可删除，均弹二次确认（可勾选「不再提醒」，与收件箱共用
`universe.mobile.sessionRemoveConfirm` 偏好）。只有 live 行与带 `windowId` 的已打开窗口历史行显示入口；
来自未打开工作区的行（只有 `folder`）不显示，网关也因找不到 owner 回 `session_not_found`。live 行发
`deleteSession(ref)`；历史行发 `deleteHistorySession { durableId, windowId? }`。网关先在 inbox 缓存中按
durableId 找 live 会话（PC 可能在手机列目录后恢复了它），命中则走 live 删除；否则用 `windowId` hint +
各窗口 `hasSessionHistory` 找 owner，对所有拥有该行的打开窗口执行桥删除（同一 durableId 可能存在于多个
窗口的历史镜像），至少一个成功即成功。桥侧复用 PC 的 `planSessionRemoval` → `deleteSessionPlan`：关闭
live 实例、尽力删除 agent transcript、写历史墓碑、关闭编辑器标签页。成功后手机立即从目录与 inbox 移除行。

**落盘滞后**：renderer 的历史写入有 100ms 防抖，且只保证退出时 flush。因此刚发生的重命名 / 新
会话 / 删除可能短暂落后于磁盘；已打开窗口永远走内存镜像，不受影响。手机目录刷新即重新读盘。

## 6d. 交付到 main（协议 v14）

手机可以就一个已完成的 ACP 会话，把它所在子 worktree 的提交交付到 main。**只手动触发**：
任务完成仍只发通知；收件箱会话行出现「交付」入口（摘要带 `deliveryAvailable:true`）后，用户
打开确认页（`previewDelivery`）再执行（`startDelivery`）。所有 git 写操作都在内置 git 扩展的
`git.agentDelivery.*` 命令里完成；renderer 的 `SessionDeliveryService` 只做状态机与编排，
main 与手机都不执行 git。

**命令受理语义**：`startDelivery` 在 session guard、`inspect` / expectation 校验、blockers、
`acquireLock` 并落 record（含心跳）后即返回 `{ deliveryId }`；提交信息 side task 与
`begin` / `commitSource` / cherry-pick 等在 renderer 后台继续，手机确认页随即关闭。
`confirmDeliveryPush` 在落 `pushing` 后即返回，前移 main、push 与 worktree 同步在后台继续。
手机在发命令前先关闭确认弹层，后续阶段经既有 inbox delta 下发。`retryDelivery` 的「重新交付」
与失败推送重试分支同样后台执行；同步重试与撤销仍是同步命令。

同一仓库同一时间只允许一个交付：手机入口与 `pnpm deliver` 共用
`<common-dir>/universe-editor/delivery.lock`，冲突时返回 `delivery_busy`。CLI 持锁期间，手机对
**同仓库**的 `sendPrompt` / `newSession` / `deleteSession` 也会被仓库级 `delivery_busy` 拒绝。
交付引擎（git 扩展 delivery 原语）的流水线阶段、加锁与心跳、失败清理、重启恢复、撤销与 worktree
同步语义见 [delivery.md](delivery.md)；本节以下只保留手机协议投影。

**手机投影**：会话摘要带 `delivery?`（阶段、commit 数、可否推送/重试/撤销、同步计数）与
`deliveryAvailable?`；收件箱行有 badge 与顶部汇总（进行中显示阶段 pill：单条显示阶段名，多条
显示「N 条进行中」），详情页含 commit 列表、worktree 结果、冲突文件与「确认推送」「重试」
「打开 main worktree」「撤销本次交付」。`deliveryAvailable` 要求
会话可发起（`status === 'idle'`，或空闲回收后的休眠态 `status === 'closed' && isDormant`；可写、
有 cwd）**且**其 worktree 有未提交修改或存在 main worktree 当前分支不存在的提交；后者由 git
扩展的只读命令 `git.agentDelivery.hasPendingWork` 判定（不 fetch，main 落后 upstream 时以
upstream 为 base，避免把已在远端的提交算作待交付）。休眠会话仍可交付：clean 源不依赖 agent，
脏源需要生成提交信息时 `forkSideTask` 会先唤醒会话。renderer 的
`SessionDeliveryService` 按 `authority + 规范化 cwd` 缓存探测结果（TTL 10s，失败/超时按不可
交付），探测异步进行：inbox snapshot 首帧可能暂缺该字段，随后经 `summary_changed` /
`inbox_delta` 补齐；会话回合结束与交付记录变化时强制刷新，另有 30s sweep 兜底 PC 上的手工
改动。已有任何交付记录（进行中 / `awaiting_push` / `failed` / `partial` / `synced` /
`undone`）的行只显示状态徽标，点击直达交付详情，不再显示「交付」入口；`undone` 的再次交付
也放在详情页。手机端另有本地 `deliveryAlerts` watcher 订阅 inbox：同一 `deliveryId` 从进行中
（含 `awaiting_push`）进入 `awaiting_push` / `failed` / `partial` 且用户不在收件箱时弹全局
Toast；首次观察只建立 baseline，重连 snapshot 不会误弹，不新增 wire 消息。**协议绝不下发绝对
路径**，只给 worktree 目录名；交付错误只带 `code` 与裁剪后的 message，扩展侧 detail 不投影。
交付变化经 `summary_changed` 增量与收件箱 upsert 同步到手机。

**手机端交付 UI 归属（无 wire 变化）**：协议仍按会话下发 `delivery` / `deliveryAvailable`。
状态徽标按会话渲染、**不借用**：只有自己带 `delivery` 的行显示徽标（同一 `deliveryId` 短暂出现在两行时
取列表首行，与顶部汇总条 / 全局提醒同一 owner），点击与详情页命令一律用该行自己的 ref。「交付」入口
按 `ref.windowId` 收敛（一个 PC 窗口 = 一个工作区），每组选一个代表行：优先
`bucket === 'in_progress'`，同桶取 `updatedAt` 最大，否则取 `updatedAt` 最大；`updatedAt` 相同
按 `localId` 升序稳定。入口只看代表自己的 `deliveryAvailable` 且代表自己无记录（不聚合、不搬移，
运行中的代表因此没有入口）；组内其他会话有 in-flight 记录（进行中阶段或 `awaiting_push`，仍持仓库锁）
或手机本地 `starting` 时，代表行改显示不可点的「同工作区交付中」。本地 `starting` 显示在发起行本身。
实现见 `apps/mobile/src/inbox/deliveryOwnership.ts`（`selectInboxDeliveryRows`）；PC 端
`SessionDeliveryService` 与协议不变。

**实现限制**：合并提交不支持；单次交付最多 200 个提交（preview 直接给 `unsupported` blocker）；
main worktree 必须存在且不在 detached HEAD，目标分支须有唯一 upstream；v1 不做自动交付、
自动 review 或分叉 worktree 自动 rebase。完整限制与 CLI 行为见 [delivery.md](delivery.md)。

## 6e. 推送会话分支（协议 v16）

交付把成果并进 main；推送只把**会话当前分支**发布到远端，保留原始提交、不碰 main，适合先备份或走
PR。入口在手机收件箱会话的长按菜单（**推送分支**），与「交付」是两条独立路径。

1. `previewPushBranch`：校验源 worktree 在分支上、会话 idle 且可写、没有同仓库交付在跑；fetch 远端后
   返回 `source`（worktree 目录名 / 分支 / HEAD / dirty 计数）与 `remote`（remote 名 / 远端分支 /
   是否存在 / ahead / behind），以及 `expectation`。blocker：`remote_diverged`（远端有本地没有的提交）、
   `nothing_to_push`、`source_in_progress`；脏工作区只是 warning（只推已有提交）。
2. `pushBranch`：客户端回传 `expectation`；扩展重新 fetch 并校验 branch / HEAD / 远端 HEAD 未移动，
   要求远端是 HEAD 的祖先（fast-forward），然后 `git push --set-upstream`（仅当分支没有 upstream）
   并 `ls-remote` 复核。**绝不 force push**；远端分叉时返回 blocker 让用户回 PC 处理。
3. 默认远端分支名 = 本地分支名；手机端输入框可改成别的名字（例如 `tasks/<name>`，避免一次性分支
   污染远端）。改名时客户端不再回传 `remoteHead`，由服务端重新判断。
4. 错误码 `push_busy` / `push_conflict` / `push_unsupported` / `push_failed`；协议只下发 worktree
   目录名与裁剪后的错误 message。

## 6f. 新建会话的工作区子目录（协议 v21）

手机新建会话可把 cwd 设为工作区内的任意子目录。**wire 上只传工作区相对路径**（`/` 分隔，
`''` / 省略 = 工作区根）：手机从 `listDirectory` 拿到服务端生成的 `relativePath` 并原样回显，
既不拼绝对路径，也不做路径归一化。路由不变——`newSession` 仍按工作区根匹配窗口、必要时开窗，
`relativePath` 只透传给该窗口桥。

**目录列举放 main**：`MobileGatewayHost.listDirectory` 由 `MobileGatewayMainService` 用根容器
`IFileService` 实现（`workspaceDirectoryBrowser.ts`），不开窗：

- 已打开工作区与最近但未打开的工作区都能浏览；
- 本地 `file:` 直接读；`remote-ssh` 经 `RemoteFileSystemProvider` 按需建连（首次浏览可能接近
  20s 预算，超时后重试即可，连接会在后台继续建立）；
- 工作区不在「打开 ∪ 最近」列表 → `workspace_not_open`；host 未装配该能力 → `not_supported`。

**路径规则（严格拒绝、不做归一化）**：拒绝 NUL、`\`、开头 `/`、空段、`.`、`..`、盘符前缀
（`C:`）与总长 > 4096。`\` 归一化会把 POSIX 合法文件名 `a\b` 误解释成两层目录，`URI.joinPath`
又会自行折叠 `..`，因此安全校验必须在 join 之前完成。副作用：POSIX 下名字含 `\` 的目录无法
通过本协议浏览 / 选择（列表里会被跳过），这是 Windows 反斜杠歧义的代价。

**符号链接**：列表允许出现符号链接目录；每次列举与创建会话都先 `stat` 确认是目录，再用
`realpath(root)` + `realpath(target)` 校验目标仍在工作区内（按 scheme 选平台语义：`remote-ssh`
一律 POSIX，本地用 host platform）。越界 → `bad_request`，不会被 `URI.joinPath` 的文本折叠绕过。
POSIX 根工作区（`/`）单独视为包含所有同源路径——`relativePathUnder` 的前缀比较不覆盖根。

**错误分类**：本地 provider 抛 `FileSystemError`，但 IPC/远程传输复活后是带 `code` 的普通
`Error`。`ENOENT`/`EACCES`/`ENOTDIR`/`EISDIR` 按 `code` 识别（不能依赖 `instanceof`）→
`bad_request`；建连失败等无 `code` 异常 → `internal`。日志只记 `code`/`name`，不记 message
（可能含绝对路径）。

**条目预算与排序**：只返回目录，按名称大小写不敏感升序（`numeric` 排序，原始串做 tie-break）。
`MAX_DIRECTORY_ENTRIES = 500` 与 `MAX_DIRECTORY_LISTING_CHARS = 256 * 1024` 任一触发即截断并置
`truncated: true`；服务端帧上限 1MB，不能只限条数。

**`newSession` 二次校验**：hub 先按路径规则拒绝非法 `relativePath`（`bad_request`），再把匹配到
的工作区 folder（而非手机回显的拼写）交给 bridge，以 `URI.joinPath` 拼出 cwd、`stat` 必须是目录、
`realpath` 归属校验通过后才调 `createSession({ cwd, authority })`。`delivery_busy` 仍按工作区根
判断。任何一步失败都不创建会话。

**错误码**：路径非法 / 不存在 / 非目录 / 无权限 / realpath 越界 → `bad_request`；工作区不在
打开 ∪ 最近 → `workspace_not_open`；超时 / 远程建连失败 / 未知 fs 错误 → `internal`。手机端在
目录 Sheet 内按上下文覆盖 `bad_request` / `workspace_not_open` 文案；提交时仅在选了子目录的
情况下把 `bad_request` 映射为「所选目录已失效」。

**安全**：`listDirectory` 是只读命令，不审计、不缓存、不带幂等键；`newSession` 的审计 `detail`
仍只有 `agent=`，**绝不记录所选相对路径或绝对路径**；目录日志只记数量与错误码，不记目录名。

## 6g. 新建会话的目录记忆与项目根（协议 v22）

目录选择器不再「永远从工作区根开始」：打开新建页时手机先发只读命令
`getNewSessionOptions { folder, authority? }`，拿到 `MobileNewSessionOptions
{ lastRelativePath?, projectRoots }`。两项都是**工作区相对路径**（`/` 分隔）；绝对路径与设置
原文不出 PC。

**上次目录（`lastRelativePath`）**：复用桌面 `acp.lastSessionCwd`（`AcpLastSessionCwdService`），
读写同一份按工作区落盘的 `<userData>/workspaces/<sha1(folderUri)[0:16]>.json`。桌面或手机任一端
创建会话都会更新它，因此多设备一致；手机不写 localStorage。main 侧
`WorkspaceNewSessionOptionsReader` 直接从桶文件读 `acp.lastSessionCwd`：

- `schemaVersion` 必须为 1、`cwd` 非空；远程工作区的 `authority` 必须与目标工作区一致
  （本地按 `undefined` 比较），避免把另一台主机的记忆带进本工作区；
- 用平台语义（`remote-ssh` 一律 POSIX，本地按 host）把绝对 cwd 相对化；根目录 / 工作区外 /
  非法相对路径均省略；
- 目标必须仍是目录（`stat`）；`ENOENT` / `EACCES` / `ENOTDIR` / `EISDIR` 丢弃，传输类错误保留
  （与桌面 probe 一致）；`realpath` 复核仍须落在工作区内；
- 写盘有 100ms 防抖，刚在另一端创建会话后立即进入新建页可能读到旧值，重新进入即可；读取失败
  一律静默回退工作区根。

**项目根（`projectRoots`）**：读取工作区两层设置——`.universe-editor/settings.json`（Project）
优先，仅当该层文件缺失 / 损坏 / 超 1MB 时才回退 `.vscode/settings.json`（兼容层）。Project 层
存在 `acp.projectRoots` key 即整值生效（含 `[]` / 非数组），不再看 VSCode 层；**不读用户全局
设置**。条目解析与桌面 `AcpSubProjectService` 共用 `shared/acp/projectRoots.ts`：绝对路径按工作区
authority 解析，相对路径按 `/` 或 `\` 拆分后 `URI.joinPath`；过滤工作区外与工作区根自身，按平台
大小写去重，保持配置顺序，最多 50 条。与桌面一致**不做存在性 stat**；失效项点按后由
`listDirectory` 报 `bad_request`，Sheet 内已有错误提示与重试。

**手机交互**：目录 Sheet 顶部显示「项目根」快捷区。点按只跳到该目录并刷新列表（不关闭 Sheet、
不选中），用户仍需点「选择此目录」确认；再点当前项会强制刷新。继承的目录只更新触发器文本，
不阻塞页面加载；用户已手动选择后，晚到的记忆不覆盖选择。切换工作区（folder + authority）会重置
继承目录与项目根，并按各自工作区重新拉取。

**路由与安全**：hub 在「打开 ∪ 最近」的工作区里匹配，未命中 → `workspace_not_open`；host 未装配
→ `not_supported`；读取失败 → `internal`。命令为只读：不审计、不缓存、不带幂等键，日志只记数量
与错误码，不记目录名或绝对路径。

## 6h. 会话内参数配置：子模型与 MCP（协议 v23）

手机会话页在既有模型 / 模式 / 推理强度 chips 旁增加「子模型」「MCP」入口，行为对齐桌面配置条。
**仅会话内配置**：不做新建会话时的预设，也不做 MCP 定义的新增 / 编辑。只读会话（`summary.readOnly`）
两个入口都不渲染；子模型入口仅 `agentId === 'claude-code'` 时出现。

**懒加载**：打开会话不自动发 `getSessionSettings`（远端 settings.json 读取 + MCP 池重建成本高，
且会打乱现有「首条命令帧」断言）；用户点 chip 才查询，已加载后再次打开用静默刷新更新 live 状态。
加载中 / 失败复用 BottomSheet，失败可重试。

`MobileSessionSettings` 形状（`apps/editor/src/shared/ipc/mobileGatewayService.ts` 跨进程同型）：

- `canEdit`：`!session.readOnly`；手机端与本地 `readOnly` 取与。
- `subagentModel { supported, current, candidates }`：`supported` 仅 claude-code；`current` 是
  会话主机 `settings.json` 的 `env.CLAUDE_CODE_SUBAGENT_MODEL`（trim 后，空值视为 `null`）；
  `candidates` = 会话 `model` configOption 的候选 + 当前值，经 `mergeModelCandidates` 去重后截断
  到 64。**只回传这一个 env 值，绝不回传整个 settings.json**。
- `mcp { pool, selection, enabled, live }`：`pool` 是 `filterPoolForSession` 按会话 agent 过滤后的
  定义（`{ name, transport, defaultDisabled }`，截断到 100）；`selection` 是会话级白名单
  （`null` = 跟随默认）；`enabled` 由 `resolveMcpServerSelection` 按池序给出；`live` 投影
  agent 上报的连接状态（`{ name, status, transport? }`）。查询前 `refreshMcpServerDefinitions()`
  刷新 `.mcp.json`，失败只 warn 并回退现有镜像。

**子模型写入**：`setSubagentModel` 先校验 live / 非只读 / claude-code；`model === null` 表示跟随
主模型。非空值必须命中「会话候选 + 磁盘当前值」并集——手机不能写入未知模型，但磁盘上已下架的
旧值仍可重新选中。写入**必须用会话主机 authority**（`session.authority`，远端会话读写远端），
并**成对** patch `CLAUDE_CODE_SUBAGENT_MODEL` 与 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`
（设置时 FORCE=`'1'`，清空时两项都写 `null`）；只写前者会被内置 agent 定义的 `model:"inherit"`
压过。该 env 在进程 spawn 时读取，**不会热生效**：手机保存后显示「下次会话生效」，并提供
「立即重启」——运行中先弹二次确认，确认后调 `restartAgentProcess`。

**重启**：`restartAgentProcess` 校验 live / 非只读 / 非 `isReconnecting`（`session_busy`）/
已有 `sessionIdOnAgent`（否则 `not_supported`，避免 `requestProcessRestart` 静默 no-op 却回成功）；
不做「是否 running」的服务端拦截，中断确认由手机 UI 完成。

**MCP 会话白名单**：`setSessionMcpServers` 校验 live / 非只读；`servers === null` 直接透传
「恢复默认」。数组先去重并限制 100 项；名字必须属于 `filterPoolForSession` 后的池；若名字出现在
union 池但属于其他 agent → `bad_request`（防跨 agent 越权 pin）；union 中也不存在的旧 pin 放行，
与桌面一致（wire 过滤会静默丢弃）。设置是同步的：运行中不会立即重启，既有 `_wireMcpDrift` 等会话
回到 idle 后再 `session/load` 收敛，手机文案写「当前任务结束后生效」；切换会重启会话并失效模型
prompt cache。`IAcpSessionService.setSessionMcpServers` 自身对 readOnly 也 no-op，桥守卫是第一层。

**审计与安全**：`getSessionSettings` 只读，不审计、不缓存；三个写命令进入幂等缓存与审计，`detail`
仍只有 `window=` / `local=`，不记模型名或 server 名单。MCP 只写会话白名单，不写定义、不写默认
启用集；子模型只读写上述两个 env 键。

## 7. 会话附件（协议 v6）

手机输入框支持图片与文件附件。**WebSocket 只传附件 id，字节走同源 HTTP**：客户端帧上限 64KB，
base64 塞进 `sendPrompt` 会在重连重发时放大内存与耗时。

**上传 / 下载**（Bearer 设备 token，与 WS 握手同一凭据；token 不放 URL）：

| 方法           | 路径                   | 说明                                                                                                                                          |
| -------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`         | `/api/attachments`     | 原始字节 body；头 `X-Universe-Attachment-Kind: image\|file`、`X-Universe-Attachment-Name: <encodeURIComponent(name)>`；`Content-Type` 即 MIME |
| `GET` / `HEAD` | `/api/attachments/:id` | 原始字节 + `Content-Type` / `Content-Length` / `Content-Disposition: inline` / `Cache-Control: no-store`                                      |

上传返回 `MobileAttachmentUploadResult { id, kind, name, mimeType?, size, createdAt }`。错误映射：
401 `unauthorized`、400 `bad_request`、404 `attachment_not_found`、413 超过 25MB、429
`rate_limited`、500 `internal`。

**存储与生命周期**：`<userData>/mobile/attachments/<deviceId>/<attachmentId>/<sanitized-name>`。
附件是**传输缓冲区，不是会话历史**——网关启动清空整个目录；pending 1 小时、已发送（`consume`）
7 天，每 10 分钟 sweep；每设备 pending ≤ 64 个、总量 ≤ 256MB（满时拒绝新上传，不淘汰已发送
附件，避免旧缩略图随机 404）。`attachmentId` 服务端生成，文件名只用于显示与落盘且经
`sanitizeAttachmentFileName` 清洗；所有读写按 hello 认证得到的 `deviceId` 隔离，跨设备与不存在
统一 404，不泄露存在性。

**发送链路**：`sendPrompt.payload.attachmentIds`（≤28 个，其中图片 ≤20 张、文件 ≤8 个、
单图上传体积 ≤5MB（GIF 按原图 ≤5MB）、单文件 ≤25MB、单 prompt 合计 ≤50MB；图片原图 ≤50MB，在 PWA 侧压缩后上传，
GIF 不压缩）→ hub 用设备
身份解析 → 图片读盘转 base64（ACP `image` block），
普通文件生成 PC 本机 `file:` URI（ACP `resource_link`，与桌面 @ 文件一致）→ renderer 桥映射为
`PromptImage` / `PromptFileAttachment`。网关命令成功返回后才把附件标记 sent；网关报错 / 超时仍为
pending，手机可用同一 id 重发（幂等键保证不重复发 prompt）。

> 附件上限是 PWA 与网关的共享契约：升级时两者需同版本发布/刷新。旧 PWA 会在本地按旧上限
> 拦截（不影响已连接的请求），新网关对旧客户端的 ≤ 旧上限请求保持兼容。

**能力门控**：`summary.imageSupported` 来自 agent handshake；为 false 时手机不产生图片附件
（照片按普通文件处理），桥层也拒绝图片。远程会话（`summary.authority` 非空）不能发文件附件（agent 读不到 PC 本地
路径），仍可发图片；桥层二次校验。`hello_ok.capabilities` 增加 `'attachments'`。

**时间线投影**：用户消息的非 text block 若带 `_meta.mobileAttachment`，投影为
`attachments: MobileMessageAttachment[]`（只下发元数据，不下发字节）；手机按 id 懒加载
`GET /api/attachments/:id` 生成 object URL 缩略图或文件卡。CSP `img-src` 因此加入 `blob:`。

**已知限制**：附件元数据只活在当前 PC 会话内存；PC 重启或会话重放后，旧消息不再有缩略图 /
文件卡（正文仍在）。附件目录随网关启动清空，不支持跨重启下载。

## 7b. 会话图片读取（协议 v12）

时间线里的**用户上传图片**仍走 `/api/attachments/:id`；v12 新增两类「本来就在 PC 会话里」的图片：
Agent 回复中的 ACP `image` block，以及 markdown 引用的 PC 工作区本地图片。它们没有附件 id，
也不该把 base64 塞进 WS，因此按需经同源 HTTP 读取：

| 方法           | 路径                                                 | 说明                                        |
| -------------- | ---------------------------------------------------- | ------------------------------------------- |
| `GET` / `HEAD` | `/api/sessions/image?windowId&localId&message&index` | 读取指定消息内第 `index` 个 ACP image block |
| `GET` / `HEAD` | `/api/sessions/file?windowId&localId&path`           | 读取会话工作区内被 markdown 引用的图片文件  |
| `GET` / `HEAD` | `/api/sessions/draft-image?windowId&localId&image`   | 读取 PC 草稿中 `image` id 对应的图片        |

这些端点都要求 Bearer 设备 token，非 `GET` / `HEAD` 返回 405；参数按严格十进制整数 / 长度上限校验，
失败 400；找不到会话、消息、文件或越界统一 404 `attachment_not_found`（不泄露路径是否存在）。
响应只允许 `image/png|jpeg|webp|gif`（SVG 明确排除），带 `Content-Type` / `Content-Length` /
`Content-Disposition: inline` / `Cache-Control: no-store`，`HEAD` 不发送 body。

**`index` 语义**：消息内所有 image block（包含 `_meta.mobileAttachment` 的手机上传图）的 0-based
序号。投影时手机上传图仍归入 `attachments`，不会重复出现；`images` 只列剩余可预览的 block，
但保留原始序号，桥按同一规则扫描定位。`data` 为空或带 `_meta['universe-editor/truncated']` 的
block 标记 `truncated: true`，手机显示占位且不发请求。单条消息最多投影 24 张，单图上限 8MB。

**路径安全**（`mobileImagePath.ts`）：相对路径以 `session.cwd` 为基准，只允许 `cwd` 与同 host 的
工作区根之下；本地会话构造 `file:`，远程会话构造 `remote-ssh://<authority>/<path>`，绝不回退本地
`file:`。拒绝 NUL、UNC（`\\` / `//`）、盘符相对路径、其他 scheme 与超长 src；带 percent 编码的
相对路径会尝试解码变体。读取前做词法越界检查，随后 `realpath` 复核（允许工作区根本身是符号链接，
按 real root 比较），再校验 `stat.isFile` 与 0 < size ≤ 16MB；MIME 以文件扩展名优先、block 声明兜底。

**CSP 与远程图片**：`img-src` 扩为 `'self' data: blob: https: http:`。markdown 的 `data:` 小图与
Agent 直接给出的 `http(s)` 外链由手机浏览器直接加载——PC 不代理远程图片（避免 SSRF），代价是手机
会向第三方地址发起请求并暴露 IP；HTTPS 页面上的 `http://` 图片还可能被混合内容策略拦截，属预期。
工作区路径不会进入 `<img src>`，必须先经 `/api/sessions/file` 换成分 blob URL。

**已知限制**：工具调用详情（`ToolCallDetail`）里的图片不在本次范围；多图画廊、保存 / 分享、
SVG 预览未提供。流式期间 `message.id` 稳定，resume 后可能重编号，正在进行的图片请求会 404，
重挂载后按新 id 重新拉取即可。

## 7c. 输入框草稿同步（协议 v17）

PC 与手机打开同一会话时，两端输入框共享一份草稿：**文本、图片、手机上传的文件、PC 的
refs/contexts**。**光标 / 选区是每个客户端自己的 UI 状态，不在 wire 上传输**。`MobileGatewayHub`
为每个 `windowId:localId` 维护一个轻量 registry，并分配单调递增的 `revision`；两端都按「最后
写入者覆盖」处理，不做字符级合并或冲突提示。

**共享文档与应用准入**

- 草稿正文由 hub 串行处理（`_enqueueDraft`）并分配 `revision`。客户端只在满足全部条件时应用远端
  正文：不是 IME 合成中、没有未发布 / 未 ack 的本端发布、本地字段自上次成功发布后未变、远端
  `revision` 高于本端已并入水位线。否则先记录，待水位线推进后再按 revision 结算。
- 应用远端文本时保存本地 selection（clamp 到新文本长度），在 React commit 后用
  `useLayoutEffect` 恢复；本地原文本为空时落到末尾。**远端 caret 不存在，任何路径都不会移动
  本端光标。**
- 自己的更新经 hub 回显时带 `clientUpdateId`：客户端只把它当 ack（推进水位线、清 pending），
  绝不回写文本。

**PC 侧（renderer）**

- `AcpPromptDraftCache` 仍是 PC 内容真身（可继续保存本地 caret）。`MobileBridgeService.startStreaming()`
  只发布 `source === 'local'` 的变更，250ms 防抖；`echo` 帧不回传。远端写入不会取消本地待发布
  定时器（那会丢掉正在输入的内容），而是进入 deferred 队列。
- `bridge.applyDraft`（hub → renderer，内部 IPC）在本地有防抖中的发布或 `awaitingLocalPublish > 0`
  时只记录 deferred；`noteDraftRevision` / `ackDraftRevision`（同样只是内部 IPC，不属于 wire
  协议）分别补全 deferred 的 revision 与推进本地已发布水位线。ack 丢失有 2s 防御超时。
- 本地删空必须按 `source:'local'` 发布；只有远端 apply 引起的保存才是 `echo`（实现用显式
  pending 标记，不做 `sameDraft(undefined, undefined)` 之类的值比较）。
- IME 合成期间缓存最新远端草稿；composition end 时仅当本地文本仍等于收到时的文本才应用。

**手机侧（PWA）**

- 客户端直接发 `draft_update`（不经 command 的请求 / 超时 / 幂等路径），payload 只允许
  `text` / `images` / `files`。hub 先调 `bridge.applyDraft` 写入 PC cache，再更新 registry 并
  fan-out；内容未变时只回发起者一个带 `clientUpdateId` 的 ack。
- `sendDraft` 返回本次 `clientUpdateId`（未连接时 `undefined`）。Composer 只在
  `draft.revision` 高于已并入水位线、且本地无未发布 / 未 ack 编辑时应用远端；方向和选区变化
  不触发发布，也不改 revision。
- 手机仍把 `{ text, caret, updatedAt }` 写到 sessionStorage（v2 key，最多 20 条 LRU；旧版纯
  文本 key 读取后自动迁移），但 caret 仅用于本机重挂载，不参与同步。
- 重连后仅当 hub 没有更新的草稿才补发本地内容。空草稿同样要发布（删光全部字符也是本地编辑）。
- 本机删除已上传附件时，id 记入 `removedDraftImages` / `removedDraftFiles`：共享草稿中回显的
  同 id 条目被过滤，后续发布也不再携带，避免删除被回弹。
- 只有收到带 `clientUpdateId` 的回显（ack）后，本机附件 id 才视为 hub 已确认。已确认附件若在
  更新的共享草稿中缺失，视为其他客户端删除：移除本机 chip、释放预览 URL，并排除出后续发布；
  images / files 同等处理。未确认的附件不会被远端草稿删除（离线 / 丢包安全），下次发布仍会
  重新上行。

**hub 与快照**

- `session_snapshot.draft` 带 registry 当前草稿。订阅时以 renderer `getSnapshot().draft` 为准：
  registry 没有在快照在途期间被改写（该 `windowId:localId` 的 per-key 版本未变）时，用 renderer
  草稿覆盖或清除 registry；手机在途 `draft_update` / renderer 事件在此期间发生时保留 registry，
  在途写入优先。快照没有 draft 时删除陈旧 registry 条目。空草稿删除 registry 条目并广播一次
  空状态，避免重连后复活。
- `refs/contexts` 只活在 PC cache。投影成只读摘要随草稿下发；手机改文本时 PC 清空 refs（字符
  区间失效）、保留 contexts，文本不变时两者都保留。
- **附件**：WS 只传 id + 元数据，字节不走 WS。手机草稿里的图片 / 文件首次出现时，hub 用
  `MobileAttachmentStore.resolveForPrompt` 取字节并 `bridge.attachDraftAttachments` 物化到
  PC cache；PC 粘贴的图片经 `/api/sessions/draft-image` 给手机预览。手机发送时，本机上传的
  附件走 `attachmentIds`，草稿中已有的图片 / 文件走 `draftImageIds` / `draftFileIds`，由
  `bridge.resolveDraftAttachments` 合并进同一次 prompt。prompt 被接受后 hub 清空 registry 与
  PC cache，并广播空草稿。
- **只读 / 未订阅**：readOnly 会话拒绝 `bridge.applyDraft`，hub 丢弃该更新；未订阅的会话直接忽略。
- **收敛**：hub 按会话串行分配 revision，最后被处理的那次更新胜出。有未 ack 本地发布时远端
  更新只记录不应用；ack 到达后按 revision 决定应用还是丢弃 deferred，因此不会出现一端显示 A、
  另一端显示 B 的永久分叉。
- **敏感内容**：草稿不写日志、不进审计与推送；日志只记录长度 / revision / 附件数一类的摘要。
- **兼容**：v17 与旧 PWA 不兼容，握手会因协议版本不匹配被拒绝；升级网关后手机需刷新页面。

## 7d. 输入框引用补全（协议 v20，v22 扩展 `#` 两步选择）

手机输入 `@`（工作区文件）或 `#`（符号 / 本地 Git 修改 / 打开的编辑器 / 文档 / Git 提交 /
扩展上下文）时，向 PC 拉取候选并展示；选中后把 token 插进正文，发送时把结构化 refs 一并交给
ACP。`#Git Commit…` 与扩展贡献的 `#` 入口还有第二层候选，走 `resolvePromptRef`。链路：

```
PWA Composer → searchPromptRefs 命令 → hub（10s）→ renderer 桥 MobilePromptRefSearch
             → 桌面 headless provider（文件列表 / Symbol / SCM / OpenEditor / Docs / Commit / Extension）
PWA Composer → resolvePromptRef 命令 → hub → MobilePromptRefResolver
             → commit: git-graph 最近提交 / chatContext: 扩展在 PC 弹自己的选择器
PWA sendPrompt.refs → hub → bridge.toPlacedMobileRefs → PlacedRef[] → AcpSession.sendPrompt
             → composePromptBlocksFromRefs → ACP prompt blocks
```

**wire 形状**

```ts
MobilePromptRefSuggestion { kind: 'file'|'symbol'|'scmChange'|'openEditor'|'docs'|'commit'|'chatContext',
  label, uri, description?, line?, column?, symbolKind?, scmStatus?, dirPath?,
  commitHash?, chatContextHandle?, text? }
MobilePromptRef = MobilePromptRefSuggestion & { start, end }
SearchPromptRefsPayload { ref, trigger: '@'|'#', query, limit? }
MobilePromptRefSuggestionsResult { entries: MobilePromptRefSuggestion[] }
ResolvePromptRefPayload { ref, kind: 'commit'|'chatContext', query, limit?, handle?, label? }
ResolvePromptRefResult =
  | { kind: 'commit', entries: MobilePromptRefSuggestion[] }
  | { kind: 'chatContext', entry?: MobilePromptRefSuggestion }
```

`label` 是插进正文的文本（文件为 workspace 相对路径；其它为 pill 文本，可含空格）；`uri` 只用于
回传与 PC 侧校验，手机不展示。`dirPath` 仅 docs 必填。commit 的搜索入口 uri 为空，最终项 uri 为
仓库根 URI 并带完整 `commitHash` 与 subject（`text`）；chatContext 的搜索入口 uri 为空并带正整数
`chatContextHandle`，最终项 uri 为空并带扩展返回的正文 `text`（可多行）。

**搜索（renderer `promptRefSearch.ts`）**

- `@`：`loadWorkspaceFiles(scope.root, ...)` + `filterMentionFiles`；文件过多被截断时，再用
  `fileSearch.search` 兜底（非空 query 走 scored；空 query 用 `matchAll: true`），按 uri 去重后
  截断到 limit。
- `#`：六个桌面 headless provider 并行；`scope.narrowed`（会话 cwd 在 workspace 子目录）时
  symbol / scmChange / openEditor 按 `URI.isEqualOrParent` 过滤，docs / commit / chatContext 不过滤。
  commit 入口只在存在 `id === 'git'` 的 sourceControl 时出现（P4-only 工作区不显示）。单组失败 /
  超时只丢该组，返回顺序按数量升序、并列保持 symbol → scmChange → openEditor → docs → commit →
  chatContext。
- 会话只读时仍可查询（只读不写）；会话找不到时回 `session_not_found`，会话没有可用 workspace
  时返回空列表；输出清洗控制字符，身份字段（label / uri / dirPath）超限时直接丢弃该条，不做
  截断（截断后的 token 回传必然无法通过桥校验），只有展示用的 description / scmStatus 允许裁剪。
- 网关再对桥返回值做一次 clamp：最多 50 条，丢弃未知 kind / 空值 / 超长或含控制字符的身份字段；
  chatContext 搜索入口必须带正整数 handle。

**两步选择（renderer `promptRefResolve.ts`）**

- `commit`：取当前选中的 git 仓库（否则第一个 git 仓库），经模块级 Promise 队列串行执行
  `git-graph.setRepo` → `getCommits({ maxCommits, order: 'date', includeRemotes: true })`，避免与
  桌面 `CommitRefPicker` 互相覆盖状态化命令。最多返回 limit 条（默认 50、上限 200，按日期倒序）；
  label 为 7 位短 hash + 60 字 subject，`description` 为 `author · 相对时间`，`text` 为 commit
  subject（≤512）；仓库根映射为 workspace URI。非法 hash / 空正文 / 无法映射的条目丢弃。
- `chatContext`：先确认 handle 仍指向 label 相同的 provider（防句柄复用），再调用
  `IChatContextService.resolveItem(handle, query, { sessionDir })`——扩展在 PC 上弹自己的选择器。
  用户取消或扩展已卸载时返回 `{ kind: 'chatContext' }`（无 entry）；成功时正文去掉不安全控制
  字符，超过 4096 字符截断并记录日志（不含正文）。
- 网关对结果再 clamp：kind 必须与请求一致；commit 条目要求非空 uri + 合法 hash + 非空 text，并按
  请求 limit 截断；chatContext 条目要求 uri 为空且 text 非空。commit 超时 20s，chatContext 120s
  （等 PC 上的选择器），手机端 125s + 5s 宽限。

**发送校验（renderer `mobilePromptRefs.ts`）**

协议层先做一次：`start` / `end` 整数且 `text.slice(start, end) === promptRefPrefix(kind) + label`，
按 start 排序后不重叠；file label 拒绝绝对路径、反斜杠与 `..`；docs 必须带 `dirPath`。v22 起
commit 必须带非空 uri（仓库根）、合法 `commitHash` 与非空 `text`（subject，拒绝控制字符）；
chatContext 的 uri 必须为空、`text` 非空（允许多行 / 制表符，拒绝 NUL）。所有 ref 的
label + uri + text 的 **UTF-8 字节数**汇总不得超过 32KB（ws 帧上限按字节计，按字符会漏算多字节
文本）：手机端超出的 ref 保留为普通文本，网关直接拒绝。其它 kind 不得携带这三个字段。

桥层复检（协议包不知道 workspace）：

- file：用 `URI.joinPath(mentionRoot, label)` 重建 URI，与回传 uri 比对路径身份键；
- symbol / scmChange / openEditor：scheme + authority 必须与 workspace 根一致，且必须落在
  `mentionRoot` 之下（会话收窄时 `mentionRoot` 即 `session.cwd`，未收窄时为 workspace 根）；
- docs：`dirPath` 必须在 `IDocsService.getDocsRoot('user' | 'extensionDev')` 之下，且与 uri 一致；
- commit：uri 必须命中该会话 workspace 内 git sourceControl 的仓库根（仓库根可在会话 cwd 之上，
  因此不受 `mentionRoot` 限制），hash / 正文合法后用 `commitRefFromParts` 重建，与桌面
  `commitToRef` 同形（`_meta.commit`）；
- chatContext：uri 为空、正文非空无 NUL，用 `chatContextItemToRef` 组装为 text block。

任一失败回 `bad_request`，不调用 `session.sendPrompt`。通过后按桌面同款映射：
file / openEditor / scmChange → `resource_link`，symbol / docs / commit / chatContext → `text`
（line/column 与目录说明只有 text block 能原样传给 agent）。

**手机交互（`Composer.tsx` / `ComposerQuickTabs.tsx` / `SlashCommandPanel.tsx` / `PromptRefPanel.tsx`）**

- 面板优先级 `/` > `#` > `@`；150ms 防抖，递增 seq 丢弃过期响应；IME 合成期间不查询，
  composition end 后补一次。
- 输入框为空且 `commands` 非空时，左侧 44×44 快捷按钮插入 `/` 并打开面板；面板顶部
  `ComposerQuickTabs` 提供 `/ 指令`、`@ 文件`、`# 上下文` 三个模式，仅在首个 token 从
  offset 0 开始、光标位于触发符之后且不在二级列表时显示。切换模式原地替换首字符（文本长度、
  query 与光标不变），清除两种 dismissed 状态并关闭二级；`refSearchSeq` 随 trigger 变化递增，
  旧搜索的迟到响应被丢弃。`commands` 为空时 `/` 模式禁用。
- 斜杠面板在 token 存在且 `commands` 非空时保持打开，过滤为空也显示「没有匹配的指令」，
  以便继续切到 `@`/`#`；空列表时 ↑/↓ 不循环，Enter 仍由面板消费（需先 Esc 关闭才能把
  `/zzz` 当普通文本发送）。
- 选中 `#Git Commit…` 后打开二级提交列表（最近 50 条），↑/↓/Enter 选择，「返回」/ Escape 回一级；
  选中扩展 `#` 入口后显示「请在电脑上完成选择…」，扩展在 PC 弹选择器，结果回传后自动插入；PC
  取消或超时（约 2 分钟）则保留原 `#` token。二级等待期间发送按钮禁用，避免把占位文本当普通
  消息发出。
- 文本编辑 / IME / 远端草稿 / prefill / 发送 / 切会话都会递增 seq 并关闭二级，迟到结果丢弃；
  插入前复检开始时捕获的 token 切片仍与文本一致。
- 接受时用区间（`start`/`end`）替换 token，不按 label 重新扫描，因此含空格的符号 / docs label
  也能正确处理；后续文本编辑按 common prefix/suffix 平移已放置区间，与编辑相交的 token 丢弃。
- 发送前用 `collectPlacedRefs` 复检每个区间切片，失效的 ref 不发送；成功后清空文本 / refs；
  失败保留原稿。
- 键盘：无浮层时无修饰键 Enter 发送（与 PC 输入框一致），Shift / Alt / Ctrl / Meta+Enter
  交给 textarea 换行；`secondStep` / 斜杠 / 引用面板打开时 Enter 优先接受候选，加载 / 失败 /
  空候选也消费 Enter、不发送。Enter 始终被消费，空稿 / 附件上传中 / 发送中由 `send()` 的
  `canSend` 守卫直接返回；IME 组合（`isComposing` 或 `keyCode 229`）不拦截。
- 草稿：refs 只写手机 sessionStorage（用于重挂载），**不进入 `MobileDraftPayload`**，PC 草稿里
  不会出现引用药丸；PC 改文本时手机清空本地区间。坏数据 / 切片不匹配的 refs 读取时丢弃；
  commit / chatContext 用 `isSendableMobilePromptRef` 额外要求 hash + 正文齐全。
- 限制：单条 prompt 最多 32 个 ref；label / description 512、uri / dirPath 1024、query 256、
  候选 50；commit 默认 50、上限 200，无分页 / 搜索；chatContext 正文上限 4096、全部 ref 合计
  32KB 字节；
  多仓库沿用 PC 当前选中仓库。v1 仍不支持文件夹与编辑选区上下文。
- v22 与旧 PWA 不兼容，握手精确匹配版本；升级网关后手机需刷新页面。

## 7e. 会话触发器报告读取（HTTP 增量）

触发器会话的手机端提供「查看报告」入口，用于阅读本次 run 的 `report.md`。报告是**按会话身份**
读取的，客户端不传 runId、路径或文件名：

| 方法           | 路径                                                | 说明                           |
| -------------- | --------------------------------------------------- | ------------------------------ |
| `GET` / `HEAD` | `/api/sessions/report?windowId&localId[&durableId]` | 读取该会话触发器 run 的完整报告 |

链路：网关先 `hub.readSessionReportRef(ref)`，经 renderer 桥取 live 会话的
`{ runId, authority? }`（`session.automation.runId` + `session.authority`）；main 再交给触发器
调度器的 `readRunReport(runId, authority)`（PC 报告标签页共用）读取
`<userData>/triggers/runs/<runId>/report.md`，远程 run 经 `triggerPoll` 通道读远端报告。
找不到会话、会话不是触发器启动、没有 runId 或 run 目录已清理时统一 404
`attachment_not_found`，不区分原因；**远程 host 未连接时返回 503 `workspace_not_open`**，
手机据此显示「远程主机未连接，报告暂不可用」而不是「已清理」。缺参数 400；其他方法 405。

**安全边界**：runId 必须是标准 UUID；固定文件名 `report.md`；`realpath` 后必须仍在 runs 根目录
之下；拒绝符号链接与非普通文件；大小上限 `MAX_SESSION_REPORT_BYTES`（512 KB），超限 413；整次
读取有 10s 超时。报告内容按不可信输入处理，手机侧只经 `MarkdownView` 的 AST 渲染，不执行 raw
HTML / 脚本。远程报告的 runId 与路径都不上市线：`authority` 只在 main ↔ renderer 的内部桥上出现。

响应头：`Content-Type: text/markdown; charset=utf-8`、`Content-Length`、
`Content-Disposition: inline; filename="report.md"`，并由统一安全头带 `Cache-Control: no-store`；
`HEAD` 不发送 body。空报告返回 200 + 空 body，由客户端显示空状态。

**协议兼容**：这是纯 HTTP 增量端点，不改变任何 WS 帧，因此**不 bump
`MOBILE_PROTOCOL_VERSION`**；旧 PWA 不会调用它，新 PWA 由网关同源托管。报告可用性受 run 目录
保留策略影响（默认最近 200 个且跳过运行中目录）；已关闭的历史会话需先 resume 打开一次，手机才
能读到其 live `automation`。

## 8. 配对与安全

**开关**：网关默认关闭，必须在 PC 设置页显式开启。

**二维码**：`https://<host>/pair#code=<一次性码>`。

- 一次性码放在 fragment，不进服务器日志与 Referer。
- 局域网自签证书档位附带 `&fp=<SHA-256>`（小写十六进制），与 code 同在 fragment；手机配对页
  把它格式化为大写冒号分组，仅作「期望值」参照——页面 JS 读不到实际 TLS 证书，显示值必然与二维码
  一致，不构成验证；真正的核对是用户在浏览器证书警告/详情里比对实际指纹。Tailscale 档位不附带（证书由 Tailscale 信任）。
- 一次性码 TTL 2 分钟、单次使用、限速、常量时间比较、内存只存哈希。

**设备凭据**：

- 配对成功签发每设备 token（32 字节随机）。
- token 是高熵随机值（32 字节 CSPRNG），不需要抗暴力破解的慢哈希；PC 端只存
  `SHA-256(token)`（base64url），校验时一次哈希后与记录做常量时间比较。scrypt 之类慢哈希
  只对低熵口令有意义，且会让未鉴权连接反复发 `hello` 时耗尽 CPU。
- PC 只存哈希到 `<userData>/mobile/devices.json`（权限 `0600`，当前文件版本 2；旧版记录直接丢弃），
  记录 `name` / `platform` / `createdAt` / `lastSeenAt`。v23 起不再有 `trusted`；旧文件里残留的
  该字段在读写时被忽略，**不 bump `FILE_VERSION`**，否则升级会清空所有已配对设备。
- 手机存 IndexedDB；每次 WS 在 `hello` 帧携带 token。

**防护**：

- Host 与 Origin 校验（防 DNS rebinding）。
- 不发 CORS 通配。
- 每设备连接数上限与速率限制；`hello` 鉴权失败按 `remoteAddress` 滑动窗口限速，
  超限后的 upgrade 直接以 HTTP 429 拒绝，审计按窗口合并避免刷盘。
- 静态页与 WS 响应加 CSP 等安全头。
- 吊销立即断开所有该设备连接并发 `device_revoked`。

**手机与 PC 权限一致（v23）**：v23 移除了设备级 trust、`allowedOnMobile` 投影与高风险值门控。
手机是同一会话的遥控器，可直接切换 `bypassPermissions` / full-access 等配置值，也可提交
`allow_always` / `allow-with-updates` / `exit-plan-bypass` 等持久授权选项，与 PC 审批卡片一致。
保留的校验只在两条边界上：

1. **桥**（`MobileBridgeService`）：会话只读回 `session_read_only`；`requestId` 不匹配回
   `stale_request`；未知选项/值回 `bad_request`。
2. **网关**（`MobileGatewayHub`）：从 `permission_upsert` / 快照缓存每个 request 已下发的
   `optionId` 集合，`resolvePermission` 只路由「本次确实下发过」的选项：缓存中没有该 `requestId`
   （已结算/已清除，或从未下发）回 `stale_request`；选项不在集合内回 `forbidden_operation`。
   缓存缺失不是策略拒绝——手机只可能从网关自己发出的 `permission_upsert` / 快照得知
   `requestId`，而网关先写缓存再发帧。`setConfigOption` 不做值策略检查，只校验桥侧的未知
   configId / value。

手机拥有与 PC 相同的操控权限，只应在自己的设备上配对并依赖设备锁屏；吊销设备仍会立即断开连接。

**审计**：`<userData>/mobile/audit.jsonl`，按大小轮转。记录
`ts` / `device` / `remoteAddress` / `action` / `result` / `detail`。所有会修改状态的命令
（`sendPrompt`、`cancelTurn`、审批/提问、配置、自动执行控制、`newSession`、重命名、关闭、删除、
fork / rewind / 侧边任务、`openSession`、`setSubagentModel`、`restartAgentProcess`、
`setSessionMcpServers`、`startDelivery` / `confirmDeliveryPush` /
`retryDelivery` / `undoDelivery` / `openDeliveryMainWorktree`）都记一条。`detail` 只含
`window=` / `local=` / `agent=` / `error=` 等
定位信息，**绝不记 prompt 正文、feedback、提问内容、消息原文、quote、token、`messageId`、
`sideTaskId` 或文件路径**。只读命令（`getToolCallDetail` / `listWorkspaces` / `listAgents` /
`previewRewind` / `listSideTasks` / `listSessionHistory` / `listDirectory` /
`getNewSessionOptions` / `getSessionSettings`）不审计；`newSession`
的 `detail` 只有 `agent=`，不含工作区路径或所选子目录。子模型写入的 `detail` 不含模型名，
MCP 写入的 `detail` 不含 server 名单。

**PC 设置页**：新增 Mobile Devices 编辑器。

- 注册方式照统一 AI/Agent 设置编辑器的做法：输入 `apps/editor/src/renderer/services/editor/AiSettingsEditorInput.ts`，
  在 `apps/editor/src/renderer/contributions/BuiltInEditorProvidersContribution.ts` 里用
  `registerEditorWithComponent` 注册；动作照
  `apps/editor/src/renderer/actions/agentSettingsActions.ts` 的 `OpenAgentSettingsAction`。
- 内容：开关、监听模式、二维码、设备列表 / 吊销、能力状态（可安装 / 可推送）、最近审计、通知开关。
- 本机浏览器体验入口：网关运行中时状态区提供「在电脑浏览器中打开手机版」，配对 active 时提供
  「在电脑浏览器中打开配对页」。两者都经 renderer 的
  `IOpenerService.open(url, { fromUserGesture: true })` → main `setWindowOpenHandler` →
  `shell.openExternal`，不新增 IPC，也不改网关协议 / 鉴权。手机版入口的 origin 由
  `chooseDesktopOrigin` 选择（优先回环 HTTP，其次 `https://`，最后 `origins[0]`）；配对入口直接
  使用当前选中的 `pairing.selectedUrl`，一次性码仍保留在 fragment。WSLg 下
  `shell.openExternal` 不保证拉起 Windows 浏览器，UI 与用户文档保留手动打开地址的兜底。
  **配置持久化（机器本地）**：`enabled` / `bind` / `lanAddress` / `port` / `allowedHosts` /
  `certificateMode` / `vapidSubject` / `sessionHistoryWorkspaceLimit` / `keepRunningInBackground` /
  `launchAtLogin` 存 `<userData>/mobile/gateway.json`
  （`0600`、原子写入），**不进
  `settings.json`、不跟随 configDir 重定位**，因此多台机器共享 configDir 时各自独立。旧
  `settings.json` 里的 `mobileGateway.*` 不读取、不迁移、不清理——做一次性迁移会把 A 机器的值带给首次
  运行的 B 机器，正是要避免的事。main 独占读写，renderer 经 `IMobileGatewayService` 的 `getConfig` /
  `updateConfig` / `onDidChangeConfig`；`UNIVERSE_MOBILE_*` 环境变量仍优先于文件。

| 场景                       | 行为                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------- |
| 文件缺失                   | 默认配置（网关关闭）；启动不创建文件，执行「打开网关配置 (JSON)」或首次保存时才创建 |
| 空文件                     | 等价于默认配置                                                                      |
| 启动时 JSON / 已知字段非法 | 默认配置 + `error`（网关保持关闭），设置页显示原因                                  |
| 运行中外部编辑非法         | 保留上一次有效配置并广播 `error`；文件被删除则回到默认关闭                          |
| 未知字段                   | 忽略（便于降级回旧版本）；已知字段类型 / 范围非法则整体拒绝                         |

文件是嵌套 camelCase，支持 JSONC 注释与尾逗号；保存时整文件重写，不保留注释。补全与校验的
JSON schema 由 `MobileGatewayConfigurationContribution` 按 `getConfigFileUri()` 注册。
`sessionHistoryWorkspaceLimit` 控制手机会话目录读取多少个最近打开但当前关闭的工作区（默认 20，
1–100；已打开窗口不占名额）；调大意味着更多本地历史文件读取，目录刷新会更慢。

**后台常驻字段（M19）**：

| 字段                      | 默认    | 语义                                                                                                                                                                                                                                                                             |
| ------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keepRunningInBackground` | `false` | 仅在网关启用时生效。为真且托盘就绪时进入后台模式：关闭窗口只是隐藏到托盘，手机保持在线；隐藏窗口空闲 10 分钟且无运行中 / 待审批 / 手机会话订阅时真正关闭。改该字段**不重启网关**（不在 `_applyConfig` 的 `runningKey` 里），只切换后台模式。                                                |
| `launchAtLogin`           | `false` | 登录系统时以 `--background` 无窗口启动。仅**安装版 Windows / macOS** 支持（`supportsLoginItem`：`isPackaged && !e2e && win32/darwin`），且必须同时启用网关与 `keepRunningInBackground` 才会注册登录项——否则登录启动会留下没有托盘入口的隐形进程。Windows 通过 `app.setLoginItemSettings({ args: ['--background'] })` 传参（`args` 仅 Windows 生效）；macOS 不传 args，用 `app.getLoginItemSettings().wasOpenedAtLogin` 判定本次是否登录启动。关闭任一相关开关都会注销登录项，修改同样**不触发网关重启**。 |

## 9. 传输档位与证书

| 档位              | 监听                                                                             | 证书                                                                                                   | 能力                                                       |
| ----------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Tailscale（主推） | 网关只监听 `127.0.0.1` HTTP；由 `tailscale serve` 暴露 `https://<机器名>.ts.net` | Tailscale 自动签发与续期                                                                               | 安装 + SW + Web Push + 麦克风；iOS / Android 都完整        |
| 局域网            | 监听用户选定网卡 IP（非 `0.0.0.0` 默认），`https.createServer`                   | 默认自签叶证书；可选 `root-ca`（根证书 + 叶证书），SAN 含当前 LAN IP + PC 主机名，SHA-256 指纹进二维码 | 保证遥控 + 加密；安装 / 推送需手机信任证书，iOS 推送不保证 |
| 开发 / e2e        | `127.0.0.1` HTTP；或显式 `UNIVERSE_MOBILE_INSECURE=1` 的局域网明文               | 无                                                                                                     | localhost 是安全上下文，SW 可用，无推送                    |

**局域网证书（M5，两种模式）**：

- `certificateMode = 'self-signed'`（默认）：单张自签叶证书，存
  `<userData>/mobile/tls/{cert.pem,key.pem}`（`0600`，原子写入）。Node 内置 `crypto` 只能解析
  X.509、不能签发，因此用 `selfsigned`（v5，基于 WebCrypto / `@peculiar/x509`，无 native addon；
  见 catalog）。私钥为 EC P-256，签名 SHA-256。
- `certificateMode = 'root-ca'`：同目录增加 `ca-cert.pem` / `ca-key.pem`（`0600`）。根证书为
  EC P-256、`cA:true`、`keyCertSign`/`cRLSign`、`pathLenConstraint:0`、有效期 10 年；叶证书由该
  根签发（365 天）。根在有效期内复用，叶按地址 / 到期续签，续签不改变手机已安装的信任锚。切回
  `self-signed` 时检测到叶证书的签发者不是自身会重新签发；反向切换同理，因此旧模式的叶证书不会
  被另一模式复用。
- SAN = 当前监听地址 + `os.hostname()`（规范化小写、去尾点）；如果 `gateway.json` 的 `lanAddress`
  或 `UNIVERSE_MOBILE_LAN_ADDRESS` 改变，下次启动重新签发。
- 有效期 365 天；剩余不足 30 天时自动续签。证书与私钥不匹配、文件损坏或读不出时同样重签。CA
  文件损坏 / 与私钥不匹配 / 过期时重建根证书（此时手机需重新安装）。
- 指纹是 DER 证书的 SHA-256（小写十六进制）。`MobileGatewayStatus.certificate` 携带
  `{ fingerprint, addresses, expiresAt, caFingerprint?, caExpiresAt? }`；`fingerprint` 始终是叶证书，
  `caFingerprint` 仅在 root-ca 模式存在。PC 设置页分别展示两者，配对 URL 的 `fp` 仍是叶证书。
- root-ca 模式额外暴露 `GET|HEAD /api/cert`：返回根证书 DER
  （`application/x-x509-ca-cert`、`Content-Disposition: attachment`、`no-store`），无鉴权但照常
  走 Host/Origin 校验；非 root-ca 或非 TLS 时返回 404。根私钥绝不进入状态、日志或 HTTP。
  手机侧在连接诊断的「已到达 PC，但 WebSocket 握手失败」分支给出下载链接与 iOS / Android 安装步骤。
- `capabilities.installable/push` 只认 `allowedHosts` 提供的受信任 HTTPS 源；局域网源不算——
  即使 root-ca 模式下手机已安装根证书，PC 也无法探测该信任状态。
- 生产构建允许局域网档 HTTPS；仍拒绝非回环明文 HTTP。开发调试可设
  `UNIVERSE_MOBILE_INSECURE=1` 退回明文（状态与 UI 显示警告），打包版忽略该值并报错。

**主机名 Host 白名单**：局域网 + TLS 时，`os.hostname()` 会同时进入证书 SAN 与 Host 白名单。
白名单只加 `<hostname>:<port>`（`buildAllowedHosts` 的 `localHostnames`），**不加裸主机名**：
裸主机名属于 Tailscale Serve 的 443 语义，只能由 `allowedHosts` 显式配置。`buildOrigins` 在 IP
源之后追加 `https://<hostname>:<port>`，因此配对二维码默认仍是 IP；主机名可能解析到
Tailscale/WSL 等多个地址，PC 设置页会把它标为 iOS 可选备用地址并给出警告。

**连接可观测性与诊断**：

- `GET|HEAD /api/health`（无鉴权、Host/Origin 校验、`no-store`）返回
  `{ status: 'ok', serverVersion, protocolVersion }`，供手机在 WS 失败时区分「没到 PC」与
  「到了 PC 但 TLS/WS 被拒」。不 bump `MOBILE_PROTOCOL_VERSION`（无 wire 帧变化）。
- HTTPS server 监听 `tlsClientError`，升级拒绝路径（Host/Origin/path/连接数/限流）统一审计
  `tls_handshake_failed` / `upgrade_rejected`；同一 remote + 原因 60 秒内只写一条审计，其余降为
  debug 日志，避免重试刷盘。`detail` 截断到 240 字符（TLS 错误可能带证书链）。
- `onDiagnostic` 把审计事件回传给 `MobileGatewayMainService`；证书拒绝（`certificate_unknown` /
  alert 46）且来源不是本机时，`MobileGatewayStatus.tlsTrustWarning` 带上时间与来源，设置页显示
  「手机未信任当前证书」及处理建议。**这一层失败没有 HTTP 请求，只有 PC 侧能看到**；手机可能被
  旧缓存页面困住，永远显示「离线」。
- 手机 `MobileSocket` 暴露 `onReconnectAttempt`（`hello_ok` 归零）与 `retryNow()`；`MobileClient`
  在第 3 次连续重连后探测 `/api/health`（最小间隔 15s，成功连接即清空），并暴露
  `retryConnection()` / `retryDiagnosis()`。探测结果是 HTTP 层分类（`ok` / `forbidden` /
  `not-found` / `http-error` / `invalid-response` / `network-error` / `protocol-mismatch`），UI 据此
  给出可执行提示。迟到的探测结果用连接代际号丢弃，避免重连成功后又被旧结果覆盖。
  `network-error` 同时覆盖「离线」与「TLS 在 HTTP 之前被拒」两种情况，文案提示清除网站数据 /
  无痕窗口 / 根证书模式。

**WSL2**：

- WSL2 默认 NAT，Windows 侧访问不到 WSL 内的局域网监听地址。要么在 Windows 上
  `netsh interface portproxy` 转发到 WSL IP（并放行防火墙），要么改用 mirrored 网络模式。
- 推荐 Tailscale 与 Electron 都装在 Windows 宿主；WSL 内开发时同样需要 portproxy / mirrored。
- 证书 SAN 只含 WSL 内看到的地址；通过 portproxy 访问时手机连接的是 Windows 地址，需把
  `gateway.json` 的 `lanAddress` 设为该地址并确认证书 SAN 覆盖它（否则浏览器报名称不匹配）。
- e2e 环境约束见 [wsl-e2e.md](wsl-e2e.md)。

**Tailscale 注意事项**：

- `*.ts.net` 主机名会进入公开 CT 日志。
- Tailscale Serve 有 WS 空闲断连 / query 问题的报告，因此必须做心跳与自动重连，token 走首帧而非 query。
- 若 Serve 不稳定，备选 `tailscale cert` + 网关自管 HTTPS；该证书**不会自动续期**，需要定时续期任务。

**局域网档注意事项**：

- `lanAddress` 留空时按「私网地址优先、物理网卡优先」排序，`169.254.0.0/16` 链路本地地址直接排除
  （Windows 会给未拿到 DHCP 租约的虚拟网卡/断开的 VPN 分配它）；候选列表随
  `MobileGatewayStatus.lanAddresses` 下发，设置页的地址下拉由它渲染。
- Windows 首次监听非回环地址会弹防火墙授权。
- iOS 有本地网络隐私提示；自签证书还需在系统里接受/信任，否则 Service Worker 与推送不可用。
- iOS 26 对裸 IP 的 `ws` 有失败报告：局域网 + TLS 时配对页额外提供 `<hostname>:<port>` 源，并可选用
  `root-ca` 模式安装受信任根证书；若手机无法解析主机名，IP 仍是默认源。失败时以手机诊断卡 +
  PC 侧 `tls_handshake_failed` / `upgrade_rejected` 审计判断卡在 TCP、TLS 还是 WS。

## 10. 通知

**公共信号**：抽出 `AgentAttentionSignal`，取值
`permission` / `question` / `completed` / `errored`，其中 `completed` 带 250ms 防抖
（对齐 `AgentNotificationContribution.ts` 的 `COMPLETION_ANNOUNCE_DELAY_MS`）。
桌面通知与手机桥共用同一信号，保证两端边沿一致。

**投递**：

| 场景                                     | 通道              |
| ---------------------------------------- | ----------------- |
| 手机有前台连接（`client_state visible`） | WS `notification` |
| 手机无前台连接                           | Web Push（VAPID） |

- 网关只对「通知开关打开且 kind 未被过滤」的设备发送；`kinds` 缺省表示四类全收。
- 通知偏好的权威源是 PC 的 `devices.json`；握手时经 `hello_ok.notificationPrefs` 回传（含
  `enabled:false` 的记录），手机端据此回填设置抽屉，不落 localStorage。
- 有前台连接时优先走 WS；发送失败或无前台连接时回落到 Web Push。
- VAPID 密钥对存 `<userData>/mobile/vapid.json`（`0600`，原子写入），依赖 `web-push`；
  `gateway.json` 的 `vapidSubject` 缺省 `https://universe-editor.example.com`（须为 `mailto:` 或 `https:`）。
- 推送 TTL 1 小时；`permission` / `question` 用 `urgency: high`，其余 `normal`；载荷上限 4KB。
- 推送载荷只有 `{ id, kind, title, body, url, tag, at }`：标题 = 会话标题（缺失时 Agent 名），
  正文 = 固定的中文类别（`等待审批：<工具标题>` / `Agent 提问` / `已完成` / `出错`）。
  **绝不携带 prompt、工具输出或用户反馈**。
- endpoint 只接受 HTTPS 且主机命中已知推送服务允许列表（`fcm.googleapis.com`、
  `web.push.apple.com`、`*.push.apple.com`、`*.notify.windows.com` 等），否则回
  `server_error{bad_request}`；审计只记录主机名，不记录带能力 token 的完整 endpoint。
- 推送返回 404 / 410 时删除该设备的订阅；其他失败只记日志，不向调用方抛出。
- `push_subscribe` / `push_unsubscribe` 写审计；逐条推送不写审计。

**限制**：

- 推送经 Apple / FCM，PC 需能访问公网。
- iOS 需 16.4+、添加到主屏幕、由用户手势授权通知；iOS 不使用通知 action 按钮。
- SW 不能在后台保持 WS；后台只能靠推送。
- 载荷约 4KB，不允许静默推送。

**抑制矩阵**：

| 设备通知开关 | kind 命中 | PC 有窗口聚焦 | `alwaysNotify` | 结果                         |
| ------------ | --------- | ------------- | -------------- | ---------------------------- |
| 关           | —         | —             | —              | 不发                         |
| 开           | 否        | —             | —              | 不发                         |
| 开           | 是        | 是            | 否             | 不发                         |
| 开           | 是        | 是            | 是             | 发（前台 WS 优先，否则推送） |
| 开           | 是        | 否            | —              | 发（前台 WS 优先，否则推送） |

`notifications.enabled=false` 的设备不会让 renderer 进入 attention-only 模式；只要至少一台设备
打开通知，hub 就在没有收件箱订阅者时也保持 `startAttention()`。带 `autoResolve` 的审批不发通知
（见 §5）。

**深链**：`/s/<durableId || windowId:localId>`；审批类附加 `?focus=pending`，打开会话后定位到底部
待处理卡片。SW 收到 `notificationclick` 时优先 `focus()` 现有窗口并 `postMessage`
（`{ type:'mobile-navigate', url }`），否则 `openWindow`。

## 11. 工程结构

**新包**

| 包                         | 内容                                                          |
| -------------------------- | ------------------------------------------------------------- |
| `packages/mobile-protocol` | WS 消息、命令/事件 DTO、错误码、版本常量；运行时零依赖        |
| `packages/acp-view-model`  | 纯逻辑：`ansi`、diff、文件路径链接、markdown 渲染、内容上限等 |

**M2 已抽取 `packages/acp-view-model`**（运行时零依赖，SDK 仅 `import type`）：

| 模块               | 来源                                                                   |
| ------------------ | ---------------------------------------------------------------------- |
| `ansi`             | `apps/editor/src/renderer/services/acp/ansi.ts`                        |
| `filePathLink`     | `apps/editor/src/renderer/services/acp/filePathLink.ts`                |
| `markdownRenderer` | `apps/editor/src/renderer/services/acp/markdownRenderer.ts`            |
| `contentLimits`    | `apps/editor/src/renderer/services/acp/session/acpContentLimits.ts`    |
| `terminalOutput`   | 从 `session/acpSessionUpdateMeta.ts` 拆出的纯函数 `readTerminalOutput` |
| `lineDiff`         | `apps/editor/src/renderer/workbench/agents/lineDiff.ts`                |

editor 原位置保留 re-export，import 不变。`acpSessionUpdateMeta` 其余函数仍留在 editor：
它们依赖 `DiffHunk`、`AcpModelCost`、`parseMcpToolName` 等编辑器模型类型，不属于纯 view-model。
`acpSessionModel` 的类型拆分仍留到第二期；M2 用映射函数 + 编译期检查防漂移。

**新应用 `apps/mobile`**：Vite + React，自带 `manifest` 与 `sw`。

**首屏主题**：网关 CSP 是 `default-src 'self'`，`index.html` 不能内联脚本。主题偏好在
`apps/mobile/public/theme-boot.js`（同源外部同步脚本）里于首帧前读取 localStorage 并写入
`<html data-theme>` / `meta[theme-color]`；`src/theme.ts` 负责后续切换与系统监听。该文件被
`sw.js` 预缓存（修改其内容必须 bump `CACHE_NAME`），并由网关按 `no-cache` 提供。主题、会话
显示与会话操作确认偏好（`universe.mobile.theme` / `universe.mobile.sessionDisplay` /
`universe.mobile.sessionCloseConfirm` / `universe.mobile.sessionRemoveConfirm`）都是手机本地
localStorage，不走协议。后两个 key 的值为 `ask` / `never`，缺失时按 `ask`（需要确认）处理。

**复制消息 / 复制成图片**：消息 `⋯` 里的复制操作完全在 `apps/mobile` 客户端实现，不新增协议帧。
复制文本优先 `navigator.clipboard.writeText`，非安全上下文（局域网自签证书）退回 `textarea` +
`execCommand('copy')`。复制成图片按需动态加载 `html-to-image` 捕获当前消息 DOM（过滤
`.message__actions`、`skipFonts`、失败远程图用透明占位），并在点击的同步栈内调用
`navigator.clipboard.write`——WebKit 在 `await` 之后会丢失用户激活并拒绝写入；图片剪贴板不可用时
打开预览浮层（长按 / 分享 / 保存）。捕获库需要把 blob 图片 fetch 成 data URL，因此网关 CSP 的
`connect-src` 含 `blob:`；不放开远程 `http(s)`，远程图片在截图中保持占位。

**Markdown / Mermaid 渲染**：手机端的 Markdown 由 `apps/mobile/src/markdown/MarkdownView.tsx`
基于共享 AST（`@universe-editor/acp-view-model`）自行渲染。` ```mermaid ` 围栏走
`MermaidBlock`，经共享包 `packages/mermaid-runtime` 懒加载 `import('mermaid')`；首次出现图表时
从网关下载同源动态 chunk（CSP `default-src 'self'` 无需放开 CDN，`style-src 'unsafe-inline'`
覆盖 mermaid 注入的样式），之后由 Service Worker cache-first 缓存。桌面与手机共用同一个 loader
与 `securityLevel: 'strict'`（DOMPurify）。流式消息只门控最后一个 AST 节点，已完成的图表可先渲染；
点击图表进入 `PanZoomOverlay` 全屏查看，与图片预览共用捏合 / 拖动 / 双击 / 下滑手势；
Mermaid 预览按 SVG 的 viewBox 与视口计算缩放上限（`mermaidPreviewScale.ts`，保证每个 SVG 单位
至少 2 CSS px，4x 起、24x 封顶），图片预览仍保持 4x。全屏 SVG 内容盒刻意保持未合成：不加
`will-change`、用 2D `translate(...)` 而不是 `translate3d(...)`、也不做 `transform` 过渡。
否则 Chromium 会按布局尺寸把内联 SVG 光栅化成纹理，放大时只是放大这张位图，矢量就发糊；
去掉这些提示后每次缩放都按最终尺寸重新光栅化。桌面端 `markdown.module.css` 的
`.mermaidContent` / `.mermaidOverlayContent` 有同一约束和注释，手机端由
`apps/editor/e2e/specs/mobile/gateway.spec.ts` 的 Mermaid 用例校验。

**M4 通知实现位置**：

| 位置                                                                      | 职责                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `apps/editor/src/renderer/services/acp/session/agentAttentionSignal.ts`   | 四类边沿的共享信号（无配置依赖）                                               |
| `apps/editor/src/renderer/services/mobileGateway/MobileBridgeService.ts`  | `startStreaming` 内转发 attention；`startAttention` / `stopAttention` 轻量模式 |
| `apps/editor/src/main/services/mobileGateway/mobileNotificationRouter.ts` | 抑制矩阵、正文构造、WS / 推送抉择、4KB 限制、404/410 清理                      |
| `apps/editor/src/main/services/mobileGateway/webPushSender.ts`            | `web-push` 的可注入薄包装（测试不发网络）                                      |
| `apps/editor/src/main/services/mobileGateway/vapidKeys.ts`                | VAPID 持久化（`0600`）                                                         |
| `apps/editor/src/main/services/mobileGateway/pushEndpoint.ts`             | 推送服务主机允许列表                                                           |
| `apps/mobile/src/notifications/pushNotifications.ts`                      | 能力探测、用户手势授权、`PushManager.subscribe`                                |
| `apps/mobile/public/sw.js`                                                | `push` 展示与 `notificationclick` 深链                                         |

**Service Worker 缓存回退标记**：`sw.js` 的导航 `networkFirst` 在请求失败回退缓存时记录时间戳，
并向所有窗口广播 `mobile-shell-from-cache`；页面可用 `mobile-shell-status` 查询（`fromCache` /
`at`），`InboxPage` 据此显示「当前页面来自缓存」。这条提示解决的是「手机丢失证书信任 → 导航在
TLS 阶段失败 → SW 返回旧 shell → 页面看起来正常但永远离线，且 PC 端升级无法到达手机」的死循环。
真实案例：iPhone 的 TLS 握手被本机以 `certificate_unknown` 拒绝，浏览器清除网站数据并重新接受
证书后恢复；期间 PC 审计只有 `tls_handshake_failed`，没有 `hello`。

**机器本地配置实现位置**：

| 位置                                                                   | 职责                                                                         |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `apps/editor/src/shared/ipc/mobileGatewayService.ts`                   | 配置 DTO、默认值、patch / state / result 类型与 `IMobileGatewayService` 契约 |
| `apps/editor/src/main/services/mobileGateway/gatewayConfigFile.ts`     | `gateway.json` 解析、patch 校验、合并与序列化（纯函数）                      |
| `apps/editor/src/main/services/mobileGateway/gatewayConfigStore.ts`    | 串行读写队列、原子写、`fs.watch` 外部变更与自写抑制                          |
| `apps/editor/src/main/services/mobileGateway/gatewayConfig.ts`         | 运行时解析：环境变量优先级、绑定地址、allowed origins                        |
| `apps/editor/src/renderer/contributions/MobileGatewayContributions.ts` | `gateway.json` 的 JSON schema 注册                                           |
| `apps/editor/src/renderer/actions/mobileActions.ts`                    | `workbench.action.mobile.openGatewayConfigJson`                              |

**后台常驻实现位置（M19）**：

| 位置                                                                      | 职责                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/editor/src/main/services/backgroundMode/backgroundModePolicy.ts`    | 纯决策（全单测）：`isBackgroundModeActive`、`decidePrimaryWindowAction` / `decideActivateAction`、`planSessionPersist`、`updateIdleState`、`supportsLoginItem`；固定 10 分钟回收 / 30 秒扫描 |
| `apps/editor/src/main/services/backgroundMode/backgroundModeMainService.ts` | 托盘生命周期、配置订阅、空闲扫描、登录项对齐；只经窄接口驱动窗口服务                                                                                                                  |
| `apps/editor/src/main/services/window/windowMainService.ts`               | `hidden` 创建、`hideWindow` / `revealWindow` / `getHiddenWindowInfos` / `getVisibleWindowCount`、close 拦截顺序、退出确认前临时显示、持久化过滤、`openWindowForFolderInBackground`（见 §6） |
| `apps/editor/src/main/environment/configItems.ts` + `apps/editor/src/main/cliArgs.ts` | `--background` 启动项；`environmentMainService.background` 与 `hasBackgroundFlag`；macOS 另看 `wasOpenedAtLogin`                                                                    |
| `apps/editor/src/main/index.ts`                                           | `window-all-closed` 的后台模式守卫、second-instance / `activate` 路由、`--background` 无窗口启动、`__E2E_MAIN__` 主进程探针                                                              |
| `scripts/release/runtime-resources.mjs`                                   | 把 `public/icon.ico` stage 到 `resources/tray/icon.ico`（托盘图标必须在 asar 外）                                                                                                        |

**构建与打包**（M5 已落地）：

1. `runtime:stage` 先跑 `pnpm --filter @universe-editor/mobile build`，产出 `apps/mobile/dist`
   （`apps/mobile` 用 `vite build --watch` 供开发）。`pnpm dev` / `pnpm dev:run` 启动前还会跑
   `scripts/dev/ensure-mobile-assets-build.mjs`：按输入指纹（mobile 自身 + 经 dist 解析的
   mobile-protocol / acp-view-model / mermaid-runtime / workbench-ui 源码）自检，过期时用 turbo 重建。否则 bump
   `MOBILE_PROTOCOL_VERSION` 后，网关（main 走 src alias，立即是新版）仍托管旧 PWA，
   手机握手一律 4400「版本不一致」，且刷新页面也拿不到新文件。设置了
   `UNIVERSE_MOBILE_ASSETS_DIR` 时该自检跳过（自定义资源目录由使用者负责）。
2. `scripts/release/runtime-resources.mjs` 将其 stage 到 `.runtime-resources/mobile`，
   `REQUIRED_SOURCE_FILES` 以 `mobile/index.html` 为哨兵；缺失时 `verify-source` /
   `verify-packaged` 直接失败。
3. `apps/editor/electron-builder.yml` 的 `extraResources`（`.runtime-resources` → `.`）带入
   `resources/mobile`。
4. 生产从 `process.resourcesPath/mobile` 托管；开发从 `apps/mobile/dist`；
   `UNIVERSE_MOBILE_ASSETS_DIR` 覆盖两者。
5. `apps/editor/e2e/fixtures/mobileAppTls.ts` 用 `UNIVERSE_MOBILE_BIND=lan` +
   `UNIVERSE_MOBILE_PORT=0` 在回环地址上验证自签 HTTPS、证书状态与 WSS 配对链路。

**样式**：`packages/workbench-ui` 的原子组件目前经 `Spinner` 传递依赖 `@universe-editor/platform`，
直接引主入口或 `./atoms` 都会把编辑器内核带进 PWA。M1 手机侧自写少量控件（按钮 / 输入 / 加载态）
并使用自带 `mobile.css`（触控目标 44px、正文 15–16px），**不改桌面 token**；待 atoms 剥离 platform
依赖后再评估复用。Session 的额度浮层从不依赖平台的 `@universe-editor/workbench-ui/usage` 子入口复用桌面视图，并从 `tokens.css` 加载共享尺寸令牌；不要改用包的主入口。

**环境变量**

| 变量                          | 作用                                          |
| ----------------------------- | --------------------------------------------- |
| `UNIVERSE_MOBILE_GATEWAY`     | 强制开启网关（开发/测试）                     |
| `UNIVERSE_MOBILE_PORT`        | 监听端口                                      |
| `UNIVERSE_MOBILE_BIND`        | 绑定地址                                      |
| `UNIVERSE_MOBILE_LAN_ADDRESS` | 局域网档绑定/证书地址（测试与开发；覆盖设置） |
| `UNIVERSE_MOBILE_INSECURE`    | 允许非回环明文 HTTP（开发专用；打包版拒绝）   |
| `UNIVERSE_MOBILE_ASSETS_DIR`  | 覆盖静态资源目录                              |
| `UNIVERSE_MOBILE_E2E_CODE`    | e2e 用固定一次性码                            |

`UNIVERSE_MOBILE_PORT=0` 仅从环境变量接受（测试用临时端口）；设置文件里的端口仍要求 1–65535。

**加固（M5）**：

- CSP 加 `base-uri 'self'` / `form-action 'self'` / `frame-ancestors 'none'`；补
  `X-Frame-Options: DENY`；HTTPS 档位加 `Strict-Transport-Security`。
- 页面上限复用协议常量：客户端帧 64KB、服务端帧 1MB、会话出站队列 1MB、prompt 32KB。
- 连接上限：每设备 4 条、全局 64 条；配对设备上限 32 台；配对码同时只有一个、2 分钟过期、
  每 IP 每分钟 5 次尝试、连续 10 次失败作废。
- 审计 `audit.jsonl` 按大小轮转，保留 3 份历史（`audit.jsonl.1..3`），读取时按旧→新拼接。

**测试**：

- `apps/mobile`：Playwright 移动视口，对假网关测 UI；推送能力 / SW handler 用 happy-dom + `node:vm` 假 `self`。
- `apps/editor` e2e：冷启动 Electron + 第二个移动视口 context，走通
  配对 → 收件箱 → prompt → 审批全链路；前台通知用例经第二条同设备 WS 打开通知偏好，断言
  `notification` 帧落到 toast 并可跳转。**Web Push 不在 e2e 覆盖**（headless Chromium 无可用推送服务），
  由 `mobileNotificationRouter` / `webPushSender` / `vapidKeys` 单测兜底。
- 局域网 HTTPS：`mobile/gateway.spec.ts` 的 TLS 用例用独立冷启 fixture（`mobileAppTls.ts`）验证
  `https` 源、证书指纹、HSTS、配对与 WSS 收件箱；证书续签判定、指纹、审计轮转、设备/连接上限
  由单测覆盖。
- 冒烟：`@p0` 覆盖网关启动、原生 WS「配对 → hello → 收件箱快照」与手机 PWA 配对路径，纳入
  `pnpm e2e:smoke`。
- 后台常驻：`mobile/backgroundMode.spec.ts`（@p1）覆盖「关最后一个窗口 → 隐藏且网关 / 手机 WS 仍
  在线」、无可见窗口时 recent-only 工作区隐藏开窗且不弹回已隐藏窗口、主进程 `exit()` 正常退出、
  `--background` 冷启动 0 窗口与 `show()` 恢复；空闲回收、持久化过滤与登录项平台分支由
  `backgroundModePolicy` / `backgroundModeMainService` 单测覆盖。
- 协议负向测试：未授权、超长帧、坏 JSON、越权命令、非允许列表的 push endpoint。
- 附件：`mobileAttachmentStore` / `attachmentNames` / 网关 HTTP API 单测覆盖配额、TTL、设备隔离、
  越权与 413；`mobile/gateway.spec.ts` 的 `@p0` 用例从手机 UI 上传图片 + 文件，断言 PC 收到
  image / resource_link block 且手机时间线出现缩略图与文件卡。
- 会话图片：`mobileImagePath` 纯函数单测覆盖相对 / 绝对 / `file:` / UNC / 越界 / remote-ssh 映射；
  `MobileBridgeService` 覆盖 image ordinal、mobileAttachment 跳过、truncated、MIME 白名单、realpath
  与符号链接根；网关 HTTP 单测覆盖鉴权、参数校验、HEAD、响应头与 CSP；`mobile/gateway.spec.ts`
  另断言用户附件缩略图与 Agent ACP / markdown `data:` 图片都能打开全屏预览（含滚动锁与关闭）。
- 交付：`extensions/git/src/__tests__/deliveryGit.test.ts` 用真实 git + bare remote 覆盖 inspect /
  ff-only / 分叉 / 脏树 / 临时 worktree / 空提交 / 合并提交 / 冲突 / 冲突解决的越界修改与残留
  标记 / push / sync 分桶 / undo / 锁；`sessionDeliveryService.test.ts` 覆盖 preview 期望、
  side task 失败与空消息、冲突 resolver、确认推送、后台推送的成功 / 失败 / 异常远端复核 /
  重复确认防护、撤销守卫与重启恢复；`MobileBridgeService` / `mobileGatewayHub` 覆盖 delivery
  投影、命令路由（含后台推送入口）、跨窗口 busy 与 `delivery_busy` guard；
  协议包测试覆盖 v18（含 `deleteHistorySession` payload）与四个交付错误码。

## 12. 里程碑

| 里程碑 | 内容                                                                                                                                                                              | 验收                                                                                                                                                                                         |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1     | 协议包、网关骨架、配对、设备管理、PC 设置页、手机配对页 + 空收件箱                                                                                                                | 默认关闭；扫码配对成功；吊销即断；未授权被拒                                                                                                                                                 |
| M2     | 只读镜像：收件箱聚合、会话快照/增量、摘要与详情、抽 `acp-view-model`                                                                                                              | 多窗口会话状态与 PC 一致；流式不卡；重连一致                                                                                                                                                 |
| M3     | 交互：prompt / 停止 / 模式模型、审批仲裁、倒计时下沉、新建会话（含自动开窗）、审计                                                                                                | 双端审批只生效一次；重连恢复卡片；tab 未开倒计时照常执行                                                                                                                                     |
| M4     | 通知：`AgentAttentionSignal`、WS 通知、Web Push、PC 焦点抑制（已落地）                                                                                                            | 两端边沿一致；不重复；点击直达会话                                                                                                                                                           |
| M5     | 打包、局域网自签 HTTPS、安全加固、Tailscale / WSL 与用户文档、纳入冒烟（已落地）                                                                                                  | 安装包含 `resources/mobile`；`check:full` 与 `e2e:smoke` 通过                                                                                                                                |
| M6     | 会话附件：HTTP 上传/下载、设备隔离与 TTL、ACP image / resource_link、手机附件 UI 与时间线展示（已落地）                                                                           | 图片与文件经手机发出后 agent 收到正确 block；时间线显示缩略图 / 文件卡；限额与越权用例覆盖                                                                                                   |
| M7     | Fork / Rewind / 侧边任务：协议 v6、非激活分叉与恢复、回退 dry-run、侧边任务列表 / 打开 / 级联删除（已落地）                                                                       | 手机分叉与打开侧边任务不抢 PC 焦点；回退先预览再执行；首条用户消息 / 运行中 / 能力位边界正确                                                                                                 |
| M8     | 会话目录：协议 v7、`listSessionHistory` / `openSession`、手机 `/sessions` 页（搜索 / 状态过滤 / 按天分组）、已关闭会话重新打开（已落地；v10 扩展见 M10）                          | 打开历史会话不抢 PC 焦点；live 行不重复 resume；跨工作区 / 归档 / 侧边任务 / 无消息行不出现                                                                                                  |
| M9     | 受信设备：协议 v9、PC 逐设备开关、按连接宽化投影、审计与手机设置状态展示（已落地；v23 整体移除，见 M18）                                                                          | 默认不受信；开启后手机可切 bypass / 持久授权；关闭后恢复 `forbidden_operation`；grant / revoke 有审计                                                                                        |
| M10    | 会话目录覆盖最近工作区：协议 v10、main 只读读盘、已打开优先去重、N 可配（默认 20）、未打开工作区点击后自动开窗恢复、远程工作区同链路、手机提示（已落地）                          | 目录列出已打开 ∪ 最近 N 个关闭工作区；同 durable id 只出现一次且打开窗口优先；点未打开工作区的行会自动开窗并恢复；远程工作区可列出并在开窗失败时回 `workspace_not_open`；收件箱仍只显示 live |
| M11    | 手机交付：协议 v14、git 扩展交付原语、renderer 交付状态机与提交信息 side task、冲突 agent 解决、待推送确认、推送与 worktree 同步、撤销与重启恢复（已落地）                        | 干净 / 脏源交付到「待推送」；确认后 push 并同步；冲突自动解决或安全失败且 main 不动；main / 远端移动时拒绝撤销；绝对路径不下发手机                                                           |
| M12    | 手机推送分支：协议 v16、git 扩展 `inspectPushBranch` / `pushBranch`、远端分支名可改、分叉阻断、绝不 force push（已落地）                                                          | 会话分支可 publish 到远端；分叉 / 已推送 / 进行中操作给出 blocker；临时分支可改名到 `tasks/...`；不改 main、不设已有 upstream                                                                |
| M13    | 手机会话目录删除：协议 v18、`deleteHistorySession`、左滑 / 长按 + 二次确认、多窗口历史镜像同删（已落地）                                                                          | 打开窗口的历史行可删且 PC 标签页关闭；未打开工作区行无删除入口；删除后目录刷新不复活；live 竞态仍走既有删除守卫                                                                              |
| M14    | 新建会话支持工作区内子目录：协议 v21、`listDirectory` 只读浏览、`newSession.workspace.relativePath?`、main `IFileService` 列举、symlink / 路径 / 条目预算守卫（已落地）           | 手机可逐级浏览并选择工作区内目录；创建后 PC 会话 cwd 落在该子目录；越界 / 非法路径回 `bad_request`；远程工作区同链路                                                                         |
| M15    | 新建会话目录记忆与项目根：协议 v22、`getNewSessionOptions` 只读命令、复用 `acp.lastSessionCwd`、工作区 `acp.projectRoots` 快捷区（已落地）                                        | 新建页继承该工作区上次创建目录且失效回落根；切换工作区按各自记忆恢复；项目根快捷区只跳转、确认后创建；工作区外路径不下发                                                                     |
| M16    | `#` 两步引用：协议 v22、`commit` / `chatContext` 搜索入口与 `resolvePromptRef`、git-graph 串行取提交、扩展在 PC 弹选择器、发送重建（已落地）                                      | 手机可选最近提交并发送 `_meta.commit`；扩展入口结果回传后自动插入；PC 取消 / 超时保留 token；协议与三层 clamp 覆盖坏字段                                                                     |
| M17    | 会话内参数配置：协议 v23、`getSessionSettings` / `setSubagentModel` / `restartAgentProcess` / `setSessionMcpServers`、子模型 FORCE 成对写入、MCP 会话白名单与 live 状态（已落地） | 手机可查看候选并写会话主机 settings；非 claude / 只读 / 跨 agent 名字被拒；运行中重启先确认；MCP 切换在 idle 后收敛                                                                          |
| M18    | 手机权限与 PC 一致：协议 v23、删除设备 trust / `allowedOnMobile` / 高风险值门控，手机可直接切换 bypass 与持久授权（已落地）                                                   | 手机审批卡片与配置选择器不再隐藏选项；未下发选项仍回 `forbidden_operation`；PC 设置页无「允许高风险操作」开关                                                                                |
| M19    | 手机后台常驻：托盘、关窗隐藏、后台模式下的隐藏开窗、空闲回收、登录自启与 `--background` 无窗口启动（已落地）                                                                      | 关最后一个窗口后手机仍在线；无可见窗口时手机新建会话隐藏开窗且不弹回已关窗口；退出走正常确认流程；`--background` 冷启动 0 窗口，托盘「显示」恢复可见窗口                                         |

## 13. 已确认的决策记录

日期：第 1–7 条为 **2026-11-08**，第 8–11 条为 **2026-11-09**，第 12 条为 **2026-11-10**，
第 13 条为 **2026-11-11**，第 14–15 条为 **2026-11-12**，第 16–22 条为 **2026-11-13**。

1. **局域网档接受降级**：只保证遥控 + 加密；完整 PWA / 推送能力限 Tailscale 档。
2. **手机与 PC 权限一致（v23 修订）**：手机是同一会话的遥控器，不单独设高风险门控；
   `allow_always` / bypass / 自动批准策略与 PC 一样可用，只保留桥与网关的只读 / stale /
   未下发选项校验（见决策 12）。
3. **plan 自动执行倒计时下沉到 service**：接受「会话 tab 未打开也会自动执行」的行为变化，并同步测试与用户文档。
   实现见 §5：`AcpPendingPermission.autoResolve` 由 service 持有，状态 observable，PC 卡片只转发
   pause / resume / cancel。
4. **手机新建会话允许自动开窗**：窗口会被带到前台，已接受。**M19 修订**：仅当 PC 已有可见窗口时
   才带到前台；后台模式且无可见窗口时改为隐藏创建，复用已隐藏窗口时只发命令、不 show/focus（见决策 16）。
5. **默认值**：PC 聚焦时不发任何手机通知；远程会话可镜像；手机新建会话与本地一致，可自动打开最近列表里的远程工作区（远程连接异步建立）；详情按需拉取。
6. **协议 v3 的幂等与超时**：会修改状态的命令支持 `idempotencyKey`（结果缓存 5 分钟、并发去重）；
   网关按命令设 5s / 10s / 30s 三档超时，超时回 `internal`，不让一次坏调用挂住连接。
7. **局域网档用自签 HTTPS + 指纹核对**：证书由网关本地签发（`selfsigned` 5.x，基于 WebCrypto），
   有效期 365 天、剩余 30 天或 SAN/IP 变化时轮换，存 `userData/mobile/tls`（`0600`）；
   完整 PWA 安装与推送仍限 Tailscale 档，自签证书下 SW 不可用属预期。
8. **网关配置存机器本地**：六个 `mobileGateway.*` 键迁到 `<userData>/mobile/gateway.json`，
   `settings.json` 旧键不再读取、不迁移、不清理。原因是 configDir 常被重定位到云盘做多机共享，
   机器相关配置会互相覆盖；不一次性迁移，避免把 A 机器的值带到首次运行的 B 机器。文件非法时
   启动用默认值、运行中保留上一次有效配置，并在设置页显示错误。
9. **会话附件走 HTTP、只传 id**：避免 64KB 客户端帧上限与重连重发大帧；附件按设备隔离存
   PC 临时目录，网关启动清空，pending 1 小时 / sent 7 天。图片走 ACP `image`，普通文件走
   `resource_link`（PC 本机 `file:` URI）；远程会话不能发文件。时间线只下发附件元数据，手机按 id
   懒加载。
10. **手机 fork / rewind / 侧边任务的边界**：协议 v6 同时纳入这批能力（旧 PWA 以 4400 断开，
    需刷新页面）；手机 fork 与打开侧边任务一律 `activate:false`，不抢 PC 焦点；rewind 原文只回填
    手机输入框，不写 PC 的 `AcpPromptReplaceInbox`；回退先 dry-run 预览，再给「丢弃 / 保留文件改动」
    两个执行按钮；侧边任务列表包含历史行，删除级联子树。
11. **会话目录覆盖最近工作区（v10，2026-11-10 修订）**：历史服务是 workspace-scoped，但每个
    工作区的历史会独立落盘。网关在读取已打开窗口（renderer 内存镜像）之外，再由 main 只读读取
    最近打开工作区中未被窗口覆盖的前 N 个（`sessionHistoryWorkspaceLimit`，默认 20），按 durable id
    去重且已打开优先。未打开工作区的行带 `folder`；打开时复用 `newSession` 的开窗流程先开窗，等
    新窗口的 workspace 历史桶加载（轮询 `hasSessionHistory`）后再
    `resumeSession(..., { activate:false })`，不抢 PC 会话焦点（开窗本身会带到前台，与决策 4 一致）。
    payload 缺 `folder` 时（深链 / 刷新）按 durable id 在前 N 个关闭工作区的落盘历史中反查。
    远程工作区沿用同一链路，开窗失败回 `workspace_not_open`。落盘有 100ms 防抖，目录可能短暂滞后，
    已打开窗口不受影响。收件箱仍只显示 live 会话。**M19 修订**：后台模式下复用已隐藏窗口不再
    `focusWindow`；未打开工作区在无可见窗口时隐藏创建（见决策 16）。
12. **设备信任在高风险门控上无法形成边界（v23 移除）**：只要工作区在 PC 上可以开 bypass，
    针对某台设备的限制就是徒劳的；设备级 trust 还带来按连接宽化投影、`resync_required` 与
    双重策略校验的复杂度。v23 删除 `trusted`、`device_trust_changed`、`allowedOnMobile` 与
    PC 设置页开关，手机与 PC 审批权限完全一致。手机丢失的缓解改为吊销设备（立即断开）与
    设备锁屏；`devices.json` 不 bump `FILE_VERSION`，旧文件里的 `trusted` 字段被忽略。
13. **交付只在手机手动确认，main 直到推送前不动**：preview → start 先把提交 cherry-pick 到临时
    detached worktree，冲突由 internal agent 解决（最多 1 次）；只有用户点「确认推送」才
    `reset --hard` main 并 push。提交信息由基于原会话的只读 side task 生成，失败即终止（不落
    固定文案）；绝不 force push / stash / reset 有独立提交的 worktree。跨窗口用 renderer 记录 +
    hub 探测 + git 目录锁三层互斥；交付期间拒绝同 worktree 的新 prompt / newSession。
14. **`#` 两步选择复用现有选择器**：commit 由手机拉取最近 50 条（上限 200，无分页）并在手机
    列表选；扩展 chatContext 不新增候选 API，而是让扩展在 PC 弹自己的选择器，手机发第二次 RPC
    等结果。`resolvePromptRef` 语义只读但会打开 PC UI，故按可修改命令带幂等键，防止重连 resend
    重复弹窗；超时 commit 20s / chatContext 120s（等用户操作），手机端 125s + 5s 宽限。PC 取消
    或扩展报错时手机保留原 token，前者回到一级列表，后者显示失败可重试。多仓库沿用桌面当前
    选中的 git 仓库；P4-only 工作区不显示 commit 入口。
15. **子模型与会话级 MCP 只做「会话内」**：不新增新建会话预设，不做 MCP 定义编辑；手机上只暴露
    `~/.claude/settings.json` 的两个 subagent env 键（成对写 / 清）与会话白名单。子模型是进程
    启动 env，保存后不假装热生效，而是提示下次会话并给显式重启（运行中先确认）。MCP 运行中切换
    不立即重启，等既有 drift 机制在 idle 后 `session/load` 收敛，避免打断当前任务。查询用按需
    命令而非快照流：数据来自异步文件 / 远端 IPC，纳入快照会新增 delta 与 resync 面。
16. **后台模式的定义与边界**：后台模式 = 网关启用（`enabled` 或 `UNIVERSE_MOBILE_GATEWAY=1`）且
    `keepRunningInBackground` 为真，并且托盘创建成功；E2E 下以主进程探针放行。它只把「关窗」改成
    「隐藏」，进程、会话与网关都继续运行，不新增 daemon、不改手机协议。手机开窗在无可见窗口时
    隐藏创建（避免用户在工位外被意外弹窗），有可见窗口时保持原有「带到前台」。
17. **后台模式下点 X 一律隐藏，不跑 renderer veto**：关窗拦截顺序固定为
    `_allowClose` → `_quitConfirmation` → `!_quitting && shouldHideOnClose()` → 原 renderer veto。
    隐藏不销毁窗口，会话不中断；托盘创建失败时 `shouldHideOnClose` 为假，回退正常关闭，绝不把
    所有窗口藏进一个没有托盘入口的隐形进程。
18. **退出确认前临时显示隐藏窗口**：确认 quit / `quitAndInstall` 前，把 requester 以及有运行中会话
    （或即将成为 requester）的隐藏窗口 `reveal()`，让原生确认框有可见的父窗口；这些窗口**不**移出
    `_hiddenSeq`，veto 后重新 hide，持久化仍按隐藏处理，避免下次把所有「用户已关」的窗口都恢复。
19. **隐藏窗口空闲回收条件固定**：只有同时满足 hidden、`running === 0`、`ask === 0`、无手机会话
    订阅时才计时；任一条件被打破即重置计时。持续 10 分钟才真正关闭，扫描间隔固定 30 秒，不做
    配置项（构造器留测试 seam）。系统 resume 清空计时，避免睡眠时长被算作空闲。
20. **多窗口会话的持久化规则**：有可见窗口时只持久化可见窗口；全部隐藏时只保留最近隐藏的一个
    （`hiddenSeq` 最大），与「关最后一个窗口保留恢复」一致，不会在下次启动时恢复一串用户主动
    关掉的窗口。
21. **托盘图标必须在 asar 外**：与窗口图标同理，asar 内路径会得到一个加载失败的空图标。
    `runtime-resources` stage `public/icon.ico → resources/tray/icon.ico`，开发态读
    `apps/editor/public/icon.ico`；图标 `isEmpty()` 或 Tray 构造抛错都视为托盘失败（回到决策 17
    的回退）。登录项的平台限制与固定阈值同属本决策：仅安装版 Win/mac、三开关齐备才注册。
22. **后台模式下的 `window-all-closed` 不退出**：空闲回收真正关闭最后一个隐藏窗口时，进程必须
    继续存活（托盘与网关就是 UI），直到用户从托盘「退出」或显式确认 quit；确认过的 quit 仍正常
    退出。登录自启：Windows 传 `--background` 参数，macOS 用 `wasOpenedAtLogin` 判定。
23. **托盘提示与「重启以安装更新」**：更新进入 `downloaded` 且当前无可见窗口时，每个版本只提示
    一次（内存记录），托盘菜单出现「重启以安装更新」并复用 `quitAndInstall` 的退出确认链路；用户
    首次点 X 隐藏时按全局存储 `backgroundMode.hiddenNoticeShown` 只说明一次。Windows 优先
    `Tray.displayBalloon`，其他平台或不可用时回退 `Notification.isSupported()`；E2E 跳过弹窗但仍
    写入首次提示标记。

形态层决策：采用 PWA；传输先做局域网 + Tailscale；镜像已打开编辑器窗口中的会话（编辑器需开着）；
第一期范围即 §1。

## 14. 风险

| 风险                                      | 影响                           | 缓解                                                                                                             |
| ----------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| 协议与 view-model 漂移                    | 字段静默错位                   | DTO 单一来源 + 映射函数 + 编译期检查；详情按需接口收窄面                                                         |
| 协议 v7–v10 硬切换                        | 未更新的 PWA 连不上（4400）    | 客户端显示「版本不一致，请刷新页面」；文档提示刷新或重新打开已安装 PWA                                           |
| renderer 重载与会话 rekey                 | 连接指向旧会话/旧 epoch        | 网关按 windowId + renderer epoch 失效桥；客户端靠快照恢复                                                        |
| IPC 帧成本                                | 大内容卡顿/超限                | 50ms 合帧、<1MB 单帧、队列超限 `resync_required`                                                                 |
| 无手机订阅时空转                          | 常驻开销                       | 按订阅启停，无订阅不序列化                                                                                       |
| 权限 Promise 生命周期                     | 审批悬挂或重复结算             | settled 守卫 + `requestId` + 广播 `cleared`                                                                      |
| Tailscale Serve 的 WS 稳定性              | 断连、丢消息                   | 心跳、首帧 token、自动重连、先快照后增量；备选自管 HTTPS                                                         |
| 自签证书在 iOS 上的限制                   | 无法安装 PWA / 推送            | 局域网档明确只保证遥控；主推 Tailscale                                                                           |
| `selfsigned` / `@peculiar/x509` 供应链    | 本地签发失败导致局域网档不可用 | 仅 main 运行时使用；固定 catalog 版本；失败回 `gateway_error` 并在 UI 显示原因；单测覆盖生成与续签               |
| 安全：DNS rebinding、token 泄漏、审计 PII | 未授权访问/隐私外泄            | Host+Origin 校验、token 只存哈希、审计脱敏、默认关闭                                                             |
| 手机权限等同 PC                        | 手机丢失或误操作等于任意命令执行 | 网关默认关闭、配对需 PC 扫码、吊销设备立即断开；只在自己的设备上配对并设置锁屏             |
| `web-push` 新依赖                         | 供应链与升级成本               | 仅网关侧使用，锁定版本，推送失败可降级为前台 WS 通知                                                             |
| `userData` 被外部工具整体同步             | 机器相关配置再次跨机共享       | `gateway.json` 固定在 `<userData>/mobile`、不随 configDir 迁移；文档注明该边界，需要跨机共享的设置只放 configDir |
