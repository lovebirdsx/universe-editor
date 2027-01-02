# apps/editor/src/renderer/workbench/ai/CLAUDE.md

> AI 设置页面壳（子域；全景见 [`../../services/ai/CLAUDE.md`](../../services/ai/CLAUDE.md)）。Claude 本体见 [`../agentSettings/claude/CLAUDE.md`](../agentSettings/claude/CLAUDE.md)，Codex 见 [`../agentSettings/codex/CLAUDE.md`](../agentSettings/codex/CLAUDE.md)。

## AI 设置页面（统一 Settings editor，AI + Agents）

设置页是一个**虚拟 editor**：左栏 **AI**（静态分类：供应商配置 / 模型配置 / 功能模型 / MCP 服务器）+ **Agents**（动态列 `IAcpAgentRegistry.list()`）。本文只讲**页面壳**；底层 AI 见 apps/editor/CLAUDE.md 套路 I，agent 本体见 agentSettings 文档。

改动先认层：① 页面壳 `AiSettingsEditor.tsx` ② AI 分类面板 ③ agent 设置组件（`agentSettingsRegistry`）④ 选模型命令（`actions/`）⑤ 底层服务（`IAiModelService`）。

### 文件 → 职责

`workbench/ai/`：
- `AiSettingsEditor.tsx` — 双栏壳：AI 组 `AI_CATEGORIES` 静态数组；Agents 组 `registry.list()`；激活项/滚动 IStorageService（`settings.activeItem`）；顶部 `import '../agentSettings/builtinAgentSettings.js'` 触发 Claude 自注册。
- `AiProvidersPanel.tsx` — 供应商配置（全局层）：scope bar + 全局说明；单层入口列表；`replaceProviderAt(index, patch)` 唯一写入口（按 index 不按 id）；**所有写盘串行化**（`providersRef.current` + `enqueueWrite` 排队，防 Tab 换字段两次提交重叠）；账号用量批量拉（Promise.allSettled 全量替换，收敛到 reload()）；模型齿轮按所选层读写 `modelSettings`（弹窗按层显示 effective/继承，仅存本层显式修改字段；切作用域重置草稿）。
- `AiModelKnowledgePanel.tsx` — 模型配置：图形编辑全局 `models` 知识库（**不含价格**）。Your Models + Built-in Models（Override 只写空条目 `{}`，物化-on-touch）；写入门控 + `enqueueWrite` 写时复查（见易踩坑 11）；不调 `getModels()`（慢枚举）。
- `AiConfigScopeBar.tsx` — AI 分层作用域栏（Global / Workspace / Local）+ 目标目录选择（`ISubProjectService.getScopes()`，默认工作区根；无工作区仅 Global）；context `{cwd, authority?}` 单独向下传，**不进 `AiRequestOptions`**（路径不能进 AI Debug）；`settingsTargetFor(scope)` 产出写目标。
- `PanelSection.tsx` — 面板顶层折叠区 + `useCollapseToggle`（折叠态整 Record 一个 key，对有效值取反）。
- `modelCard/` — 知识条目卡片：`ModelKnowledgeCard`（九字段，effective 渲染 + Built-in note + Rename/Duplicate/Remove）、`AddModelDialog`、`useEditableNumber`。
- `ProviderEntryCard.tsx` — 入口卡壳：header(徽标/ConnectivityDot/Duplicate/Remove) + 三个 CardSection（价格/用量/协议与模型）；`useAutoVerify` 自动探测连通性（缓存 5 分钟 TTL + 变更防抖重测）。
- `providerCard/` — 卡片可编辑分区（即时保存 + 内联反馈）：`CardSection` / `useProviderField` / `ConnectionFields` / `ExtendsField` / `ProtocolsSection` / `ProbeModelsDialog` / `ModelRefEditor` / `RemoteSourceFields` 等。`CardSection` **不复用 workbench-ui CollapsibleSlot**（硬编码 ACP testid）；`useEditableText` 草稿聚焦期不被热重载覆盖；`RemoteSourceFields` 渲染跟 effective source，写盘只 patch 自身；`ModelRow` key 含 `layer|authority|cwd`（`configurationKey`）。
- `AddProviderDialog.tsx` — 模板选择器（预填 baseUrl/protocolMap/pricingSource，**永不填 id 与 apiKey**）。
- `AiFeatureModelsPanel.tsx` — 功能模型四行（作用域栏 + 每行按所选层显示 raw / 继承值 / 生效来源；方案选择写当前层，非 global 且本层有值时可清除该层覆盖；`setActiveModel(kind, id, settingsTargetFor(scope))`；统一 reload token 防竞态）。
- `AiMcpServersPanel.tsx` — MCP 服务器列表（增删改）。
- `AiSettingsHelpButton.tsx` + `aiSettingsHelpText.ts` — 帮助浮层（FocusScopeOverlay + MarkdownView）。
- `AiSettingsEditor.module.css` — 壳样式（`--vscode-*` 变量 + tokens.css token）。

`agentSettings/` 目录（内容本体见 [`../agentSettings/claude/CLAUDE.md`](../agentSettings/claude/CLAUDE.md)）：`agentSettingsRegistry.ts`（registerAgentSettings / getAgentSettingsComponent）、`builtinAgentSettings.ts`（副作用 hub）、`claude/*`、`codex/*`。

`services/editor/AiSettingsEditorInput.ts` — 无状态虚拟 EditorInput（typeId `aiSettings`）；注册两处：`EditorArea.tsx` + `BuiltInEditorProvidersContribution.ts`。

`actions/`：`aiActions.ts`（`ai.pickModel` / `ai.manageModels`（Open AI & Agent Settings）/ `ai.openSettingsJson` / Set·ClearApiKey）、`agentActions.ts`（`workbench.action.agent.openSettings`，预置 `settings.activeItem=agent:<defaultAgentId>`）、`inlineCompletionActions.ts` / `commitMessageActions.ts`、`aiModelPickItems.ts`（`buildModelPickItems`）。

`shared/i18n/messages/zh-CN.ts` — ai.* / aiModels.* / aiKnowledge.* / aiFeatures.* / aiSettings.* / settings.group.* 中文翻译。

### 状态持久化套路

仿 `ScmView`，**用 `IStorageService` 直接读写，不要建 service**：

```ts
const storage = useService(IStorageService)
// 恢复 storage.get(KEY, GLOBAL) → setState（restoredRef/ref 守卫）；变化 storage.set(KEY, value, GLOBAL)
```

| 状态 | key |
|---|---|
| 当前激活项 | `settings.activeItem`（值 `ai:<cat>` / `agent:<id>`） |
| 各 AI 分类滚动 | `ai.settings.scroll.ai:<categoryId>` |
| group 折叠态（整体 Record） | `ai.settings.models.collapsed`；内部 key：`section:providers` / `provider:<id>` / `<id>:pricing` / `<id>:usage` / `<id>:protocols` / `<id>:protocol:<协议>` |
| 模型知识库折叠态（整体 Record） | `ai.settings.modelKnowledge.collapsed`；内部 key：`section:custom` / `section:builtin` / `model:<key>` |
| Claude 子分类/滚动（agent 项自管） | `agent.settings.claude.activeCategory` / `…scroll.<id>` |
| 作用域层/目标目录 | `ai.settings.scope.layer` / `.target`；`agent.settings.scope.layer` / `.target`（`{cwd,authority?}`） |

全用 GLOBAL（纯 UI 状态；配置分层见下）。滚动恢复/切换 flush 见易踩坑 #3。

### 多语言（NLS）约定 —— 最容易写错

`localize(key, defaultMessage, vars?)`：运行时 `messages[key] ?? fallbackMessages[key] ?? defaultMessage`。铁律：

1. **`defaultMessage` 永远写英文**（fallback）。**绝不**把中文写进 default。
2. 中文加到 `shared/i18n/messages/zh-CN.ts`（同 key）；en-US **不用加**（回落 default）。
3. 长文本帮助：英文在 `aiSettingsHelpText.ts` 用 `.join('\n')`；中文 zh-CN.ts 同 key。
4. 加新 UI 文本 = `localize('aiXxx.yyy', 'English')` + zh-CN.ts 补 `'aiXxx.yyy': '中文'`；校验漏翻 `rg "localize\(\s*'aiXxx" workbench/ai` 对比 zh-CN.ts。

### 常见任务 → 改哪里

- **加一个 AI 分类**：`AiSettingsEditor.tsx` 的 `AI_CATEGORIES` 加一项（id / icon / label(localize) / panel / help）；新建 `XxxPanel.tsx`；`aiSettingsHelpText.ts` + zh-CN.ts 补文案。静态数组，不做 DI 注册表。
- **加一个 agent 的设置页**：**不动壳**——新建 `agentSettings/<agent>/XxxAgentSettings.tsx`（末行 `registerAgentSettings('<id>', Comp)`）+ `builtinAgentSettings.ts` 加一行 import。
- **面板加控件**：优先 workbench-ui 原子件 + token 化样式；按钮尽量 `IconButton` + lucide（必带 `label`）。**别再写原生 `<select>`**——`Select` 是自渲染浮层，`fireEvent.change` 无效，要点开再点选项。
- **改 protocolMap / 模型声明**：`providerCard/ProtocolsSection.tsx` + `ModelRefEditor.tsx`；纯函数（三态语法、ref 归一化、`mergeProbedSelection`）在 `shared/ai/protocolMapEdit.ts`，继承链与 `effectiveConnection` 在 `providerInheritance.ts`。
- **改模型知识库编辑**：编排 `AiModelKnowledgePanel.tsx` + `modelCard/*`；纯函数在 `shared/ai/modelKnowledgeEdit.ts` / `modelKnowledgeUsage.ts`。
- **动「连通性探测」**：连接信息一律走 `effectiveConnection(provider, allProviders)`（纯继承条目自身为空）；返回的祖先明文密钥只可发 main 建连，**绝不能渲染**。
- **加 provider 模板**：`shared/ai/providerTemplates.ts`；官方端点 baseUrl 与 `officialEndpoints.ts` 对齐（`providerTemplates.test.ts` pin）。
- **加功能→模型项**：`AiFeatureModelsPanel.tsx` FEATURES 数组加一项（pickModel 命令需已存在）。
- **改选模型 QuickPick 外观**：只改 `aiModelPickItems.ts` 的 `buildModelPickItems`。
- **加持久化状态**：起 `ai.settings.*` GLOBAL key + restoredRef 守卫。
- **改帮助内容/宽度**：`aiSettingsHelpText.ts`(英) + zh-CN.ts(中)；浮层样式 `AiSettingsEditor.module.css` 的 `.helpPopover`。
- **改命令标题/ID**：`actions/aiActions.ts` / `agentActions.ts`。命令 ID 勿改（多处引用 `workbench.action.agent.openSettings`）；标题同步 zh-CN.ts 的 `action.*`。

### 关键架构决策（为什么；完整理由见 [cases-architecture.md](cases-architecture.md)、[cases-provider-panel.md](cases-provider-panel.md)）

- **AI 与 Agents 同一壳**：一个虚拟 editor 左侧两组；入口收敛 `ai.manageModels`，`workbench.action.agent.openSettings` 预置定位 Agents 区。
- **AI 分类静态数组、Agents 动态注册表**：agent 设置 UI 自包含，壳零改动加新 agent。
- **agent 项右侧不套壳滚动**（组件自带 `subNav`/`subBody`），AI 项才管 scrollTop；agent 项无帮助按钮。
- **激活模型只在「功能模型」分类设置**：`AiProvidersPanel` 不再有「设为活跃」入口——只管配置不管用哪个，避免两处重复。
- **功能行复用命令而非自造 picker**（与状态栏 model picker 一致）。
- **AI 配置分层只限 `activeModels`/`modelSettings`**：供应商/密钥/知识库仅全局。main `aiSettingsLayers.ts`：Workspace=`<目标目录>/.universe-editor/aiSettings.json`（`IFileService`，remote-aware；临时文件+rename 原子写，损坏/非 ENOENT 不覆盖），Local=`<configDir>/ai-workspace/<sha256([authority,cwd])>.json`（0600；authority/cwd 分别经 `normalizeRemoteAuthority` / `getPathComparisonKey` 归一化）；context 拒 NUL/非绝对/`..`。`getLayerSettings` 按所选层截断 effective/来源（G 仅 G、W G+W、L 三层）并返 `modelSettingSources`；activeModels 按 kind `local ?? workspace ?? global`，modelSettings 按 key `global → workspace → local`，空保存删 key。schema 在 `AiConfigurationContribution`（fileMatch `**/.universe-editor/aiSettings.json`；缓存 ids 先注册，`getModels()` 失败不阻塞）。
- **模型知识库只写用户层，不写合并视图**（写回合并会 pin 死内置升级）：Override 只写空条目 `{}` + **物化-on-touch**；渲染跟 effective，写盘只写自身层；清空输入 → 删 key → 回显内置值 + Built-in note。
- **capabilities 必须写完整对象**（`mergeModelKnowledge` 整体替换嵌套 + 乐观默认 `{streaming:true}`）：`toggledCapabilities` 写全四键（streaming/vision/promptCaching/toolCalling）；「能力只能收窄」是供应商 ref 规则，别混。
- **重命名模型 key 只改显式 ref**（`{id, ref}`）；字符串简写/裸模型降级只 confirm 警告；`explicit`/`bare` 不互斥；两层 `updateModelKnowledgeAndProviders` 一次原子写；目标占用查用户+内置层。
- **虚拟 EditorInput 无状态**：数据 live 读 `IAiModelService` / `IClaudeConfigService`，UI 态走 IStorageService。
- **帮助浮层 FocusScopeOverlay** + 透明 backdrop 点外关闭；内容走共享 `MarkdownView`。
- **样式零硬编码**：颜色只用 `--vscode-*`（运行时注入）+ tokens.css token；`agentSettings/` 面板 CSS 用 `--ue-*`，两套并存。

### 易踩坑速记

1. **中文写进 localize default**（最常见）：default 必须英文，中文去 zh-CN.ts。
2. **`styles['x']` 是 `string | undefined`**（exactOptionalPropertyTypes 下传可选 string prop 报 TS2375），要 `styles['x'] ?? ''`。
3. **滚动恢复设早了不生效**：`scrollTop` 要在 `requestAnimationFrame` 里设；切分类前先 flush 旧滚动。
4. **折叠态是一个整体 Record 存一个 key**：`toggleCollapsed(key, defaultCollapsed)` 必须对「有效值」取反（`!(prev[key] ?? defaultCollapsed)`）——对默认折叠的区用 `!prev[key]` 会把 undefined 翻成 true，表现为**首次点击没反应**。
5. **卡内区域默认折叠态在 `ProviderEntryCard` 传入**（pricing/usage=折叠，protocols=展开），读写两侧必须传同一个默认值。
6. **渲染继承字段用 effective 值，写盘只写自身值**：main 展平 `extends` 后按子条目 id 缓存，UI 拿到的是未展平原条目——只读 `provider.usageSource` 会把「已有数据」显示成「无」。
7. **加了 localize key 忘了补 zh-CN**：中文环境静默回落英文。改完 `rg` 比对。
8. **input→组件注册漏一处**：`EditorArea.tsx` + `BuiltInEditorProvidersContribution.ts` 两处都要有 `aiSettings`，否则页面开不出。
9. **改 agent 渲染分支别删壳顶部的 `import '../agentSettings/builtinAgentSettings.js'`**：Claude 自注册唯一触发点，删了 Agents 区全是占位。
10. **`aiModels.*` 前缀与 `ai.settings.models.collapsed` 是供应商面板历史遗留命名**（改名时没动 ~60 个 key）。新模型配置面板用 `aiKnowledge.*` + `ai.settings.modelKnowledge.collapsed`——两个 key 空间别混。
11. **全量替换语义的面板首读门控**：reload 前快照为空，写入会清空用户配置；`enqueueWrite` 写时复查 `loadedRef`/`legacyRef`；reload 失败落独立 failed 态；legacy banner 打开不 flush 写盘。

### 验证

```bash
pnpm check        # lint + typecheck + test，仅看错误
pnpm e2e          # 涉及编辑器打开/交互时跑；已知多 worker flaky 用例会在用例间漂移，单跑必过即非回归
# 手动（pnpm dev）：Settings → 两组切换 → AI 项切分类/折叠/选模型/帮助 → Agents 项选 Claude → 重启验证恢复
```

### 关键参考路径

- `workbench/ai/{AiSettingsEditor,AiProvidersPanel,AiModelKnowledgePanel,AiFeatureModelsPanel,AiMcpServersPanel,AiConfigScopeBar}.tsx` — 壳 + 面板 + 作用域栏
- `workbench/ai/{AiSettingsHelpButton.tsx,aiSettingsHelpText.ts}` + `AiSettingsEditor.module.css` — 帮助浮层 + 样式
- `workbench/agentSettings/agentSettingsRegistry.ts`；`actions/{aiModelPickItems,aiActions,agentActions,inlineCompletionActions,commitMessageActions}.ts`；`shared/i18n/messages/zh-CN.ts`
- 相关：[`../agentSettings/claude/CLAUDE.md`](../agentSettings/claude/CLAUDE.md)、apps/editor/CLAUDE.md 套路 I、`packages/platform/src/nls/nls.ts`
