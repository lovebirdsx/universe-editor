# 设置

这一页教你在图形界面或 JSON 文件里修改编辑器设置，理解「用户设置」和「工作区设置」的区别，并管理设置文件所在的配置目录。

## 目录

- [两种修改方式](#两种修改方式)
- [打开设置](#打开设置)
- [图形界面设置编辑器](#图形界面设置编辑器)
- [用户设置 vs 工作区设置](#用户设置-vs-工作区设置)
- [AI 与 Agent 配置的分层](#ai-与-agent-配置的分层)
- [直接编辑 JSON](#直接编辑-json)
- [在设置值里使用变量](#在设置值里使用变量)
- [自动保存](#自动保存)
- [保存时自动修复代码](#保存时自动修复代码)
- [从 VSCode 沿用设置](#从-vscode-沿用设置)
- [配置目录管理](#配置目录管理)
- [下一步](#下一步)
- [相关阅读](#相关阅读)
- [本页涉及的命令](#本页涉及的命令)

## 两种修改方式

编辑器的设置可以用两种方式修改，改的是同一份数据，随你顺手：

- **图形界面**：带搜索栏和分类导航，看得见每一项的说明，适合日常调整。
- **JSON 文件**：直接编辑名为 `settings.json` 的文本文件，适合批量修改或复制粘贴分享配置。

## 打开设置

有三条路都能打开设置：

1. 按 `Ctrl+,` 直接打开图形界面设置编辑器。
2. 按 `Ctrl+Shift+P` 打开[命令面板](../reference/glossary.md#命令面板)，输入「打开设置」。
3. 从菜单栏「文件 → 首选项」里选择对应条目。

想直接编辑 JSON，在命令面板里搜「打开设置 (JSON)」即可。

<!-- 截图：设置图形界面，展示搜索栏+分类导航+用户/工作区标签页 -->

## 图形界面设置编辑器

设置编辑器打开后，你会看到三个常用区域：

- **顶部搜索栏**：输入关键词过滤设置项，键名和说明文字都会参与匹配，右侧会显示命中计数。除了普通关键词，还支持两个过滤器：`@modified` 只看修改过的设置；`@id:前缀` 按键名前缀精确定位（例如 `@id:editor.font`）。搜索词会被记住，切换到别的标签页再切回来也不会丢。
- **左侧分类导航**：按功能分组，点一下就跳到对应区块。每组旁边的数字是该组的设置项数；搜索时数字变为该组的命中数，没有命中的组会隐藏。
- **设置列表**：每项设置显示「分类： 名称」标题和说明文字（完整键名悬停可见）。改过的项左侧有一条蓝色竖线；鼠标悬停行尾会出现齿轮菜单，可以**重置设置**、**复制设置 ID**、**复制设置为 JSON**。当同一项在另一个层级也有值时，行内会提示「也在用户/工作区设置中修改」。

> 提示：把控件的值改回默认值时，编辑器会自动把该键从 settings.json 里**删除**（而不是写入一份和默认值相同的配置）。想恢复默认，用齿轮菜单的「重置设置」也一样。

## 用户设置 vs 工作区设置

同一个设置项可以有两个层级的值。理解它们的优先级，能避免「我明明改了怎么没生效」的困惑：

| 层级 | 生效范围 | 存放位置 | 优先级 |
| --- | --- | --- | --- |
| 用户设置 | 你打开的所有[工作区](../reference/glossary.md#工作区--项目) | 用户配置目录 | 低 |
| 工作区设置 | 仅当前打开的文件夹 | 当前工作区内 | 高（覆盖用户设置） |

- 设置编辑器顶部有「用户」「工作区」两个标签页，切换即可分别编辑。
- **工作区设置需要先打开一个文件夹**才能编辑；没打开文件夹时，会提示「打开文件夹后才能编辑工作区设置。」
- 想直接编辑工作区的 JSON，在命令面板里搜「打开工作区设置」或「打开工作区设置 (JSON)」。
- 想撤销某个层级的自定义值，用设置行齿轮菜单的「重置设置」——它会从对应层级的 JSON 里删除该键，值回落到下一层级。

<!-- 截图：用户设置 vs 工作区设置切换标签 -->

> 提示：当同一项在两个层级都有值时，工作区设置说了算。这让你可以为某个具体项目定制专属配置，而不影响其它项目。

## AI 与 Agent 配置的分层

AI 模型设置与 Claude / Codex 的 Agent 设置不走 `settings.json`，而是各自有配置文件；它们同样可以按**工作目录**分层，这样项目能用仓库里共享的配置，个人又能在自己电脑上覆盖，而**密钥与登录始终留在你本人这里、不随仓库共享**。

**AI 模型设置**（`aiSettings.json`；界面里的标签是「全局 / 工作区 / 本机」）：

| 层 | 文件位置 | 共享 | 可放什么 |
| --- | --- | --- | --- |
| 全局 | 用户配置目录下的 `aiSettings.json` | 否 | 供应商、API 密钥、模型知识库，以及默认的模型选择与参数 |
| 工作区 | 目标目录下的 `.universe-editor/aiSettings.json` | 是，可提交 | 只含 `activeModels` 与 `modelSettings` |
| 本机 | 用户配置目录下的 `ai-workspace/<哈希>.json` | 否 | 只含 `activeModels` 与 `modelSettings` |

**Claude / Codex 的 Agent 设置**（界面里的标签是「用户 / 项目 / 本机」）：

| 层 | 界面标签 | Claude 文件 | Codex 文件 |
| --- | --- | --- | --- |
| 用户 | 用户（此主机） | `~/.claude/settings.json` | `~/.codex/config.toml` |
| 项目 | 项目（工作目录共享） | `<工作目录>/.claude/settings.json` | `<工作目录>/.codex/config.toml` |
| 本机 | 本机（仅此电脑） | `<工作目录>/.claude/settings.local.json` | `<工作目录>/.codex/config.local.toml` |

- **「工作目录」是具体项目的根**：工作区根、配置的子项目根与自动探测到的项目根都可以作为目标目录（与[子项目会话的工作目录](../ai-agent/managing-sessions.md#子项目会话工作目录)同一组来源）。没有打开工作区文件夹时，工作区/项目/本机层不可用，只能编辑全局/用户层。
- **Codex 的 `config.local.toml` 只在编辑器里、且仅在受信任工作区生效**：该文件由编辑器托管，原生 Codex CLI 不读取它；编辑器在新建或重新打开（恢复/分叉）Codex 会话时把它注入会话配置，因此对已连着的会话不热更新。**工作区未受信任（Workspace Trust）时不会读取也不会注入**；受保护键（`model_context_window`、`projects`、`sandbox_workspace_write`、`profile` 及 `profiles.*` 中的同名键等）不会从本机层注入，过大、嵌套过深或含原型污染键时非法部分会被忽略。本机层可以保存 `model_provider` / `[model_providers.*]` 及其凭据，用于在本机层选择网关供应商。文件开头的双语注释也说明了这一点。
- **生效优先级**：两层都遵循「更高层覆盖更低层」。AI 的 `activeModels` 按功能取 **本机 → 工作区 → 全局**；`modelSettings` 按参数键 **全局 → 工作区 → 本机** 合并。Agent 则按 **本机 → 项目 → 用户** 合并，细节见[Agent 设置的工作目录分层](../ai-agent/models-and-cost.md#agent-设置的工作目录分层)。
- **密钥不进共享层**：AI 的供应商、API 密钥与模型知识库始终只存在于全局 `aiSettings.json`，工作区/本机层里出现这些字段会被忽略。Agent 的登录态（Claude OAuth / Codex `auth.json`）仍保存在用户级；认证页的 Provider 凭据可写入用户层或工作目录的**本机层**（本机层文件不进仓库），**共享项目层不能保存凭据**：编辑器写入 Claude 的项目层时会剥离认证环境变量，写入 Codex 的项目层时会递归剥离凭据键并提示，高级面板在项目层不能新增凭据键、已有凭据值只读但可删除；认证页的 Provider 选择器在项目层只读。不要把密钥手写进项目层或工作区层文件——工作区层可以放心提交到版本库。
- **清除层覆盖**：在界面里把文本清空、下拉选回默认，或点「清除该层覆盖」，会从当前层文件删除对应键，值回落到更低层；也可以直接编辑/删除该层文件里的键或整个文件。
- **自动批准规则也写入设置层**：在 Agent 权限卡选择「始终允许」时，编辑器把规则写进 `acp.permissions.autoApprove`——已打开工作区时只把新规则追加到**项目层**自己的列表（写入工作区设置 `<工作区>/.universe-editor/settings.json`），不会把用户层已有的批准复制进仓库；没有打开工作区时写入用户设置。该键按层覆盖而非合并：项目层一旦有列表，就会完全取代用户层列表，用户级批准在该工作区不再生效。可在设置编辑器对应标签页重置该键，或直接编辑文件删除。详情见[第一次 Agent 会话](../ai-agent/first-session.md#agent-向你提问或请求授权)。

> **远程工作区**：Agent 的三层都在远端主机——用户层是远端主机的 `~/.claude` / `~/.codex`，项目/本机层在远端主机的工作目录里；AI 的工作区层在远端主机的工作目录里，而其全局 `aiSettings.json` 与「本机」个人层仍保存在本机配置目录。详见[远程下的 AI 会话](../remote/overview.md#远程下的-ai-会话)。

更多细节见[按工作目录分层的 AI 配置](./ai-providers.md#按工作目录分层的配置)与 [Agent 设置的工作目录分层](../ai-agent/models-and-cost.md#agent-设置的工作目录分层)。

## 直接编辑 JSON

在命令面板里运行「打开设置 (JSON)」，会打开你的用户设置文件 `settings.json`。首次打开时，编辑器会自动写入一段带注释的模板，照着注释填就行。

它是纯文本的键值结构，例如：

```json
{
  "workbench.colorTheme": "Universe Dark",
  "workbench.language": "zh-CN"
}
```

**保存即生效，无需重启**（切换界面语言是例外，详见[主题与语言](./themes-and-language.md)）。

> 提示：界面语言其实也是一个普通的设置值（键名 `workbench.language`）。凡是能在图形界面里调的项，都能在这个 JSON 文件里找到对应的键。

## 在设置值里使用变量

部分设置值支持 `${...}` 形式的变量，编辑器会在真正使用这个值时，把变量替换成当前上下文里的实际内容。这样你就能写一份「跟着工作区和当前文件走」的配置，而不必写死绝对路径。

目前**新建集成终端的默认工作目录**（`terminal.integrated.cwd`）支持变量。例如：

```json
{
  "terminal.integrated.cwd": "${workspaceFolder}/scripts"
}
```

新建终端时，`${workspaceFolder}` 会被替换成当前打开的文件夹路径，终端就落在该文件夹下的 `scripts` 目录里。

常用变量：

| 变量 | 替换成 |
| --- | --- |
| `${workspaceFolder}` | 当前打开的[工作区](../reference/glossary.md#工作区--项目)文件夹路径 |
| `${workspaceFolderBasename}` | 工作区文件夹的名字（路径最后一段） |
| `${userHome}` | 你的用户主目录 |
| `${env:NAME}` | 名为 `NAME` 的环境变量的值（不存在则为空） |
| `${file}` | 当前活动编辑器里文件的完整路径 |
| `${fileDirname}` | 当前文件所在的目录 |
| `${fileBasename}` | 当前文件的文件名（含扩展名） |
| `${pathSeparator}` | 当前系统的路径分隔符（Windows 为 `\`，其它为 `/`） |

关于终端工作目录，还有两点值得知道：

- **相对路径会拼到工作区根下**。写 `scripts` 等同于 `${workspaceFolder}/scripts`；若没有打开文件夹，相对路径会被忽略。
- **无效目录会被安全忽略**。如果替换后得到的目录不存在（例如变量指向了一个已删除的路径），终端不会创建失败，而是回退到工作区根目录，没有工作区时再退到用户主目录。

> 提示：变量对大小写和平台是敏感的——`${env:PATH}` 在 Windows 上不区分环境变量名大小写，路径分隔符也会按当前系统给出。拿不准时，新建一个终端看看它实际落在哪个目录即可。

## 自定义终端 shell（Profiles）

新建集成终端时，编辑器会**自动检测**系统里可用的 shell，列在终端面板「+」旁的下拉菜单里。Windows 上会检测 PowerShell（pwsh 各渠道安装）、Windows PowerShell、Git Bash、命令提示符、Cygwin、MSYS2、Cmder 以及 WSL 发行版；macOS / Linux 则读取 `/etc/shells`。

想增删改这些条目，按平台编辑对应的 profiles 设置（`windows` / `osx` / `linux` 三选一）：

```json
{
  "terminal.integrated.profiles.windows": {
    // 把某个自动检测到的 profile 从菜单里删掉
    "Git Bash": null,
    // 只改某个 profile 的参数（路径沿用检测结果）
    "PowerShell": { "args": ["-NoProfile"] },
    // 新增自己的 shell
    "My Shell": { "path": "C:\\tools\\nushell\\nu.exe", "args": ["-l"] }
  },
  // 默认用哪个 profile 新建终端（留空时 Windows 用 PowerShell，macOS/Linux 用登录 shell）
  "terminal.integrated.defaultProfile.windows": "My Shell"
}
```

- `path` 可以写成数组——作为回退链，第一个真实存在的路径生效；也可以只写 shell 名（如 `"pwsh"`），编辑器会在 `PATH` 里查找。
- 每个 profile 还支持 `args`（启动参数数组）与 `env`（附加环境变量）。
- Windows 上不想让 WSL 发行版出现在菜单里，把 `terminal.integrated.useWslProfiles` 设为 `false`。

### 聚焦终端时切英文（Windows）

`terminal.integrated.autoSwitchInputMethodOnFocus`（默认 `false`）控制**每次聚焦终端或从终端 Normal 返回 Insert** 时是否把系统输入法切到英文一次。它覆盖面板终端与编辑器内终端，包括从其它界面点进终端、以及 Alt+Tab 回来后重新聚焦。

- 只切一次、**不锁定**：切换后仍可用 `Win+Space` / `Alt+Shift` / `Shift` 手动切回中文，编辑器不会拉回，方便在 shell 里输入中文。
- **离开时按需恢复**：离开终端（失焦、切换窗口、关闭终端）时，如果期间没有手动切换过输入法，会恢复到进入终端前的输入法；期间手动切换过则保留你的选择，不再覆盖（仅靠 `Shift` 切换中英且未安装英文键盘布局时，若切走后又切回英文，无法识别这次手动切换）。
- 从 Normal 按 `i` / `a` / `q` 回到 Insert 时同样会再切一次英文（不锁定）；关闭本项则回到 Normal 前的输入法。
- 终端搜索框（`/`、`?`）聚焦时保持原生输入法，关闭搜索返回终端后会再切一次英文。
- 仅 Windows 生效；与 `vim.autoSwitchInputMethod`（终端 Normal Mode 的英文锁定）相互独立，关闭本项不影响 Normal Mode 的切英文行为。

### 打开 Quick Pick 时切英文（Windows）

`quickInput.autoSwitchInputMethod`（默认 `true`）控制筛选型 Quick Pick（命令面板、快速打开、文件/符号搜索、路径输入等）打开时是否把系统输入法切到英文。

- 只覆盖带筛选列表的 picker；重命名、提交信息等自由文本输入框保持原输入法。
- 切到英文后**不锁定**：按 `Shift` 仍可切回中文，编辑器不会拉回。
- 关闭 Quick Pick 后恢复打开前的输入法；若打开前 Vim Normal 正持有英文，则仍回到英文。
- Vim 开启时，纳入双态的筛选型 Quick Pick 有 FILTER 与 BROWSE（只读浏览）两态，起始模式由 `vim.quickPick.startMode` 决定（默认 `filter`，见下节）：FILTER 沿用上面的借用语义；BROWSE 会临时**强制英文**，即使本设置为 `false` 或之前在 FILTER 手切过中文也会切回英文（以 BROWSE 起始时打开即强制）。窗口失焦时释放英文，回焦且仍在 BROWSE 时重新切英文；回到 FILTER 只撤销强制并恢复借用策略；关闭 Quick Pick 仍按打开前的输入法恢复。详见[快捷键速查表 · Quick Pick](../reference/editor-shortcuts.md#quick-pick命令面板--筛选列表)。
- 仅 Windows 生效。

### Quick Pick 起始模式（Vim）

Vim 开启时，纳入双态的筛选型 Quick Pick（命令面板、无工作区时的最近文件、打开工作区时的文件快速打开等）默认从输入过滤的 FILTER 开始。`vim.quickPick.startMode` 控制其起始模式：

| 值 | 含义 |
| --- | --- |
| `"filter"`（默认） | 每次打开都从 FILTER 开始，与旧行为一致 |
| `"browse"` | 每次打开直接进入 BROWSE：输入框初始只读，可立即用 `j` / `k` 等浏览列表 |
| `"last"` | 跟随上一次 Quick Pick 会话最后所处的模式；仅本次运行期间的内存记忆，重启后重置，尚无记录时按 FILTER；打开时的起始模式与之后在 FILTER / BROWSE 间的切换都会更新这份记忆，关闭后保留 |

- 只影响纳入双态的筛选型 Quick Pick（自由文本输入框、quick-navigate 切换器、文件对话框、工作区符号、全局搜索等不纳入的 picker 不受影响）；双态本身由 `vim.surfaces.lists` 控制开关，没有单独开关。
- 已有 Quick Pick 打开期间修改该设置不改变当前模式，下一次打开生效。详见[快捷键速查表 · Quick Pick](../reference/editor-shortcuts.md#quick-pick命令面板--筛选列表)。

## 自动保存

编辑器支持三种保存时机，用 `files.autoSave` 配置：

| 值 | 含义 |
| --- | --- |
| `"off"` | 关闭自动保存（默认） |
| `"afterDelay"` | 停止编辑一段时间后自动保存 |
| `"onFocusChange"` | 编辑器文本失焦时自动保存 |

`afterDelay` 的等待时间由 `files.autoSaveDelay` 控制，单位毫秒，默认 `1000`，最小 `100`。例如改成停止编辑 100 毫秒后保存：

```json
{
  "files.autoSave": "afterDelay",
  "files.autoSaveDelay": 100
}
```

自动保存会在每次编辑后重新计时，只保存有未保存改动的文件。未命名缓冲区需要先「另存为」；只读文件和 diff 中的只读快照不会自动保存。

> 提示：自动保存同样会触发「保存时自动修复代码」中配置为 `"always"` 的操作；配置为 `"explicit"` 的操作只在手动保存时运行。

## 保存时自动修复代码

编辑器支持在保存文件时自动运行「代码操作」（Code Action），典型用法是让 TypeScript / JavaScript 在保存时自动整理 import 顺序、或自动修复可修复的问题。用 `editor.codeActionsOnSave` 配置，键是操作种类，值控制何时运行：

```json
{
  "editor.codeActionsOnSave": {
    // 保存时自动排序并清理未使用的 import
    "source.organizeImports": "always",
    // 保存时自动修复（如可自动修复的 lint 问题）
    "source.fixAll": "explicit"
  }
}
```

每个键的取值：

| 值 | 含义 |
| --- | --- |
| `"always"` | 每次保存都运行（含自动保存） |
| `"explicit"` 或 `true` | 仅在显式保存（`Ctrl+S`、全部保存）时运行 |
| `"never"` 或 `false` | 不运行该种类（可用于显式排除） |

- 操作种类支持层级匹配：配 `"source"` 会覆盖 `source.organizeImports`、`source.fixAll` 等所有 `source.*`。
- 配置了多个种类时，`source.fixAll` 类操作会先于其它 source 操作执行。
- 单个操作失败不会阻塞保存，也不影响其它操作。

> 提示：该功能依赖对应语言提供代码操作。内置 TypeScript 插件已支持 `source.organizeImports` 与 `source.fixAll`。

## 从 VSCode 沿用设置

如果你以前用过 VSCode，可以直接读取它的设置文件：

- 命令面板运行「打开 VS Code 设置 (JSON)」，会打开 VSCode 的设置文件。
- 若你没装过 VSCode 或该文件不存在，编辑器会给出提示。
- 沿用过来的值，会在图形界面的来源标记里显示为「VSCode 用户」或「VSCode 工作区」，方便区分。

## 配置目录管理

「配置目录」是存放你的设置文件和快捷键文件（`settings.json` 与 `keybindings.json`）的文件夹。你可以把它挪到别处，例如放进云同步盘，在多台机器间共享同一套配置。AI 的「本机」个人层文件（`ai-workspace/` 目录）也随配置目录存放。

- **设置配置目录…**：选一个文件夹作为新的配置目录，切换时可以选择是否把当前设置复制过去。
- **打开配置目录**：在系统文件管理器里打开当前配置目录，方便你直接看文件。
- **将配置目录重置为默认值**：还原到默认位置。

> 注意：如果配置目录被命令行参数或环境变量锁定了，上面三个命令都会提示无法更改。这通常出现在受管理的环境里。

## 下一步

- [键盘快捷方式](./keybindings.md)：为常用操作绑定顺手的按键。

## 相关阅读

- [主题与语言](./themes-and-language.md)
- [术语表：工作区 / 项目](../reference/glossary.md#工作区--项目)
- [命令速查表](../reference/command-reference.md)
- [管理会话 · 子项目会话](../ai-agent/managing-sessions.md#子项目会话工作目录)（`acp.projectRoots` / `acp.subProject.*`：把 Agent 的工作目录收窄到大仓的某个子工程）

## 本页涉及的命令

| 命令名（中文） | 命令 ID | 快捷键 |
| --- | --- | --- |
| 打开设置 | `workbench.action.openSettings` | `Ctrl+,` |
| 打开设置 (JSON) | `workbench.action.openSettingsJson` | 无 |
| 打开工作区设置 | `workbench.action.openWorkspaceSettings` | 无 |
| 打开工作区设置 (JSON) | `workbench.action.openWorkspaceSettingsJson` | 无 |
| 打开 VS Code 设置 (JSON) | `workbench.action.openVSCodeSettingsJson` | 无 |
| 设置配置目录… | `workbench.action.setConfigLocation` | 无 |
| 打开配置目录 | `workbench.action.openConfigLocationFolder` | 无 |
| 将配置目录重置为默认值 | `workbench.action.resetConfigLocation` | 无 |
