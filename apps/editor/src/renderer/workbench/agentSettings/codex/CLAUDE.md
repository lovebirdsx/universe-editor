# apps/editor/src/renderer/workbench/agentSettings/codex/CLAUDE.md

> Codex 设置面板（`services/acp/CLAUDE.md` 子域）。ACP 见 [`../../../services/acp/CLAUDE.md`](../../../services/acp/CLAUDE.md)；Claude 同类见 [`../claude/CLAUDE.md`](../claude/CLAUDE.md)。共用外壳，**凭据模型不同**。

## Agent 设置：Codex

> 代码不在 `services/acp/`：UI 在 `agentSettings/codex/`，main 在 `main/services/codexConfig/`，契约在 `shared/ipc/codexConfigService.ts`；承载壳见 [`../ai/CLAUDE.md`](../ai/CLAUDE.md)。

Codex 状态在 `config.toml` + `auth.json`：auth.json 同时容纳 OAuth token 与 `OPENAI_API_KEY`，按 `auth_mode` 选择。详见 [cases-credential-model.md](cases-credential-model.md)。

### 文件 → 职责

Renderer — 贡献注册共用（见 [`../claude/CLAUDE.md`](../claude/CLAUDE.md)）。

Renderer — Codex 专属（agentSettings/codex/）：
- `codex/CodexAgentSettings.tsx` — 根组件：`useCodexConfig()` + 五分类（`CATEGORIES[].scoped` 决定传 scope，非 scoped 强制 user）+ `useAgentConfigScope`；状态持久化（`agent.settings.codex.activeCategory`/`.scroll.<id>`；`agent.settings.scope.layer` / `.target`）。末行 `registerAgentSettings('codex', CodexAgentSettings)`；`config.loaded` 后才渲染。
- `codex/CodexAuthenticationPanel.tsx` — 认证页（带作用域栏）：`AuthenticationSection`（provider 或 `@subscription`；project 只读，local 写 `config.local.toml`）+ `LoginForm`（用户级 ChatGPT，project 隐藏 Use this login）；`GatewayProviderPicker`（`openai-responses`）支持 `disabled`；user 用 `activeAuth`，project/local 用 `resolveCodexActiveAuth(effectiveSettings,…)`（local `model_provider='openai'` 视为 subscription）；Model 写所选层原值+hint。
- `codex/CodexModelPanel.tsx` / `CodexSafetyPanel.tsx` / `CodexAdvancedPanel.tsx` — 均带作用域栏 + 继承/生效提示，绑定所选层 config：model/model_provider/model_reasoning_effort；approval_policy/sandbox_mode；cli_auth_credentials_store/hide_agent_reasoning + 自由标量键（嵌套表留给原始文件）；仅 project 禁新增凭据键、已有凭据值锁定可删（local/user 允许）。
- `codex/useCodexConfig.ts` — 读三层，写所选层（仅 project 经 `sanitizeCodexLayerPatch` 剥凭据键并 Warning）；patch 队列串行；暴露 raw/effective/inherited + sourceOf。`applyAuthentication`：user 走 `applyCredential(intent)`；**local 写/删 `[model_providers.codex-gateway]`+`model_provider`（订阅写 `'openai'`）**；**project 警告拒绝**；`setModel` 只 patch 所选层 `{model}`；订阅 `onDidChangeAuth` 全量重读。
- `codex/codexLogin.ts` — `runCodexLogin()` 跑系统 PATH 的 **`codex login`**（官方 CLI；**不是 codex-acp**——它没有 `login` 子命令）。

跨进程三层：
- `shared/ipc/codexConfigService.ts` — **wire 契约**：`ICodexConfigService` + `CodexSettings`/`Patch`/`AuthStatus`/`CodexCredentialIntent`/枚举；方法 `read`/`patch`/`configPath`/`readAuthStatus`/`applyCredential`/`resolveActiveAuth`/`checkGatewayConnectivity` + 分层 `readLayer`/`patchLayer`/`configPathLayer` + `onDidChangeAuth`。
- `main/services/codexConfig/codexConfigMainService.ts` — 按 authority：user→`CodexConfigStore`，project/local→`requireLayerTarget`+`scopedConfigStore`+`ScopedAgentConfigWatcher`，远端→`RemoteChannels.AgentConfig`；`resolveActiveAuth` 交 `resolveCodexActiveAuth`；providers 走 `aiSettingsProviders.ts`。
- `packages/node-services/src/agentConfig/{codexConfigStore.ts,scopedConfigStore.ts}` — 共享存储层：`applyCredential` + `reconcileGatewayProvider` + `_startAuthWatch()`；project/local 无状态读写。
- `__tests__/codexConfigMainService.test.ts` — authStatus（不泄漏）+ applyCredential + onDidChangeAuth + remote resolveActiveAuth。

### codexConfig 服务接线（6 处）

只改契约 + main 实现（`onDidChange*` 经 ProxyChannel 自动透传）：
- main：`main-services.ts`（`[undefined]`=configPath 默认）→ `scopedServicesFactory.ts` → `registerMainServices.ts`（fromService）
- 通道+renderer：`channelNames.ts`（`CodexConfig`）→ `renderer/ipc/registerProxyServices.ts`（**不在 main.tsx——与 Claude 不同**）

### 配置文件 + 工作目录分层（关键）

$CODEX_HOME（默认 `~/.codex`）用户层 + 工作目录项目/本机层：

| 文件 | 层 / 谁写 | 内容 |
|---|---|---|
| `~/.codex/config.toml` | 用户层（编辑器+CLI 共享） | model/reasoning/approval/sandbox/顶层 `model_provider`/`[model_providers.*]`；smol-toml **就地编辑保留未管理键** |
| `~/.codex/auth.json` | `codex login`（ChatGPT）/ 编辑器（API key） | 可**同时**含 `OPENAI_API_KEY` + `tokens` + `auth_mode` |
| `<cwd>/.codex/config.toml` | 项目层（共享可提交） | 同子集；与原生 Codex 项目配置同路径 |
| `<cwd>/.codex/config.local.toml` | 本机层（仅本机，编辑器写） | 带双语 `CODEX_LOCAL_CONFIG_HEADER`；**原生 Codex CLI 不读**，仅编辑器会话注入；可含本机凭据 |

- **三层合并**：`agentConfigLayers.ts` 的 `mergeCodexLayers` local > project > user（浅合并）；`codexLayersBelow` 算继承；`sourceOf` 显示来源。
- **作用域范围**：model/safety/advanced/auth 有 `AgentConfigScopeBar`（目标目录取 `ISubProjectService.getScopes()`，默认工作区根，无工作区仅 user）；binary 固定 user（登录态仍走 `windowAuthority`）。
- **清除覆盖**：文本清空 / 下拉回默认写 `null` 删该层键（`mergeCodexPatch`）；无清除入口的开关直接改层文件。
- **本机层会话注入**：仅 `isWorkspaceTrusted()` 时，编辑器 `_codexLocalConfigMeta(agentId,cwd,authority)` 读 local 层，经 `_meta.codex.localConfig` 在 new/load/resume/fork 传入；codex-acp `LocalConfig.ts` 校验（256KB/深度 16/去原型污染键）后在 host config 后、gateway/forced 前 `mergeCodexLocalConfig`（嵌套表递归）。剥离 `PROTECTED_LOCAL_CONFIG_KEYS`（`model_context_window`/`projects`/`sandbox_workspace_write`）；local `model_provider`/`model_providers` 会注入（local gateway 免 ChatGPT 登录；ACP gateway 优先），`mcp_servers` 名计入冲突集；已连接不热更新，新建/恢复/分叉生效；测试 `local-config.test.ts`。
- **文件 helper**：`scopedConfigStore`（无状态、原子写、仅 local 写 header；损坏/非 ENOENT 读错误拒覆盖）；`ScopedAgentConfigWatcher`（监听祖先等目录出现、error 重挂、路径归一化）；远端按 authority+target 经 `RemoteChannels.AgentConfig`。
- **认证选择语义**：user gateway 自包含写 `[model_providers.codex-gateway]` + 顶层 `model_provider`，**不碰 ChatGPT token 块**（只删 `OPENAI_API_KEY` 并调 `auth_mode`）；ChatGPT/官方 API key 走 auth.json + `model_provider` 留空；local 只写 `config.local.toml`。
- ChatGPT 登录不是 provider 条目（`codex login` 单一共享登录）。
- `patch` 里某键设 `null` = 删除该键（清残留 `openai_base_url` 的唯一办法）。
- **编辑器只靠改这两个文件控制 codex**：绝不调 ACP `authenticate`、绝不注入 `MODEL_PROVIDER`/`CODEX_CONFIG`（仅 codex-acp `index.ts` 读）。

### 三种登录方案

| 方案 | 凭据存哪 | 用哪个 provider |
|---|---|---|
| ChatGPT 登录(Plus/Pro) | auth.json `tokens` 块 + `auth_mode:"chatgpt"` | 内置 `openai` |
| 官方 OpenAI API Key | auth.json `OPENAI_API_KEY` + `auth_mode:"apikey"` | 内置 `openai` |
| 自定义 gateway | provider 自己的 `experimental_bearer_token` | 独立命名 provider |

- 契约三 kind；面板只提供 gateway 与 ChatGPT，**无官方 API Key 输入**（`{kind:'apiKey'}` 保留，renderer 不发）。
- **解析规则**：ChatGPT/API Key 都走内置 `openai`，只有顶层 `model_provider` 为空/未设时才生效；指向自定义 provider 会绕过 auth.json 登录（"误显 In Use" 根因）。
- **gateway 必须自包含**（镜像手写 `[model_providers.acme]`）：`experimental_bearer_token`=key、`supports_websockets=false`、顶层 `model_provider` 指向它。

### 统一入口 applyCredential(intent)

user 层三种凭据切换走 main 的 `applyCredential(intent)`，**一次原子写齐 auth.json + config.toml**，返回 `CodexAuthStatus`：chatgpt **保留 token**、gateway 只删 key 不动 token、**保留手写 provider**、**ChatGPT+API key 可共存**；三意图见 [cases-credential-model.md](cases-credential-model.md)。

### resolved_mode（auth.json 内部：ChatGPT vs API key）

`_resolveAuthMode()` **镜像 codex-rs `resolved_mode()`**：显式 `auth_mode` > `OPENAI_API_KEY` > `tokens.access_token` > none；只决定 auth.json 内部选谁，**与顶层 `model_provider` 无关**。

### 「真正 In Use」：main 的 resolveActiveAuth（renderer 不要自己推）

`CodexAuthStatus` 是**两个独立维度**，只反映 auth.json：`{active, chatgpt?, hasApiKey}`（token 块与 key 可共存，单一 method 曾误显成「登出」，历史见 cases）。改 `readAuthStatus` 务必保住两维度语义。

但 authStatus 看不到顶层 `model_provider` 覆盖 → 判定收口纯函数 `resolveCodexActiveAuth`（`shared/ai/agentActiveAuth.ts`）：user 读 main `resolveActiveAuth(authority?)`，project/local 面板用 `effectiveSettings`；只回 `{kind, providerId?}`，**无 drift 字段**（`agentSettings.codex` 已废弃）。

判定顺序：
1. 顶层 `model_provider` 指向**任何非空且非 `openai`** 的名字 → `kind:'provider'`（读 `[model_providers.<name>]`，`deriveCodexGateway` 派生比对，`base_url`+`experimental_bearer_token` 全等回 `providerId`；早先只认硬编码名有盲区）。
2. 手写/外部 gateway 匹配不上 → `kind:'provider'` 但 providerId 缺席，**刻意不归属**（「外部凭据」，开销「—」，账号用量 hidden；硬猜把钱记到别人账上）。
3. 否则（`model_provider` 空/未设或显式 `='openai'`）→ `authStatus.active==='chatgpt'` ? `kind:'subscription'` : `'none'`。

baseUrl **逐字比对不做归一化**；同 baseUrl+key 按文件序**确定性 first-match**。远端同理：**秘密绝不回传**。

### auth.json 实时刷新

`_startAuthWatch()` 用 `fs.watch` 监听 **`~/.codex` 目录**（temp+rename 原子写，文件级会丢事件）；过滤 `{auth.json, config.toml}`（不可去掉——sessions/rollouts 高频写入）；150ms 去抖 fire `onDidChangeAuth`；远端经 `onDidChangeCodexAuth` 转发。

### Remote 工作区路由

与 Claude 同构：契约尾部 `authority` 经 `RemoteChannels.AgentConfig`（协议见 claude 文档，改须 bump 版本）；`authority` 来自 `useRemoteAuthority()`；归属看会话所在主机；`getServiceProxy` 取 channel 勿自缓存。共享要点见 [`../claude/CLAUDE.md`](../claude/CLAUDE.md) §Remote。Codex 特有：
- `resolveActiveAuth(authority)` 比对**生效端**凭据：main 读远端 config.toml / auth.json 与本地派生的 baseUrl/key 比对，只回 `{kind, providerId?}`——**远端 auth.json 秘密绝不回传**。
- `ConfigFileLink` 传 `authority` 开远端文件；`runCodexLogin` 本就开远端终端跑 `codex login`。
- **CodexBinaryPanel 远程**：版本/强制下载/预取/清理带 `authority` 走 `RemoteChannels.AgentBinary`；远端隐藏「Binary source」；本地下载/保留集语义同 Claude。

### 🔒 安全约束（刻意决策，勿擅改）

1. **凭据明文落盘是用户明确选择**：provider key 明文进 `aiSettings.json`；认证应用时把派生 baseUrl + `experimental_bearer_token` 写所选层 `config.toml`（user 或 local，project 禁止），官方 API key 走 `auth.json`。**刻意**不用 SecretStorage。
2. **`readAuthStatus()` 绝不回传 token / API key 值**：只回 `{active, chatgpt?:{expired,planType?,expiresAt?}, hasApiKey}`。有测试（"never returns the credentials themselves"）断言不泄漏，改动务必保住。

### 常见任务 → 改哪里

- **给 Codex 加 config.toml 设置项**：契约 `CodexSettings` 加字段 → 面板（model→CodexModelPanel、审批/沙箱→CodexSafetyPanel、标量→CodexAdvancedPanel）→ `useCodexConfig().patch`（`null` 删键）；main `read`/`patch` 通用 TOML 合并通常无需改。
- **给 codexConfig 加跨进程方法/事件**：只改契约 + main 实现（6 处接线不动，`onDidChange*` 自动透传）。
- **改认证逻辑**：先想清楚落在哪个登录方案 + `resolved_mode` 哪一步。动 `applyCredential`/`reconcileGatewayProvider`（node-services 的 `codexConfigStore.ts`）必须同时维护 `auth_mode` 与顶层 `model_provider`；动 `readAuthStatus` 必须保住 `active`+`chatgpt` 两维度 + no-token-leak 测试。
- **加一种认证来源**：扩 `CodexCredentialIntent`，改 `applyCredential`/`reconcileGatewayProvider`（落到 auth.json + config.toml）+ `AuthenticationSection`/`GatewayProviderPicker` + 反查纯函数 `resolveCodexActiveAuth`（**不要在 renderer 加判断**）。两侧必须同时改，并在 `agentActiveAuth.test.ts` 补往返用例——只改一侧就「写进去反查不回来」。
- **再加一个 acp agent 的设置页**：见 [`../claude/CLAUDE.md`](../claude/CLAUDE.md) §常见任务（壳零改动）。

### 易踩坑速记

- **Codex ≠ Claude 差异**：proxy 注册在 `registerProxyServices.ts` 非 main.tsx；登录走系统 PATH 的 `codex` CLI（非自下载二进制）；单文件 auth.json 共存两种凭据。
- **gateway 必须自包含**：key 写 `experimental_bearer_token`、`supports_websockets=false`、顶层 `model_provider` 指向它；绝不 `openai_base_url`、绝不 `requires_openai_auth`、绝不动 auth.json。
- **生效判定走纯函数 `resolveCodexActiveAuth`**：user 看 main `resolveActiveAuth`，project/local 用 `effectiveSettings`；面板消费 `kind`/`providerId`，不要自造。
- 通用 UI/测试坑（`useService`、`IconButton`、`.js` 后缀、持久化、NLS）见 claude 文档 §易踩坑。
- react-hooks/rules-of-hooks：hook-library 方法**不要**用 `use` 前缀（`applyAuthentication` 不叫 `useAuthentication`）。
- 测试验事件：`new Promise` 挂订阅 + sleep 50ms 等 watcher 挂上再写 + `Promise.race` 超时。

### 验证

- `pnpm check`（lint + typecheck + test，只截错误）；codexConfig 测试单跑：`pnpm vitest run src/main/services/codexConfig`。
- 改交互跑 `pnpm e2e`（flaky 清单见 claude 文档；冒烟**不覆盖 codex 登录**）。

### 关键参考路径

- 承载壳/贡献注册同 claude 文档；Codex 内容：`agentSettings/codex/*` + `AgentSettingsEditor.module.css`
- 服务：`shared/ipc/codexConfigService.ts`、`main/services/codexConfig/codexConfigMainService.ts`、`node-services/src/agentConfig/{codexConfigStore,scopedConfigStore}.ts`
- 二进制：`shared/ipc/codexBinaryService.ts`、`main/services/codexBinary/*`
