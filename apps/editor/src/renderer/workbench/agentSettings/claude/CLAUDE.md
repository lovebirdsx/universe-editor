# apps/editor/src/renderer/workbench/agentSettings/claude/CLAUDE.md

> Claude agent 设置面板内容本体（`services/acp/CLAUDE.md` 的子域）。协议层全景见 [`../../../services/acp/CLAUDE.md`](../../../services/acp/CLAUDE.md)；Codex 同类见 [`../codex/CLAUDE.md`](../codex/CLAUDE.md)。

## Agent 设置：Claude

> 代码不在 `services/acp/`：UI 在 `agentSettings/claude/`，main 在 `main/services/claudeConfig/`，契约在 `shared/ipc/claudeConfigService.ts`。

Agent 设置是多 agent 可扩展子系统：每个 agent 经**模块级贡献注册表**挂设置组件。

### 文件 → 职责

Renderer — 贡献注册：
- `agentSettings/agentSettingsRegistry.ts` — `registerAgentSettings(agentId, component)` / `getAgentSettingsComponent(agentId)`。
- `agentSettings/builtinAgentSettings.ts` — 副作用 hub：`import './claude/ClaudeAgentSettings.js'`。**新增 agent 设置在这里加一行 import**。
- `agentSettings/AgentSettingsEditor.module.css` — Claude/Codex 共用样式（`--ue-*` token；壳样式用 `--color-*`，两套并存）。

Renderer — Claude 专属（agentSettings/claude/）：
- `claude/ClaudeAgentSettings.tsx` — 根组件：`useClaudeConfig()` + 五分类（`CATEGORIES[].scoped` 决定是否传 scope，非 scoped 强制 user）+ `useAgentConfigScope`；状态持久化（`agent.settings.claude.activeCategory` / `.scroll.<id>`；`agent.settings.scope.layer` / `.target`）。**末行 `registerAgentSettings('claude-code', ClaudeAgentSettings)`**。
- `claude/AuthenticationPanel.tsx` — 认证页（带作用域栏）：`AuthenticationSection`（provider 或 `@subscription`；project 只读，local 写本机三凭据 env；Model / Sub Agent Model 各行写所选层原始值+hint，带 `1m` 勾选）+ `LoginForm`（用户级 OAuth，project 隐藏 Use this login）。值：user 用 `activeAuth`，project/local 由 `resolveClaudeActiveAuth(effectiveSettings,…)`（local 自有 auth env 全空视为 subscription）；`GatewayProviderPicker` 支持 `disabled`。
- `claude/PlanPermissionPanel.tsx` — 计划权限三档（`agentSettings.claude.planPermissionPolicy`：skip/auto/manual，**只认个人层**、握手时快照）。
- `claude/ModelThinkingPanel.tsx` — 模型 / 语言 / 思考开关 / effort / availableModels；带作用域栏，绑定所选层 settings 文件 + 继承/生效提示。
- `claude/AdvancedEnvPanel.tsx` — env 开关 + 自定义 env 编辑器；带作用域栏，绑定所选层。隐藏认证类 env（`ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_BASE_URL`）与 `CLAUDE_CODE_SUBAGENT_MODEL`/`_FORCE`（owner 是认证页），添加认证键报错；`ANTHROPIC_SMALL_FAST_MODEL` 不隐藏。
- `claude/useClaudeConfig.ts` — 配置 hook：读三层、写所选层（仅 project 经 `stripCredentialEnv`），暴露 raw/`effectiveSettings`/`inheritedSettings`/`*SourceOf`；订阅 `onDidChangeConfig` 刷三层 + authStatus/`activeAuth`（host user 级）。`applyAuthentication`：user 写用户层互斥 env 后重读 `activeAuth`；**local 写三 env（选中值+其余空串）覆盖用户凭据**；**project 只警告**；不存声明值。`setModel`/`setSubagentModel` 走 `applyModelPick`：只 patch 自己键；写队列内重读盘上值再复合，**绝不读 React state**。暴露 `subagentModelEnv`。
- `claude/claudeLogin.ts` — `runClaudeLogin()` 开终端跑 `claude auth login --claudeai|--console`。

跨进程三层：
- `shared/ipc/claudeConfigService.ts` — **wire 契约**：`IClaudeConfigService` + `ClaudeSettings`/`Patch`/`AuthStatus`、`AgentActiveAuth`（来自 `shared/ai/agentActiveAuth.ts`）。`AGENT_SUBSCRIPTION_AUTH='@subscription'` 只是下拉哨兵、不持久化。方法：`read`/`patch`/`configPath`/`readAuthStatus`/`resolveActiveAuth(authority?)`/`checkGatewayConnectivity` + 分层 `readLayer`/`patchLayer`/`configPathLayer` + 事件 `onDidChangeConfig`。
- `main/services/claudeConfig/claudeConfigMainService.ts` — 原子写 + 读容错；user 走既有 store，project/local 经 `requireLayerTarget` + `scopedConfigStore` + `ScopedAgentConfigWatcher`（远端经 `RemoteChannels.AgentConfig`）；`resolveActiveAuth` 并行读用户层/`readAuthStatus`/providers 后交纯函数 `resolveClaudeActiveAuth`；`onDidChangeConfig` 本地直连 store，远端懒挂 watch。
- `__tests__/claudeConfigMainService.test.ts` — readAuthStatus（token 不泄漏断言）+ `resolveActiveAuth`（不 fall through、外部凭据不归属）+ 事件转发。

### claudeConfig 服务接线（5 处，加方法时无需动）

- main：`main-services.ts` → `scopedServicesFactory.ts` → `registerMainServices.ts`（fromService）；通道+renderer：`channelNames.ts`（`ClaudeConfig`）→ `renderer/main.tsx`（toService）。

### 配置文件与工作目录分层（关键）

| 文件 | 层 / 谁写 | 内容 |
|---|---|---|
| `~/.claude/settings.json` | 用户层（编辑器 + CLI 共享） | model、env（含激活凭据）、思考开关等 |
| `<cwd>/.claude/settings.json` | 项目层（可提交） | 同子集；**禁止凭据**：写入自动 `stripCredentialEnv` |
| `<cwd>/.claude/settings.local.json` | 本机层（仅本机，编辑器写） | 同子集；**允许凭据 env**（认证页写三键覆盖用户凭据） |
| `~/.claude/.credentials.json` | OAuth（`claude auth login`） | `claudeAiOauth`：accessToken/refreshToken/expiresAt/scopes/subscriptionType/rateLimitTier |

- **三层合并**：`agentConfigLayers.ts` 的 `mergeClaudeLayers`——普通键 local > project > user；`env` 按 key 逐层合并；`availableModels` 三层并集去重；`sourceOf` 供 UI 显示来源，`claudeLayersBelow` 算继承值。
- **作用域范围**：「模型与思考」「高级（env）」「认证」带 `AgentConfigScopeBar`（目标目录取 `ISubProjectService.getScopes()`，默认工作区根，无工作区仅 user）；计划权限/二进制固定 user（`ClaudeAgentSettings` 强制 scope=user；登录态仍走 `windowAuthority`）。
- **清除覆盖**：文本框清空 / 下拉回默认 / 部分开关写 `null` 即删该层键（`mergeClaudePatch`），无清除入口的开关直接改层文件。
- **分层 I/O**：契约 `AgentConfigScope`/`AgentConfigLayerTarget`；main 走 `scopedConfigStore` + `ScopedAgentConfigWatcher`（`requireLayerTarget` 验绝对 cwd），远端经 `RemoteChannels.AgentConfig`（协议 v17）。
- **🔴 agent 配置文件是唯一真相**：编辑器**不存声明值**；「当前凭据」一律**反查**——user 用 `resolveActiveAuth(authority)`，project/local 由面板用 `effectiveSettings` 喂 `resolveClaudeActiveAuth`。外部登录/手改/同步自动跟上（`onDidChangeConfig` 去抖 150ms）。
- **🔴 模型选择只有一处真相：所选层 settings 文件**（`model` 与 `env.CLAUDE_CODE_SUBAGENT_MODEL`）：UI 显示有效 id，`1m` 由 id 后缀派生；新增模型类选择项一律直写 settings 文件（勿另存镜像，整块替换会盖掉陈旧快照）。子 agent 组带 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`（缺它会被内置定义压过）。
- 登录(OAuth) 不是一个 provider 条目，走 `.credentials.json`，是反查最后一档。
- 切换 Provider 写所选层三个凭据 env（local 用空串覆盖未选键；project 拒绝）、**不连带清空 model**（独立于认证）；下拉 `pinCurrent` 置顶「当前值不在新候选」的项更关键。

### 认证优先级（agent/SDK 解析顺序 = 反查顺序）

`ANTHROPIC_AUTH_TOKEN`(+`ANTHROPIC_BASE_URL`) > `ANTHROPIC_API_KEY` > OAuth 登录(`.credentials.json`)。

`resolveClaudeActiveAuth`（`shared/ai/agentActiveAuth.ts`）严格按此顺序，**绝不 fall through**：

| 盘上状态 | 反查结果 |
|---|---|
| `AUTH_TOKEN` + `BASE_URL` 都非空，且命中某条目的 `deriveClaudeAuth` | `{kind:'provider', providerId}` |
| 同上但没命中任何条目 | `{kind:'provider'}` —— 外部/手写网关，**刻意不归属**。**不能掉到 API_KEY 分支**：SDK 此时根本不看 `API_KEY` |
| 无 token，`API_KEY` 非空 | 命中 → 带 providerId；否则不带 |
| 三个 env 都空（孤立 `BASE_URL` 忽略） | `loggedIn && !expired` ? `{kind:'subscription'}` : `{kind:'none'}` |

baseUrl **逐字比对不做 URL 归一化**（写盘值与反查同源，归一化只会制造假不匹配）；两条目同 baseUrl+key 时按文件序**确定性 first-match**（盘上只有 key 区分不了哪条，答案必须稳定）。

`applyAuthentication` 是反查逆向，按同优先级**互斥注入**：官方端点 provider → `{API_KEY, 其余 null}`；网关 provider → `{AUTH_TOKEN, BASE_URL, API_KEY:null}`（值经 `deriveClaudeAuth`，官方判定在 `shared/ai/officialEndpoints.ts`）；`@subscription` → 清三 env 走 OAuth。user 层写入后重读 `activeAuth` 须等于所选 id（`agentActiveAuth.test.ts` 钉住）；local 写全三键（选中值+其余空串，含 subscription 三空串）shadow 用户层。

### Remote 工作区路由（2026-08）

远端工作区下面板写**远端主机**的 `~/.claude` 与工作目录：契约尾部可选 `authority`（分层再加 target），main 按 authority 经 `RemoteChannels.AgentConfig` 转发（协议在 `node-services/src/agentConfig/agentConfigService.ts`，改协议须 bump `REMOTE_PROTOCOL_VERSION`）。要点：

- **authority 必须来自 `useRemoteAuthority()`**（`workbench/useRemoteAuthority.ts`，订阅 `onDidChangeWorkspace`）——workspace hydration 是异步的，用 `useMemo` 读 `workspace.current` 会把 authority 冻结成 undefined（启动恢复的 tab 永远读写本地，真实踩坑）。
- **凭据归属天然按主机分区**：`resolveActiveAuth(authority)` 读那台主机的文件；消费方（`AcpSessionProviderContext` / `AccountUsageService` / `SubscriptionUsageService`）缓存键都是 `agentId + authority`。**归属看会话所在主机，不是窗口 authority**（只读预览、fork 混合 authority），故 `IAcpSession.authority` 一路贯通。
- **`onDidChangeConfig` 也跨主机**：远端 watch 事件经 `IRemoteAgentConfigService.onDidChangeClaudeConfig` 转发；**一律经 `IRemoteConnectionService.getServiceProxy` 取 channel，勿自缓存代理**（stop/reconnect 后死代理）。
- `ConfigFileLink` 传 `authority` 用 `remoteFsPathToUri` 开远端文件；`runClaudeLogin` remote 分支在远端终端跑 `claude auth login`。
- **BinaryPanel 远程语义**：版本/强制下载经 `IClaudeBinaryService` 尾部 `authority` 走 `RemoteChannels.AgentBinary`；远端隐藏「Binary source」区；`prefetch`/`cleanupStaleVersions` 同带 authority，门控在「已连接」。
- **BinaryPanel 本地语义**：下载进度是 **store 状态**（常驻订阅 `onDidChangeDownload`；下载中的版本不渲染按钮），保留集与 store 语义见 `packages/node-services/src/agentBinary/CLAUDE.md`。

### 🔒 安全约束（刻意决策，勿擅改）

1. **凭据明文落盘是用户明确选择**：provider 条目 key 明文进 `aiSettings.json` `providers[]`（套路 I）；选中时把派生 env 写进所选层（用户层 `settings.json` 或本机层 `settings.local.json`，项目层禁止）。**刻意**不用加密 SecretStorage。
2. **`readAuthStatus()` 绝不回传 OAuth token**：只回 `{loggedIn, expired, subscriptionType?, expiresAt?}`，有测试断言 token 不泄漏。`resolveActiveAuth` 同理只回 `{kind, providerId?}`——**远端的 token/key 绝不回传**（比对在读文件的那一侧做完）。

### 常见任务 → 改哪里

- **给 Claude 加新设置项**：契约 `ClaudeSettings`/`Patch` → main 读写 → 面板（model→ModelThinkingPanel、env→AdvancedEnvPanel、认证→AuthenticationPanel + `AUTH_ENV_KEYS`）加 UI，经 `useClaudeConfig().patch` 落盘。
- **加模型类选择项**：`useClaudeConfig` 加走 `applyModelPick` 的 setter（只 patch 关联键），面板加 `ModelPickRow`；env key 记得在 `AdvancedEnvPanel` 隐藏；**不要另存镜像**。
- **给 claudeConfig 加跨进程方法**：只改契约 + main 实现两个文件（5 处接线不动）。
- **再加一个 acp agent 的设置页（如 codex）**：新建 `agentSettings/codex/CodexAgentSettings.tsx`，末行 `registerAgentSettings('codex', ...)`；`builtinAgentSettings.ts` 加一行 import。**壳零改动**。Codex 已存在，凭据模型与 Claude 不同，见 [`../codex/CLAUDE.md`](../codex/CLAUDE.md)。
- **加一种认证来源**：改**反查纯函数** `resolveClaudeActiveAuth` + 逆向 `applyAuthentication` 互斥注入 + `AuthenticationSection`/`GatewayProviderPicker`。**两侧必须同时改**并在 `agentActiveAuth.test.ts` 补往返用例——只改一侧就「写进去反查不回来」。
- **接入第三方模型**：无需新代码——AI 设置建 `anthropic-messages` provider，认证选它；可设 `model` / `env.CLAUDE_CODE_SUBAGENT_MODEL`（后者防子 agent 被 CLI 改写）。Claude Code 仅 Anthropic 协议：Kimi 直连，GPT 需 LiteLLM/claude-code-router 代理。用户文档 `docs/user/zh-CN/ai-agent/models-and-cost.md`。

### 易踩坑速记

- `useObservable` / `useService` 来自 `renderer/workbench/useService.ts`（面板里的 `../../useService.js`），**不是** `@universe-editor/workbench-ui`。
- workbench-ui 的 `IconButton` 是 `label` 属性 + `children` 放图标，无 `icon`/`ariaLabel` props。
- ESM 相对导入带 `.js` 后缀；`claude/` 比外壳深一层，import 路径多一级 `../`。
- 状态持久化套路：`IStorageService` 存 key + `restoredRef` 守卫防覆盖 + `requestAnimationFrame` 恢复滚动。
- NLS：文案默认值英文，中文进 zh-CN 表（详见 `shared/i18n/CLAUDE.md`）。
- 新增 FakeSession 测试桩别忘 `onDidRequireAuth: Event.None`（认证流相关）。

### 验证

- `pnpm check`（lint+typecheck+test，只截错误）；改交互逻辑跑 `pnpm e2e`。已知 flaky：simpleFileDialog / multiFileDragEditor / explorerExternalWatcher / markdown* @p1。

### 入口（打开到 Agents 区）

- 主入口：`ai.manageModels` 打开统一 Settings editor。
- agent 专用入口：`workbench.action.agent.openSettings`（`actions/agentActions.ts` `OpenAgentSettingsAction`）——先设 `settings.activeItem='agent:<defaultAgentId>'` 再开 `AiSettingsEditorInput`。**ID 被 AcpSessionEditor 齿轮与 `acpSessionService` 引用，勿改。**

### 关键参考路径

- 承载壳：`renderer/workbench/ai/AiSettingsEditor.tsx`；贡献注册：`workbench/agentSettings/{agentSettingsRegistry,builtinAgentSettings}.ts`
- Claude 内容：`workbench/agentSettings/claude/*` + `AgentSettingsEditor.module.css`；服务：`shared/ipc/claudeConfigService.ts`、`main/services/claudeConfig/claudeConfigMainService.ts`
- 其余：`services/editor/AiSettingsEditorInput.ts`（`AgentSettingsEditorInput` 已删）、`actions/{agentActions,aiActions}.ts`、`services/acp/acpAgentRegistry.ts`
