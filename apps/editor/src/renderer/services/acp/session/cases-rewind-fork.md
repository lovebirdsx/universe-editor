# cases-rewind-fork

> 本文从 `services/acp/session/CLAUDE.md` 拆出，范围是：ACP agent 会话的「回退（rewind，截断对话+可选回滚文件+回填输入框做 edit-and-retry）」与「分叉（fork，以某消息之前的历史新建独立会话）」纵切案例——SDK 能力边界、消息锚点机制、claude/codex 双实现、已修 bug 根因与测试套路。

## 案例：ACP rewind fork（acp-rewind-fork）

> 本节自案例型 skill `acp-rewind-fork` 并入。范围：ACP agent 会话的「回退（rewind，截断对话+可选回滚文件+回填输入框做 edit-and-retry）」与「分叉（fork，以某消息之前的历史新建独立会话）」。核心是一个反直觉事实——本仓库用的是 claude-agent-sdk 的 query()（非交互 --print 一次性进程），SDK 只暴露 rewindFiles() 回滚文件、**没有对话回退落盘 API**（rewindConversation 仅类型挂名无实现），所以 rewind 必须自己三步做（回滚文件 + resumeSessionAt 重建内存态截断 + **物理截断磁盘 JSONL transcript** 才能持久化），fork 必须走 SDK 的 forkSession() 写新文件、且 upToMessageId 是 inclusive 要 key 在前驱。

给外部 AI agent 会话加两个"改变对话方向"的能力：
- **rewind（回退）**：截断对话回到某条 user 消息之前，可选是否回滚 agent 改过的文件，并把该消息文本回填输入框供 edit-and-retry。首版仅 claude-code。
- **fork（分叉）**：以某消息**之前**的历史为起点新建**独立**会话，原会话不变。agent 声明支持才可用。

> ⚠️ **第一原则 —— 先认清 SDK 能力边界（决定整个架构）**：
> 本仓库通过 `@anthropic-ai/claude-agent-sdk` 的 `query()` 接入 claude，走的是**非交互 `--print` stream-json 一次性进程**。交互式 `claude` CLI 的原生 `/rewind` 是**长驻 REPL 进程内**的私有机制，我们用不上。SDK 的 `Query` **只暴露 `rewindFiles()`（回滚文件）**；对话回退 `rewindConversation` 只在 `sdk.d.ts` 类型联合里挂名、`sdk.mjs` 实现文件里根本没有。**所以"截断对话"没有官方 API，必须自己拼。**
>
> ⚠️ **第二原则 —— 分清三层**：① vendor（`vendor/claude-agent-acp`，自维护 fork，改完必 `pnpm agent:build`）做真正的 SDK 调用与磁盘操作；② renderer service（`acpSession.ts` / `acpSessionService.ts`）做 view-model 透传 + 本地 timeline reset；③ renderer 命令 + UI（`agentRewindActions.ts` / `UserMessageItem.tsx`）做按钮 + 确认框 + 回填。改错层白改。
>
> 协议层全景（双 id、applyUpdate 状态机、连接池、恢复）见 [CLAUDE.md](CLAUDE.md) 会话子系统部分，本节只讲 rewind/fork 纵切，不重复。

### SDK 关键约束（一手验证，SDK 0.3.198；升级必复查）

1. **无对话回退落盘 API**：`Query` 只有 `rewindFiles(userMessageId, {dryRun})`。`rewindConversation` 类型挂名无实现。
2. **`resumeSessionAt` 只改内存不改磁盘**：它是启动 flag `--resume-session-at`，配 `--session-id`（同 id）只让重建的 in-memory Query 从该点截断，**从不物理改写** `~/.claude/projects/<encoded-cwd>/<sid>.jsonl`（append-only）。**这是 rewind 关闭重开会回弹的根因。**
3. **`resumeSessionAt` 是 inclusive**，且文档要 **`SDKAssistantMessage.uuid`**（"up to and including"）→ 要截断到 user 轮之前，得 key 在其**前驱**（assistant）uuid。
4. **`forkSession(sid,{dir,upToMessageId})` 是唯一真写磁盘的截断原语**：把源 transcript 切片后**复制成新文件**（新 session id）。`upToMessageId` 也是 **inclusive**（"Slice transcript up to this message UUID (inclusive)"）→ fork "从消息 X"要 key 在 X 的**前驱**才能排除 X 本身。
5. **`getSessionMessages(sid,{dir})` 读完整磁盘 transcript**：沿 parentUuid 链走到 tip，**无截断参数**。返回每条的 `uuid` == 磁盘 JSONL 每行的 `uuid` 字段。
6. **transcript 磁盘格式**（物理截断依赖）：一行一个 JSON、带 `uuid` 字段、严格 append 有序（parent 恒在 child 前）、尾随 `\n`、末行空。夹杂 `file-history-snapshot`/`mode`/`custom-title`/`queue-operation` 等非消息行。cwd→目录名编码 = `replace(/[^a-zA-Z0-9]/g,'-')`（未公开、脆弱，定位文件优先试它、兜底扫描）。
7. **锚点必须走 `enableFileCheckpointing:true`**（createSession 时传）否则 `rewindFiles` 返回 `canRewind:false`。

### 消息锚点机制（rewind/fork 的地基）

client 要能指定"回到哪条消息"，需要一个贯穿两端的稳定 id：

- renderer 发 prompt 时生成 uuid → `AcpMessage.messageId`，**同时**塞进 `PromptRequest._meta.messageId`。
- **关键坑**：vendor 用的 ACP SDK（`@agentclientprotocol/sdk` 1.1.0）的 `zPromptRequest` schema **没有 `messageId` 字段，zod 默认 strip 掉未知顶层键** → 顶层 `messageId` 会被静默丢弃。**必须走 `_meta`**（passthrough bag，不被 strip）。
- vendor `prompt()` 从 `params._meta.messageId` 读，直接当 SDK message uuid（`userMessage.uuid = promptUuid`）并**eager** `session.messageIdToUuid.set(promptUuid, promptUuid)`。因 client uuid 直接 == SDK uuid，renderer 无需 echo 校正。
- replay 路径：vendor `applyMessageId()` 给 `user_message_chunk`/`agent_message_chunk`/`agent_thought_chunk` 盖 messageId；renderer `applyUpdate` 的 `user_message_chunk` case 必须 `readMessageId(update)` 传进 `_appendChunk`，否则 resume/fork 重放出来的历史 user 消息**没锚点 → 按钮不显**。

### 数据流

#### rewind（三步，全在 vendor `rewindSession`）
```
renderer 命令 dryRun 预览 → 确认框（有文件改动=三按钮：撤销/保留/取消，无改动=单按钮）
  → session.rewindTo(messageId, {rewindFiles?})
    → 本地 _resetForReplay() + beginHistoryReplay() + 侧边任务按 history 行 sideTaskOf 重新 arm 抑制（清空 timeline 等 replay 重填）
    → conn.extMethod(REWIND_SESSION_METHOD, {sessionId, messageId, [dryRun], [rewindFiles:false]})
      ⟨vendor rewindSession⟩:
        0. 锚点解析：live `messageIdToUuid` 命中→直接用；miss（休眠唤醒 session/resume 后的新进程）→ `resolveRewindAnchor` 读磁盘有效链 / 折叠 prompt 兜底
        1. rewindFiles(uuid) 回滚文件（rewindFiles!==false 才做；canRewind:false 短路）
        2. truncateTranscriptBefore(sid, uuid, cwd) —— 物理截断磁盘 JSONL（删锚点行及之后）★持久化关键
        3. teardown + createSession(resume, resumeSessionAt=前驱uuid) + replaySessionHistory({stopBeforeUuid:uuid})
    → tracker.clear（仅真回滚文件时；保留修改不清，diff 仍反映磁盘改动）
  → AcpPromptReplaceInbox.deposit(sessionId, 锚点文本) 回填输入框
```

#### fork（vendor `unstable_forkSession`）
```
renderer forkSession(sid, messageId?) → conn.unstable_forkSession({sessionId, cwd, _meta:{rewindTo:messageId}})
  ⟨vendor⟩: forkSliceBefore(rewindTo) → resolveForkAnchor(磁盘) = 锚点前驱 → sdkForkSession(sid,{dir,upToMessageId:前驱})
  → 返回新 sessionId → renderer temp lease 丢弃 → resumeSession(新id)（自开 lease 做 session/load+replay+setActive）
```
无 `_meta.rewindTo`（tip fork / 命令面板 / side task）= 整份复制，语义不变。有 `rewindTo` 时**分叉点解析失败即报错**（`RequestError.invalidParams`，renderer 侧弹 "Fork failed: …"），绝不静默退回整份复制——见已修 bug #7。

#### 压缩后分叉（`_meta.forkAfterCompaction`）
```
压缩卡片 forkAnchor（claude = compact_boundary uuid / codex = contextCompaction item id）
  → renderer forkSession(sid, undefined, {afterCompaction}) → _forkOnAgent 写 _meta.forkAfterCompaction（与 rewindTo 互斥）
  ⟨claude⟩ resolveCompactionForkAnchor(anchor) → 切片包含 compact_boundary + 紧邻 compact summary → forkSession({upToMessageId})
  ⟨codex⟩  resolveCompactionForkPoint(anchor) → 找含该 item 的 turn → thread/fork({lastTurnId: turn.id, excludeTurns:true})
```
- **锚点来源**：`AcpCompaction.forkAnchor?` 只在成功卡片上携带。claude live 在 `compact_boundary` 帧记 uuid、终态通知 `_universe/compaction` 带 `anchor`；boundary 若晚于终态到达，补发同 id 的 anchor-only success，renderer 幂等合并（不重置 startedAt/durationMs、不重复 record 统计）。replay 遇 `compact_boundary` 时合成 success 同样带 anchor。codex 复用现有 `contextCompaction` item id（== 合成工具调用 `toolCallId`），live/replay 天然一致。
- **切点**：claude 精确切在压缩点之后（新会话 resume 即压缩态）；codex 只有 turn 粒度——保留压缩所在 turn 的后续条目并丢弃之后整个 turn（已知限制）。
- **解析失败**：锚点不存在 / 非法 / codex 目标 turn 仍 inProgress → `RequestError.invalidParams`，绝不静默退化整份复制。
- **附件**：renderer 只复制压缩卡片之前的用户消息附件（live 按 timeline 取 `messageIdsBeforeCompaction`；history-only 无 timeline 则不复制）。
- **入口**：桌面压缩卡片 hover 分叉按钮 + 聊天右键「从压缩后分叉」（context key `acpChatContextCompaction`）；无参 `/fork` 选择器把成功且有 anchor 的压缩条目按时间线顺序混排进用户消息；移动端压缩 notice 按钮（协议 v31：`forkAnchor` / `canFork` + `forkSession.afterCompaction`）。

### 文件地图

#### vendor `vendor/claude-agent-acp/src/acp-agent.ts`（改完必 `pnpm agent:build`）

| 符号 | 职责 |
|---|---|
| `REWIND_SESSION_METHOD = 'universe-editor/rewind_session'` | 自定义 ext-method 名，与 renderer `acpSessionModel.ts` 保持同步 |
| `prompt()` | 从 `_meta.messageId` 读 client uuid 当 SDK uuid + eager 记 `messageIdToUuid` |
| `RewindSessionRequest` | `{sessionId, messageId, dryRun?, rewindFiles?}`（rewindFiles 默认 true=回滚） |
| `rewindSession()` | 三步 rewind：锚点解析（live → 磁盘兜底）+ rewindFiles + truncateTranscriptBefore + teardown/resume/replay |
| `unstable_forkSession()` | 读 `_meta.forkAfterCompaction`（优先）或 `_meta.rewindTo` → `sdkForkSession({upToMessageId})` 写新文件；无锚点=整份复制 |
| `forkSliceBefore(sid,msgId,dir?)` | 薄壳：注入真实依赖（live 表 / `getSessionMessages` / `readTranscriptEntries` / `messageIdForGrouping`）后调 `resolveForkAnchor`，其余编排（SDK `forkSession`、日志）留在 `unstable_forkSession` |
| `resolveForkAnchor(deps)`（vendor `session-anchor.ts`） | 锚点解析 + 校验（**唯一入口**）：live 映射 → 磁盘 `getSessionMessages` 匹配 → 折叠 prompt 兜底（复用 `transcript-history.ts` 的 `findFoldedPromptParent`）；解析不到 / 锚点是首条 → 抛 `RequestError.invalidParams`。依赖全部注入，不反向依赖 agent |
| `resolveCompactionForkAnchor(deps)`（vendor `session-anchor.ts`） | 压缩后分叉锚点解析：按 `compact_boundary` 行 uuid 定位，切片到其后紧邻的 `isCompactSummary` 行（缺失则 boundary 行）为止；遇下一 boundary / 显示消息停止；找不到即 `RequestError.invalidParams` |
| `resolveMessageUuid(sid,msgId)` | ACP messageId → SDK uuid（只查 `messageIdToUuid`；**仅 live 进程有效**，rewind miss 时由 `resolveRewindAnchor` 磁盘兜底） |
| `resolveRewindAnchor(deps)`（vendor `session-anchor.ts`） | 回退锚点解析（**live 表 miss 时**）：有效链按 `messageIdForGrouping` 匹配 → 折叠 prompt 用 attachment `uuid` + `parentUuid` 兜底；返回 `{anchorUuid, previousUuid, resolution}`；**首条消息合法**（previous=undefined）；未找到返回 undefined |
| `messageUuidBefore(sid,targetUuid,dir?)` | 找 target 的**前驱** uuid（inclusive API 排除锚点用）；首条返 undefined。现只服务 rewind |
| `truncateTranscriptBefore(sid,anchorUuid,dir?)` | **物理截断磁盘 JSONL**：定位文件→删 `uuid===anchor` 行及之后→tmp+rename 原子写。best-effort（找不到只 log 不抛） |
| `findTranscriptFile(sid,dir?)` | 先试 encoded-cwd 路径，兜底扫 `CLAUDE_CONFIG_DIR/projects/*/<sid>.jsonl` |
| `replaySessionHistory(sid,{stopBeforeUuid?})` | replay 时遇锚点 break（磁盘读的是完整 transcript，须自己停在锚点前） |
| `messageIdForGrouping()` / `applyMessageId()` | assistant 用 API id、其余用 uuid 作 messageId；replay/live 给 chunk 盖 messageId |
| `createSession` options | 传 `enableFileCheckpointing:true`（rewindFiles 前提）；`newSessionParams` 存重建参数 |

#### renderer service `apps/editor/src/renderer/services/acp/session/`（本目录）

| 文件 | 相关改动 |
|---|---|
| `acpSession.ts` | `rewindTo(messageId,{dryRun?,rewindFiles?})`（reset+replay-gate+extMethod+tracker.clear 条件）；`applyCompaction(id, phase, reason?, forkAnchor?)`（codex success 传 `toolCallId` 作 anchor；迟到 anchor 幂等合并，保留计时不重复 record）；`forkSupported`（observable，从 `sessionCapabilities.fork` 设）+ `rewindSupported`（observable，从 initialize `_meta['universe-editor/capabilities'].rewind` 设）+ 私有 `_filesRolledBackByAgent`（同块设）；`_dispatchPrompt` 发 `_meta:{messageId}`；`applyUpdate` 的 `user_message_chunk` 传 `readMessageId(update)`；`_appendChunk` 加 `messageId?` 参 |
| `acpSessionModel.ts` | `IAcpSession` 接口：`rewindTo` 签名 + `forkSupported`/`rewindSupported` + `RewindFilesResult` 类型；`AcpCompaction.forkAnchor?`；`REWIND_SESSION_METHOD` 常量（与 vendor 同步） |
| `acpSessionService.ts` | facade `forkSession(sid,msgId?,options?)`（options 含 `activate?`/`afterCompaction?`；temp lease → `_forkOnAgent` 写 `_meta.forkAfterCompaction` 或 `rewindTo` → 子行继承源会话 `collapseMode` → resumeSession；`afterCompaction` 时附件只复制压缩卡片之前）+ `rewindSession(sid,msgId,{dryRun?,rewindFiles?})`（校 live+非 closed+rewindSupported 才委托）；`_handleCompactionNotification` 透传 `anchor`；`AcpForeignWorktreeError` 守卫；`forkSideTask(parentSid,{text,label})`（侧边任务：共用 `_forkOnAgent`，history 行写 `sideTaskOf`/`sideTaskQuote` + 继承源会话 `collapseMode` + mode 覆盖只读值（claude=`dontAsk` 不写计划、codex=`read-only`；**pin 生效依赖 agent 广告该值**——claude fork 曾因 mode 目录缺 `dontAsk` 而静默继承父会话模式，跨仓契约测试守着这条）+ 模型可被 `acp.sideTask.models` 按 agentId 覆盖（`../sideTaskConfig.ts`，解析/校验/`suppressConfigDefaults` 见「常见任务」），resume 带 `activate:false`；**基线回放抑制由 history 行的 `sideTaskOf` 标记驱动，共两处 arm**：`_resumeSessionInner`（fork 时与重启/重开后的普通 `resumeSession`）与 `AcpSession._beginRewindReplay`（rewind，见下条）；所以三条路径都不落基线到 timeline；边界锚点 = history 行 `sideTaskAnchorMessageId`（sendPrompt 首次发送时写入，write-once），replay 命中该 user chunk 解除抑制，**side task 自己的 turn 落盘、只抑制基线**；首轮 wire prompt 由 `sendPrompt` 经 `_dispatchPrompt` 的 `hiddenLeadBlock` 参在最前插隐藏角色 text block（`SIDE_TASK_ROLE_PROMPT`，只进 wire 不进 UI、仅首轮注入一次），让 agent 自知"侧边追问"身份；**只读 mode 只挡新计划**——基线里继承的父任务清单仍会被 fork 在每轮 prompt 开头重发，plan 条与 history 镜像靠编辑器侧台账逐条扣除，见 [cases-session-replay.md](cases-session-replay.md)） |
| `acpSessionUpdateMeta.ts` | `readMessageId(update)` reader（从 update 读 vendor 盖的 messageId）+ `readChangedConfigIds(update)`（读 `_meta["universe-editor/changedConfigIds"]` 声明，见已修 bug #6） |
| `acpSideTaskIndex.ts` | side task 身份的**持久化索引**（`child→parent` + quote，GLOBAL 单桶 `acp.sideTaskIndex`，`MAX_LINKS=500` 按 `at` 淘汰）：history 行会被 `MAX_ENTRIES` 淘汰而 agent 侧 fork 产物不会，索引让重建出的行仍认识自己是 side task（见已修 bug #11）。`history.add()` 记录、`_mergeOrReplace` 的 create 分支回填、`history.removeDeleted()` 在删除级联里同时清链接与记墓碑 |
| `acpPromptReplaceInbox.ts` | edit-and-retry 回填收件箱：**替换语义**（map 存单值 last-wins，drain 返 string?）。区别于 `acpPromptContextInbox`（追加语义） |

#### renderer 命令 + UI

| 文件 | 职责 |
|---|---|
| `actions/agentRewindActions.ts` | `RewindAgentSessionAction`（dryRun 预览→三/单按钮确认→rewind→回填）+ `ForkAgentSessionAction`（fork→开 editor tab 或 setActive）。两者支持 `{sessionId, messageId}`、`{sessionId, afterCompaction}`、`{sessionId, fromTip:true}`、无锚点弹选择器四种形态；`run` 返回 `Promise<boolean>`（本地斜杠命令据此恢复输入）。Rewind 的命令面板行显式用 `ACP_SESSION_EDITOR_ACTIVE_WHEN`，`f1:false`；快捷键 `Ctrl+Alt+Shift+Z` / `Ctrl+Alt+Shift+F` 均挂 `ACP_EDITOR_ONLY_WHEN` |
| `actions/agentRewindPickItems.ts` | 选择器纯 helper：过滤可用 user 锚点、Fork 排除首条用户消息并插入 `FORK_TIP_ITEM_ID` 末尾项，并把成功的带 anchor 压缩卡片按 timeline 顺序混排进 Fork 列表（Rewind 忽略）；摘要折叠/截断，压缩项带 token 变化摘要 |
| `workbench/agents/localSlashCommands.ts` | 本地 `/fork` `/rewind`：按能力位/readOnly 生成、与 agent 广告命令合并去重、整条消息精确匹配 |
| `actions/index.ts` | `registerAction2` 两个 action；`agentActions.ts` barrel re-export |
| `workbench/agents/UserMessageItem.tsx` | hover 显 Rewind（`Undo2`）/Fork（`GitBranch`）按钮，`useObservable(rewindSupported)`+`useObservable(forkSupported)` 各自门控；抽 `UserMessageActions` 子组件避免条件 hooks |
| `workbench/agents/ForkTipFooter.tsx` | 时间线末尾「从此处分叉」footer：idle + forkSupported + 非 readOnly 才显示（running 隐藏防半截 turn），arg 带 `{sessionId, fromTip:true}`（显式 tip，避免走选择器） |
| `workbench/agents/CompactionCard.tsx` | 成功且有 `forkAnchor` 且 `forkSupported`/非只读时 hover 显分叉按钮；抽 `CompactionForkAction` 子组件避免条件 hooks；派发 `{sessionId, afterCompaction}` |
| `workbench/agents/ChatBody.tsx` | `TimelineSlot` memo 加 `session` prop 透传给 UserMessageItem / CompactionCard；聊天右键菜单 args 带 `afterCompaction`（来自 `chatContextSlot`） |
| `workbench/agents/chatContextSlot.ts` / `services/acp/chatContextTarget.ts` | slot 描述增加 `compactionAnchor`（仅成功压缩卡片），菜单 `when: 'acpChatContextCompaction && acpChatForkSupported'`；context key 在 `acpChatWidgetService.ts` 维护 |
| `workbench/agents/agents.module.css` | `.userMessageWrap`(relative)+`.userMessageActions`(hover 才 opacity:1)；压缩卡片分叉按钮有独立的 `.compactionAction` hover 样式 |
| `PromptInput.tsx` | 合并本地斜杠命令到 `/` 补全；整条消息恰为 `/fork` `/rewind` 时先清空再 `executeCommand<boolean>`（false/异常恢复文本）；drain `AcpPromptReplaceInbox`：`setText(replace)`+清 contexts/images+focus |
| `workbench/agents/SessionListBody.tsx` | 行右键菜单：history-only 行提供「分叉会话…」（`fromTip:true`），live 行提供两项（无锚点 → 选择器）；readOnly/foreign/不支持时不显示 |
| `workbench/agents/agents.module.css` | `.userMessageWrap`(relative)+`.userMessageActions`(hover 才 opacity:1) |

### renderer 命令入口与消息选择器

两个 action 同时服务消息悬停按钮、聊天右键、时间线末尾、编辑器标签页右键、命令面板、快捷键和输入框斜杠命令。arg 契约：

| 形态 | arg | 行为 |
|---|---|---|
| 显式消息锚点 | `{sessionId, messageId}` / `{resource, messageId}` | 直接执行 |
| 显式压缩锚点 | `{sessionId, afterCompaction}` / `{resource, afterCompaction}` | Fork 直接跳过选择器执行（不提供 Rewind） |
| 显式末尾 | `{sessionId, fromTip:true}` | Fork 从 tip（完整历史）；Rewind 忽略 `fromTip`，仍弹选择器 |
| 无锚点 | `{sessionId}` / `{resource}` / `{}` | 解析目标会话后弹消息选择器 |

- `resource` 来自编辑器标签页右键（`{groupId, editorId, resource}`），其 `path` 形如 `/acp/session/<id>`。目标解析优先级：显式 `sessionId` → `resource` → 前台 `AcpSessionEditorInput` → `sessions.activeSession`，收口在 `_agentShared.resolveSessionTargetId`（会话列表相关 action 共用）。
- `run` 返回 `Promise<boolean>`，`true` 仅表示真正完成。本地斜杠命令据此决定成功（保持清空 / Rewind 回填生效）还是失败（恢复 `/fork` 文本）。
- 选择器 helper 在 `actions/agentRewindPickItems.ts`（纯函数，独立单测）：只列 `role==='user' && messageId 非空 && autoRetry !== true`；Fork 排除整段对话的首条 user 消息（没有前驱，vendor 必然报错），并在首项插入 `FORK_TIP_ITEM_ID` 的「从对话末尾分叉」。摘要折叠空白/控制字符、按 code point 截断 120。
- Rewind 只对 live 会话开放；history-only 行提示先打开。Fork 对 history-only 行直接 `fromTip`，不弹空选择器。只读会话两者都拒绝。
- 回填与揭示：`runRewindFlow` 用 **`session.id`（本地 id）** deposit `AcpPromptReplaceInbox`，再 `revealSessionChat({groups,inst,widgets}, session.id, {agentId})`——从会话列表/标签页触发时聊天可能尚未挂载，先 deposit 后 reveal，挂载即 drain。dry-run 或真正 rewind 返回 `undefined` 一律视为失败（旧实现会误报成功）。
- 菜单红线：`AcpChatContext` 保留 `Rewind to Here`/`Fork from Here`；`EditorTabContext` 各一行（`activeEditorType == 'acp.session'`）；Rewind 的命令面板行显式挂 `ACP_SESSION_EDITOR_ACTIVE_WHEN`——**不能用**带 `editorAreaFocus` 的 keybinding 条件（面板打开即失焦），也**不要加 `precondition`**（会 AND 进聊天右键菜单，让卡片项静默消失）。
- 本地斜杠命令：`workbench/agents/localSlashCommands.ts` 按 `forkSupported`/`rewindSupported`/`readOnly` 生成 `/fork` `/rewind`，合并到 agent 广告列表前部（同名本地优先）；`PromptInput.submit` 只在**整条消息恰为单个命令 token**、且无 refs/contexts/images 时拦截：先清输入框与 draft cache，再 `executeCommand<boolean>`，返回 false/抛错则恢复命令文本。

### fork 运行态守卫（锚定 vs tip）

| 操作 | connecting | running / ask / background | idle / dormant |
|---|---|---|---|
| 锚定到历史消息 fork | 拦截 | 允许 | 允许 |
| 压缩后分叉（成功且有 anchor） | 拦截 | 允许（codex 若锚点所在 turn 仍 inProgress 会由 vendor 拒绝） | 允许 |
| 侧边任务（fork 父会话 tip） | 拦截 | 允许 | 允许 |
| tip fork | 拦截 | 拦截 | 允许 |

- 共享谓词在 `acpSessionStatus.ts`：`isSessionConnecting` / `isSessionForkBlocked(session, 'anchor' | 'tip' | 'sideTask')`（规则表单测在 `__tests__/acpSessionStatus.test.ts`）。`connecting` 时 durable id 未定，任何 fork 都拦，且 `ForkAgentSessionAction` 在选择器之前就拦。
- 锚定 fork 只复制锚点**之前**已落盘的历史，进行中的 turn 在切片外，所以 running/ask/background 下放行；侧边任务在子会话隐藏整段父基线（含进行中的父输出），同理只受握手拦截。tip fork 整份复制（含写了一半的 turn），必须等工作结束。
- 守卫只放在**用户入口层**：桌面 `ForkAgentSessionAction`（picker 选完按最终 `messageId` 形态判）、`NewSideTaskAction`（sideTask）、手机网关 `MobileBridgeService.forkSession` / `createSideTask`、手机 `MessageActionsSheet` / `SessionMenuSheet` 的禁用态。**不要在 `AcpSessionService.forkSideTask` 加守卫**——内部交付 `sessionDeliveryService.ts` 会走 `{ internal: true }` 调用它；后续新入口必须复用 `isSessionForkBlocked`。
- codex `resolveRewindForkPoint` 定位不到显式 `_meta.rewindTo` 时抛 `RequestError.invalidParams`（与 claude `resolveForkAnchor` 同语义），不再静默退化成 tip fork；无 `rewindTo` 仍返回 `{}`。`resolveCompactionForkPoint` 同样：找不到 `contextCompaction` item 或其 turn 仍 inProgress → `invalidParams`。
- 压缩后分叉同样只在用户入口层守卫；`ForkAgentSessionAction` 按 `afterCompaction` 存在与否选择 `isSessionForkBlocked(..., 'anchor')`，移动网关校验锚点对应成功卡片存在并拒绝 `messageId` 与 `afterCompaction` 同时传入。

### 已修 bug 的根因（复用时对照自查）

1. **rewind 报 `Unknown messageId`**：SDK 1.1.0 zod strip 顶层 messageId。→ 走 `_meta.messageId`。（另见 #12：症状同为 Unknown messageId，但根因是冷进程 live 表为空，与 zod 无关。）
2. **fork 无历史（显示空会话）**：旧实现用内存态 resumeSessionAt fork **不落盘**，session/load replay 读磁盘=空。→ 用 `sdkForkSession()` 写新文件。
3. **fork 含被点消息本身 / rewind 消息列表不变 / rewind 关闭重开回弹**：三个都源于 **inclusive 语义 + 只改内存不改磁盘**。→ fork/rewind 都 key 在**前驱**；rewind 加 `replaySessionHistory({stopBeforeUuid})`（内存）**和** `truncateTranscriptBefore`（磁盘物理截断，持久化）。
4. **rewind/fork 后运行期 model/effort 丢失回落默认**（claude 专属，codex 无因 thread 存活）：claude rewind teardown+`createSession` 重建 Query 时用的是**最初** `newSessionParams`，effort 又从 settings.json 重新 seed——运行期 `setConfigOption` 改的 model/effort/fast/agent 从未写回。→ vendor `rewindSession` teardown **前** `snapshotRuntimeConfig(session)`（从 live `configOptions` 读 model/mode/effort/fast/agent，model 优先序），重建后 `reapplyRuntimeConfig` 按序走 `setSessionConfigOption`（复用 model→effort 级联），逐项 best-effort（失败只 log）。fork 侧不重建进程但**新 history 行没继承源配置**→ renderer `forkSession` 注册行时带 `snapshotConfigSelections(live.configOptions.get())` 的 `configOptions`/`configLabels`，resume 的 `setConfigDesired` 借现成 flush 机制 push 回 fork 线程（fork 侧零新增 push 逻辑）。
5. **rewind 后权限模式真实回落 + UI 配置显示与 agent 脱节**（bug #4 机制的两个遗漏）：(a) `snapshotRuntimeConfig` 的 order 原本**缺 `MODE_CONFIG_ID`** → 重建 `createSession` 从 settings `permissions.defaultMode` 重新 seed，bypassPermissions 静默回落 default（transcript 里 rewind 后 prompt 的 `permissionMode:"default"` 可证）。修=order 加 MODE 且必须排在 MODEL **之后**——model 切换的 `applyConfigOptionValue` 会 clamp mode，先 push mode 会被随后的 model push 打回。(b) `reapplyRuntimeConfig` 走的 `setSessionConfigOption` 只把更新后的 bag 放在 RPC **响应**里，而 rewind 场景调用方是 vendor 自己 → client 永远收不到重放后的权威配置，UI 显示重建默认值（如 Sonnet/Manual）而 agent 实际跑快照配置（haiku）。修=reapply 末尾主动发一次 `config_option_update`（renderer `ingestUpdate` 无条件处理、replay 窗口不拦、`_pendingPushes` 此时为空不会误吞）。
6. **正常 resume 后 mode/effort 被打回默认**（被误认为 #5 的修复所致，实为既有提交 `dd49937` 的行为被 `pnpm agent:build` 重建 dist 才激活——排查此类"我改完就坏"先做日志考古+核对 dist mtime，别只看自己的 diff）：`reconcileResumedSessionModel`（issue #845 的 perf 后台任务）在每次 session/load 后读 live model（`getContextUsage`，秒级），与 reported 不一致时经 `updateConfigOption` **广播整个 configOptions bag**——但 bag 里只有 model 是权威修正值，mode/effort 仍是重建 seed（default/xhigh）；renderer `ingestUpdate` 对 known 非 provisional option verbatim 应用（设计如此，agent 主动变更必须赢），无法区分"权威修正"与"陈旧 seed"，恢复的 mode/effort 被打回。修=**声明式部分更新**：vendor `updateConfigOption` 加 `opts.declareChanged`，对比 apply 前后 bag 把真实变化的 id（目标项+连带 clamp/rebuild）写进广播 `_meta["universe-editor/changedConfigIds"]`（仅 reconcile 调用点传入）；renderer `acpSessionUpdateMeta.readChangedConfigIds` 读声明，`ingestUpdate` 把 source 过滤成声明子集、且声明时不做全量替换只 merge。无 `_meta` 的广播保持全量语义（rewind #5(b)、plan 切换、setSessionMode 均不受影响）。
7. **从休眠会话「Fork from here」得到整份复制**：分叉点解析只查 live `messageIdToUuid`（agent 进程内存），而 fork 走临时租约、**常落在新 spawn 的进程**（源会话被空闲回收 / 编辑器重启）→ 映射为空 → 省略 `upToMessageId` → SDK 文档 "If omitted, full copy" **静默整份复制**（磁盘可验：fork 文件每行都带 `forkedFrom`，1:1 覆盖源的全部消息）。修=`forkSliceBefore` 以**磁盘 transcript** 为唯一真相兜底（对齐 AIR 路径 `fork-session.ts` 与 codex 侧从持久化 thread 解析的做法），并让解析失败**报错**而非静默降级——与 `rewindSession` / AIR 路径的失败形态一致。**别改回"不唤醒源会话就静默复制"**：`ForkTipFooter` 的设计前提正是"fork 读磁盘而非 live 会话，无需唤醒"。
8. **side task 顶部常驻父会话的计划卡**：fork 每轮 prompt 开头把从父转录重建的 `taskState` 整份重发为 `plan`（`vendor/claude-agent-acp/src/acp-agent.ts:3746`），到达时 `endHistoryReplay()` 已清掉抑制标志 → 父计划进 plan 条并经 `setHistoryPlan` 写进 history 行（重开由 `initState.plan` 复活）。只读 mode 只挡**新**计划、挡不住继承的那份。修法在编辑器侧：抑制期留档丢弃的 plan 条目签名、之后逐条扣除（`_suppressedPlanSignatures`，台账不随 `beginHistoryReplay` 清空），详见 [cases-session-replay.md](cases-session-replay.md)。
9. **side task 里点「回退」把整段父基线倒回时间线**：重放抑制原本只有 `_resumeSessionInner` 一处 arm（按 history 行 `sideTaskOf`），而 `rewindTo` 只 `_resetForReplay()` + `beginHistoryReplay()`、不重新 arm；vendor 的 rewind 又是从转录**头部**整段重放到截断点（`acp-agent.ts:8445-8503`），于是 messages / tool_calls / compaction 卡片整段落进侧边聊天（plan 只是被台账单独兜住）。修法：`AcpSession._beginRewindReplay()` 在 reset **之前**读 history 行 → `sideTaskOf` 存在就按行上锚点重新 arm（锚点即边界，replay 越过它才放行子会话自己的轮次），非 side task 一律不 arm。**别改成在 `beginHistoryReplay()` 里自动判定**——那会把判据变成隐式副作用，且 rewind 还要处理死锚点（见坑 #12）。
10. **回退到 side task 首条自有消息后，重开变成空会话**（死锚点）：rewind 会把锚点那行从 transcript 物理删掉，而行上 `sideTaskAnchorMessageId` 是 write-once → 该 id 永远不再命中 replay，抑制永不解除，重开时连子会话自己的后续轮次也一起被抑。修法：`_beginRewindReplay` 在 reset 前比对锚点与回退目标在 timeline 上的次序，`anchorIdx >= targetIdx` 判为「锚点被截掉」→ 用 `undefined` arm（整段抑制，符合此刻转录的真实内容），并在 agent **确认截断成功**（`canRewind !== false`）后 `clearSideTaskAnchorMessageId(sid)`，下一条自有 prompt 由 `sendPrompt` 的 write-once 逻辑重新 pin。**判序必须保守**（两个 id 都在 timeline 上才算，锚点被 cancel 撤回时 transcript 里其实还在）；**清锚点绝不能提前到 RPC 之前**（`canRewind:false` / ext-method 抛错时转录没被截断，提前清会让下次重开把子会话自己的轮次全抑掉）。

11. **重启后部分 side task 出现在 Sessions 视图 / Ctrl+Shift+H 恢复会话**：side task 的**唯一身份标记是本地 history 行的 `sideTaskOf`**，而 agent 协议（`session/list`）里没有任何 fork/side-task 标记——fork 产物是 agent 侧真实持久的转录文件，sweep 会**持续报告**它。行一旦被 `MAX_ENTRIES` 按 `lastUsedAt` 淘汰（side task 用完即闲置，最容易被挤掉），`_mergeOrReplace` 的 create 分支就为它新建一条**无标记**的行 → 过滤条件 `entry.sideTaskOf !== undefined` 失效，它以普通会话现形。**与某次提交无关**：机制自 5 月起就在（git blame 可证 merge/truncate/上限都是老代码），触发条件只是"行被淘汰 **且** agent 仍报告该 session"——积累到桶满才暴露，所以看起来像"最近改坏的"。修法=身份与行解耦：新增 `AcpSideTaskIndexService`（`acpSideTaskIndex.ts`）持久记 `child→parent`+quote，`history.add()` 写入、`_mergeOrReplace` 重建行时回填。**删除另有一层权威**：`removeDeleted()` 在清索引的同时把 id 记进 history payload 的 `deleted` 墓碑（schema 6），`_mergeOrReplace` / `_mergeOnLoad` 一律跳过被墓碑标记的 id——没有墓碑时，删除瞬间在途的 `session/list` 响应（`confirmDelete=false` 直接开删，最易撞上）会在删除落地后重建出一条无 `sideTaskOf` 的普通行，点开就撞已删除转录并自动关 tab。三条硬约束：(a) 索引必须在 hydrate sweep 之前加载（`AcpSessionHistoryService.initialize()` 里与 super 一起 `Promise.all`，调用方只 await 一个）；(b) **删除时清索引并记墓碑**，且内部丢弃（`_onResumeFailure`）只能走 `remove()`——`deleteOnAgent` 是 best-effort，若失败又不清索引/不记墓碑，下次 sweep 会把"已删除"的 side task 原样重建回父会话下；(c) 恢复会话的 picker（`ResumeAgentSessionAction`）自己 filter 掉 `sideTaskOf` 行——侧边任务只能从父会话的侧边任务弹层进入。**别把身份再挂回行本身**。残差：本次修复前就已被淘汰、索引尚未记录的历史行信息不可恢复（需用户从 Sessions 列表手动删除，删除会连带 `deleteOnAgent` 清 agent 侧文件）。

12. **休眠唤醒后 Rewind 报 `Unknown messageId`**：`messageIdToUuid` 是**进程内存表**；空闲回收 / 崩溃 / fingerprint 重建后走 `session/resume`，新 `Session` 的表为空且不 replay，而编辑器 timeline 仍持有旧 messageId → `rewindSession` 解析失败（新发的消息却正常）。fork 早已有磁盘兜底（#7），rewind 漏了。修=`session-anchor.ts` 新增 `resolveRewindAnchor`：live 快路径 miss 时读 `getSessionMessages` 有效链，折叠 prompt 用 attachment `uuid` + `parentUuid` 兜底；`rewindFiles`/截断/replay 用 anchorUuid，`resumeSessionAt` 用 previousUuid。三条红线：**首条消息合法**（与 fork 有意不同）、**不写回 `messageIdToUuid`**（不省 IO、混淆不变量）、**折叠 prompt 无文件 checkpoint**（只保证对话截断）。残差：压缩前锚点在冷 resume 后仍解析不到。

已知残差（本次未修，改了这块别以为是新 bug）：① ext-method **静默挂起**（既不 resolve 也不 reject）时抑制闸门会一直开着，靠 idle 回收杀掉 lease → RPC reject → `finally` 兜底，窗口分钟级（`session/load` 回放期间进程死掉同理，既有形态）；② `canRewind:false` 时 `_resetForReplay()` 已清空 timeline 且无回填——既有缺陷，与「清锚点必须挂成功」同源；③ `beginHistoryReplay()` 清 `_suppressedToolCallIds` 与越窗到达的 `restampReplayedSubagentStats` 之间有一个窄窗口，理论上仍可冒孤儿卡（FIFO 已有界）。

### 常见任务 → 改哪里

- **加 rewind/fork 到新的 agent**：能力位——fork 读 `sessionCapabilities.fork`，rewind 首版硬编 `agentId==='claude-code'`（因依赖 claude SDK 的 rewindFiles + checkpointing）。别的 agent 要支持 rewind 得确认其 fork 也提供等价原语。
- **改回退语义（保留/撤销文件）**：`RewindSessionRequest.rewindFiles` 贯穿 vendor→`acpSession.rewindTo`→`acpSessionService.rewindSession`→命令三按钮。tracker.clear 只在真回滚时。
- **改 edit-and-retry 回填**：`acpPromptReplaceInbox.ts`（替换语义）+ `PromptInput` drain effect。命令捕获文本要**趁 rewind 清空 timeline 前** `session.messages.get().find(m=>m.messageId===)`。
- **锚点对不上/按钮不显**：查 `_meta.messageId` 是否发/读；replay 路径 `readMessageId`→`_appendChunk` 是否传；vendor `applyMessageId` 是否盖到 `user_message_chunk`。
- **rewind 关闭重开回弹**：确认 `truncateTranscriptBefore` 被调（teardown 前，趁有 cwd）+ 物理截断成功（看日志 `rewind persist:`）。
- **改磁盘截断逻辑**：`truncateTranscriptBefore`/`findTranscriptFile`，注意 format 假设（见 SDK 约束 #6）+ 原子写 + best-effort 不抛。
- **改侧边任务的身份/可见性（列表里冒出来、父弹层里不显示、删了又回来）**：身份的**唯一持久真相是 `acpSideTaskIndex.ts`**，不是 history 行（行会被淘汰）；可见性判据在消费端——`SessionListBody` 与 `ResumeAgentSessionAction` 各自 filter `sideTaskOf === undefined`。删除路径必须走 `history.removeDeleted(id)`（删行 + 清索引 + 记墓碑）——只删行会把「删除」变成「下次 sweep 重建」。加新的 side task 消费端（新列表/新 picker）时记得自己过滤。
- **改侧边任务的固定参数（只读 mode / 默认模型）**：mode 是 `forkSideTask` 里写死的只读值；模型由 `acp.sideTask.models`（按 agentId，纯函数在 `services/acp/sideTaskConfig.ts`）在 fork 时解析——用**父会话 live bag** 校验（`selectOptionHasValue`，它就是 fork 即将广告的同一份 option 列表，也是 claude 合成 `[1m]` lane 行的唯一所在），合法才覆盖 history 行的 `configOptions`/`configLabels`，并把值作为 `_forkOnAgent` 的 `modelOverride` 参与 fork `_meta` 的 `modelContextWindow` 计算（否则 fork 首轮按父模型算窗口，load 前的那段是错的）；非法值（不在候选 / 该 agent 无 model option）只 warn 不弹窗、静默继承父会话。两条硬约束：(a) side task 行必须在 `_resumeSessionInner` 开 `suppressConfigDefaults`——回推的 mode/模型走 `setConfigOption` 成功路径会 `setDefault()`，不开就会把只读 mode 与固定模型写进该 agent 的**新会话默认**（`aiFix` 行同机制，改这块别漏）；(b) 值必须是 agent 的 config option value（原样保留 `[1m]` 拼写），不是编辑器 aiSettings 的 model id。

### 易踩坑速记

1. **顶层 messageId 被 zod strip**（血泪）：ACP SDK 1.1.0 `zPromptRequest` 无 messageId 字段，**必须走 `_meta.messageId`**。
2. **inclusive 语义**：`resumeSessionAt` / `forkSession({upToMessageId})` 都含给的那条 → 排除锚点 user 消息要 key 在**前驱**（`messageUuidBefore`）。
3. **resumeSessionAt 不落盘**：rewind 关闭重开回弹的真因，必须 `truncateTranscriptBefore` 物理截断磁盘才持久。
4. **replaySessionHistory 读完整磁盘**：`resumeSessionAt` 只截内存，replay 必须自己 `stopBeforeUuid` 停在锚点前，否则消息列表不变。
5. **settleActive 不要 echo userMessageId**（血泪，已回退过）：曾试在 `turn.resolve` 里回显 `userMessageId` → 打破 11 个 cancel/turn 测试的 `toEqual({stopReason})`。因 client uuid 直接 == SDK uuid，renderer 无需 echo。
6. **exactOptionalPropertyTypes**：`rewindFiles?`/`messageId?` 不能传 undefined，用 `...(x===false?{rewindFiles:false}:{})` 条件展开。
7. **tracker.clear 条件**：保留修改（rewindFiles:false）时**不清** change tracker，否则 session diff 丢掉磁盘上保留的改动。
8. **Edit 大小写翻文件名**（Windows）：用大写路径 Edit `acpSessionService.ts` 会让磁盘真名变大写触发 `TS1261`；该文件真名是小写，Edit 必用小写路径。
9. **FakeSession/stub 漏成员**：`IAcpSession` 加 `rewindTo`/`forkSupported`/`rewindSupported` 后，`ChatBody.test.tsx` / `ConfigOptionsBar.test.tsx` / `PromptInput.test.tsx` / `AcpSessionEditor.test.tsx` 的本地 stub 要同步补。
10. **命令三按钮读 `result.choice` 非 `confirmed`**：有文件改动走三按钮（primary=撤销/secondary=保留/cancel），测试 dialog mock 要带 `choice` 字段。
11. **accessor 首个 await 后失效**：命令 async run 里 await 前先同步取完所有 service（见 `docs/development/commands-and-context-keys.md`）。
12. **side task 的 rewind 三红线**：① arm 的锚点只能来自 history 行（`sendPrompt` 的 write-once pin），别用 rewind 目标硬 pin；② 锚点判序必须在 `_resetForReplay()` **之前**读 timeline（reset 之后一律 `-1`，死锚点会静默复活）；③ 清死锚点必须挂在 agent 确认截断成功之后（`canRewind !== false`，失败路径转录没截断，提前清 = 下次重开把子会话自己的轮次全抑掉）。
13. **斜杠命令清空顺序**：`PromptInput.submit` 必须先清空输入框/触发 action，再根据返回值决定是否恢复。反过来「先执行后清空」会把 Rewind 通过 `AcpPromptReplaceInbox` 写回的内容立刻抹掉。
14. **显式 tip 必须传 `fromTip`**：任何「从末尾分叉」按钮（如 `ForkTipFooter`）都要传 `{fromTip:true}`；只给 `sessionId` 会走无锚点分支弹选择器。
15. **history-only 行的 Fork 与 Rewind 不对称**：Fork 可直接从 tip 读持久化 transcript；Rewind 要 live 会话做 dry-run/确认/timeline 重置，必须先在编辑器打开。
16. **rewind 锚点磁盘兜底三红线**：首条消息合法（不要复用 fork 的拒绝语义）；不要写回 `messageIdToUuid`；折叠 prompt 的 `rewindFiles` 通常 `canRewind:false`，只保证对话截断——别把文件回滚改到父轮。
17. **压缩锚点迟到/重复通知幂等**：claude `compact_boundary` 可能晚于终态到达，同 id 的 anchor-only success 只能补 anchor——不可重置 `startedAt`/`durationMs`、不可重复记 compaction 统计。codex 锚点来自合成工具调用 id，`_absorbCompactionToolCall` 完成时一并落 `forkAnchor`。
18. **`forkAfterCompaction` 与 `rewindTo` 互斥**：`_forkOnAgent` 只写其中一个；renderer `forkSession` 只在 `afterCompaction` 存在时传第三参（保持两参旧调用形状）。两次入口都传会被移动协议校验拒绝，vendor 侧 `forkAfterCompaction` 优先。
19. **`/fork` 选择器压缩条目只属于 fork**：rewind 模式必须忽略压缩条目（rewind 不能以压缩卡片为锚点，vendor 的 rewind 锚点解析只认 user message）。

### 测试套路

- **vendor**（`src/tests/acp-agent.test.ts`）：
  - rewind describe：dryRun 预览 / canRewind:false 短路（都在 step2 前，可不 spawn 真 Query）/ rewindFiles:false（`vi.spyOn` 隔离 teardown/createSession/replay/truncateTranscriptBefore，验证跳过 rewindFiles 仍截断）/ 运行期配置 reapply（mock `createSession` 装一个 seed 成默认值的 recreated session，断言 setModel/setPermissionMode 被调 + 最终 configOptions）/ reapply 后 `config_option_update` 通知（client mock 的 `sessionUpdate` 用 `vi.fn` 捕获再过滤）/ **冷表磁盘兜底**（空 `messageIdToUuid` + `getSessionMessages` 合成链 → 解析；另覆盖 dryRun 只预览 / live 快路径优先 / 折叠 prompt / 首条无 `resumeSessionAt` / 未知仍 -32602）。
  - `session-anchor.test.ts`：`resolveForkAnchor` 10 例 + `resolveRewindAnchor` 8 例（active / assistant API id / 首条 / folded / folded parent 不在链上 / 未找到 / raw undefined / dir）；`transcript-history.test.ts` 的 `findFoldedPromptAnchor` 与 `findFoldedPromptParent` 包装一致性。
  - fork describe：`vi.mock` 加 `forkSession`(vi.fn) + `getSessionMessages`（默认 `vi.fn(actual.getSessionMessages)` 保真实现，新测试 `mockResolvedValueOnce` 覆盖），验证 upToMessageId=前驱；另有 **非 resident（不 inject session，磁盘兜底）**、**折叠 prompt**（`vi.spyOn(agent as any,"readTranscriptEntries")` 喂带 `attachment.source_uuid` 的 attachment 行）、**解析失败/锚点为首条 → reject 且 `forkSession` 未被调**四类用例守护新语义。
  - truncate describe：**真实 tmp 文件**建在 `CLAUDE_CONFIG_DIR/projects/__rewind_trunc_test_<uuid>/`，afterEach 清理；验证删锚点及之后/首行清空/锚点不存在原样/文件不存在 no-throw。`CLAUDE_CONFIG_DIR` 已 export。
  - **本机 Windows 既有失败**：acp-agent 全量 9 条（`toDisplayPath` / `Read src\main.ts` 及 streamEvent 文件路径标题）+ permission-options / diff-patch / acp-scenarios 快照类，均为路径分隔符/快照环境问题；改动前后基线一致，与本功能无关，CI Linux 上绿。
- **renderer**：`AcpSessionService.test.ts`（rewind 发对 messageId+clear tracker、dryRun 不 cancel、rewindFiles:false 透传+不清 tracker、非 claude no-op、fork `_meta.rewindTo`+setActive、**side task 四条**：重新 arm 后基线不落时间线 / 死锚点被清且下一条 prompt 重 pin / 拒绝回退（`canRewind:false`）不动锚点 / 普通会话仍整段重放——桩的 `rewindSessionUpdates` 在 ext-method 内流式重放模拟 fork）；`agentRewindActions.test.ts`（预览+三按钮各分支+回填、无能力 no-op、fork 开 editor/foreign 提示、**选择器/first-tip/返回值/菜单与快捷键/resource 解析**）；`agentRewindPickItems.test.ts`（过滤与摘要）；`localSlashCommands.test.ts`（能力过滤/去重/精确匹配）；`PromptInput.test.tsx`（本地命令弹窗、提交拦截、失败恢复、带参数不拦截、Rewind 回填存活）；`SessionListBody.test.tsx`（history-only/live/readOnly/foreign 菜单项与派发参数）；`UserMessageItem.test.tsx`（按钮可见性+委托 arg）。stub 见坑 #9。

### 验证

```bash
# vendor
cd vendor/claude-agent-acp && npx vitest run src/tests/acp-agent.test.ts -t "rewind"   # rewind + truncate
cd vendor/claude-agent-acp && npx vitest run src/tests/acp-agent.test.ts -t "fork"      # fork point
cd vendor/claude-agent-acp && npx vitest run src/tests/session-anchor.test.ts src/tests/transcript-history.test.ts
cd vendor/claude-agent-acp && npm run typecheck && npm run check                        # 类型 + lint/format
pnpm agent:build          # ★改 vendor 后必重建 dist（esbuild，非 tsc）
# renderer
pnpm check                # lint+typecheck+test（含 docs:check），仅看错误
```

改了用户可见行为（按钮/确认框文案/回退语义）→ 同步 `docs/user/zh-CN/ai-agent/managing-sessions.md`「回退与分叉」节。

### 关键参考路径

- **vendor 核心**：`vendor/claude-agent-acp/src/acp-agent.ts`（`rewindSession`/`unstable_forkSession`/`truncateTranscriptBefore`/`messageUuidBefore`/`prompt`）、`session-anchor.ts`（`resolveForkAnchor`/`resolveRewindAnchor`）、`transcript-history.ts`（`findFoldedPromptAnchor`/`findFoldedPromptParent`）
- **renderer service**：`acpSession.ts`（`rewindTo`/能力位/`_appendChunk`）、`acpSessionService.ts`（facade）、`acpSessionModel.ts`（接口+`REWIND_SESSION_METHOD`）、`acpSessionUpdateMeta.ts`（`readMessageId`）、`acpPromptReplaceInbox.ts`
- **命令+UI**：`actions/agentRewindActions.ts`、`workbench/agents/UserMessageItem.tsx` + `ChatBody.tsx`
- **文档**：`docs/user/zh-CN/ai-agent/managing-sessions.md`
- **SDK 类型**：`vendor/claude-agent-acp/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`（`forkSession`/`resumeSessionAt`/`getSessionMessages`/`ForkSessionOptions`）
- **相关**：[CLAUDE.md](CLAUDE.md) 会话子系统（本节是其纵切）；skill `update-claude-agent-acp`（vendor fork 构建/升级流程）、`docs/user/CLAUDE.md`（用户文档）

### codex 版（与 claude 架构根本不同，已实现）

claude 靠 SDK 拼凑；**codex 走 app-server v2 JSON-RPC，原生支持 `thread/rollback` + `thread/fork`**（都自己落盘 → 无 claude 的"关闭重开回弹"，省掉 `truncateTranscriptBefore` 整块）。

| 维度 | claude | codex |
|---|---|---|
| 对话截断 | 手写物理截断磁盘 JSONL | 原生 `thread/rollback {threadId, numTurns}`（从末尾删 N 轮，自落盘，**不回滚文件**） |
| fork | SDK `forkSession({upToMessageId})` | 原生 `thread/fork`（可带 `lastTurnId` + `excludeTurns:true` 截到指定 turn；无锚点整条复制）；首 turn 锚点走 `threadRevert({beforeTurnId})`（见 `SessionFork.ts`） |
| 压缩后 fork | `resolveCompactionForkAnchor` 精确切到 compact boundary + summary 行 | `resolveCompactionForkPoint` 找含 `contextCompaction` item 的 turn → `lastTurnId`（**turn 粒度**，保留该 turn 内压缩后条目） |
| 锚点 | `_meta.messageId`（顶层被 zod strip） | 原生 `TurnStartParams.clientUserMessageId` → 存 `ThreadItem.userMessage.clientId`（更干净，天然持久） |
| 文件回滚 | SDK `rewindFiles()` 磁盘 checkpoint | **codex 无原生文件回滚** → renderer `SessionChangeTrackerService.restore` 逆向 unapply 磁盘 |

**codex 关键改动**：
- vendor `CodexAcpClient.sendPrompt` 读 `_meta.messageId`→`clientUserMessageId`（`readClientUserMessageId`）；`createUserMessageUpdates` replay 用 `item.clientId ?? item.id`。
- vendor `resolveRollbackTurns(thread, messageId)`（已 export 供测）：找 `clientId||id===messageId` 的 turn 下标 i → `numTurns = turns.length - i`。
- fork = **ACP 标准 `unstable_forkSession`**（`methods.agent.session.fork`）+ `initialize` 声明 `sessionCapabilities.fork:{}` → **renderer fork 侧零改**（facade 纯能力位驱动）。`CodexAppServerClient.threadFork/threadRollback/threadRevert` 封装 + `index.ts` 注册 handler；fork 逻辑在 `SessionFork.ts`（`resolveRewindForkPoint` / `resolveCompactionForkPoint` / `resolveForkTurnId` / AIR fork point）。
- rewind 复用**同名 ext-method** `universe-editor/rewind_session`（`AcpExtensions.ts` 加常量/类型/parser/注册；`CodexAcpServer.rewindSession`：dryRun 查锚点、非 dryRun rollback + `streamThreadHistory` 重放）。
- **文件回滚在 renderer**：`acpSession.rewindTo` 按 `!_filesRolledBackByAgent.get()`（旧 `agentId==='codex'`）分派——先 `changeTracker.restore(sid, postAnchorToolCallIds)` 再 ext-method 截断；claude（agent 自己回滚文件）仍走原一体路径。`_toolCallIdsAfterMessage`（**趁 reset 清 timeline 前**从有序 timeline 取锚点及之后的 `call.id`，即 `update.toolCallId`）。
- `SessionChangeTrackerService.restore/previewRestore(sid, toolCallIds)`：对指定 batch 逆向 `reconstructBaseline` 写回（restore 写盘+删 batch，preview 只算），返 `RewindFileImpact`。**精度=整文件快照式，只恢复本会话 agent 改过的文件**。
- `rewindSupported` = `IObservable<boolean>`，**从 initialize `_meta['universe-editor/capabilities'].rewind` 读**（旧白名单 `agentId==='claude-code'||'codex'` 已删；键定义在 `acpExtMethods.ts` 的 `ACP_CAPABILITIES_META_KEY`/`AcpUniverseCapabilities`，两个 fork 字面量通告）。`filesRolledBackByAgent` 同块读（claude=true / codex=false）→ 私有 `_filesRolledBackByAgent` observable 驱动上面的文件回滚分派。门控差异：codex 走 `restore`（**从不 clear tracker**），`rewindFiles:false` 跳过 restore。自定义 agent 声明该能力块即点亮入口。

**codex 易踩坑**：
- 改 codex vendor 后必 `cd vendor/codex-acp && node build.mjs`（**esbuild，非 tsc**；或 `pnpm agent:build` 建两个 vendor）。codex vendor 是 submodule 常在 detached HEAD（正常）。
- `AcpToolCall` 字段是 `id` **不是** `toolCallId`（但值 == `update.toolCallId`）。
- `initialize.test.ts` 快照要同步加 `fork:{}`；`AcpSessionService.test.ts` 的 `FakeAgentRegistry` 要加 codex；stub tracker 补 `restore/previewRestore`。
- codex vendor **4 个既有失败**（3 Windows 反斜杠路径快照 + 1 "should map events from dump" AbsolutePathBuf 环境问题）与本功能无关，stash 可验证 CI 绿。
