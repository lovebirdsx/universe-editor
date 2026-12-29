# 嵌入 Monaco：布局、焦点与输入管线

宿主编辑器（`apps/editor/src/renderer/workbench/editor/FileEditor.tsx:167` 的 `automaticLayout: true`）会经 `{...parentEditor.getRawOptions()}` 渗进所有**嵌入编辑器**（peek / hover / diff）。本文记录这类嵌入布局的陷阱、Peek References 预览 blank 的完整复盘，以及 0.55 升级（`editContext` / NLS）与嵌入实例的焦点桥接、键位作用域、输入事件边界。

## 症状（稳定区分）

Peek References 弹窗**左侧预览 blank**（点 CodeLens "N references" 路径复现；"Peek References" 命令路径不复现）：首个引用在**别的文件**（需异步 `readFileText`，预览挂载晚）的符号必坏，在当前文件的好。探针证据：slot（`.split-view-view`）恒 552px，而 `.preview` 容器塌到 5px；强制容器宽 552 立刻恢复。

## 根因：双向反馈死锁

- monaco 把预览放进 `<div class="preview inline">`，`referencesWidget.css` 里是 `display: inline-block`（收缩到内容）。SplitView 左格 layout 回调只调 `_preview.layout({width})`，**从不设 `.preview` 容器自身 style**（右格 tree 显式设了 style.width/height，故 tree 永远正常）。于是容器宽高全靠内部 monaco 撑开。
- 预览编辑器带 ResizeObserver **观察 `.preview` 容器**（`automaticLayout` 经 `getRawOptions` 渗进来的）→ 容器小 → observer 测小 → 压小 monaco → 容器更小，锁死 5×5。首个引用在别文件时需异步读盘（FileTextModelService），预览挂载晚，稳定输掉与 observer 的竞争。VSCode 不复现：它的 host `automaticLayout:false`（grid 布局），嵌入预览无 observer。

## 失败方向（勿重蹈）

`onDidCreateEditor` 里 `updateOptions({ automaticLayout: false })` **无效**——monaco 的 `editorConfiguration.js` 只在构造函数读一次 `automaticLayout` 并 `startObserving`，`updateOptions` 从不 `stopObserving`，且该事件在构造后才 fire。

## 正解（CSS 一刀断环）

`apps/editor/src/renderer/workbench.css:255-264`：

```css
.monaco-editor .reference-zone-widget .split-view-view > .preview.inline {
  width: 100% !important;
  height: 100% !important;
}
```

让容器填满恒定可靠的 slot，切断「容器尺寸依赖内容」这条反馈边；observer 保留但恒测 552 × 满高。护栏：`apps/editor/e2e/specs/editor/peekPreview.spec.ts`（首个引用跨文件，断言 preview 宽高**双维都不塌**）。

## 通用教训

host 编辑器加 `automaticLayout` 会经 `getRawOptions` 渗到所有嵌入编辑器（peek / hover / diff），与 `inline-block` 容器互相观察成环。给 host 加 `automaticLayout` 前，先确认每条嵌入路径的容器都有确定尺寸（或显式给容器定尺寸），否则会出现「容器尺寸依赖内容」的环。

## `editContext` 与输入事件边界（0.55 起默认 true）

- 升级由来：0.52 的输入走旧 textarea-overlay 双层渲染（textarea + view-line），中文 IME 组合文字被两层同时画 → 当前行加粗/变色。EditContext API（monaco ≥0.53、VSCode 同源）走 OS 层组合，无第二层叠加。三处 create 显式写 `editContext: true`（`apps/editor/src/renderer/workbench/editor/FileEditor.tsx:168` / `DiffEditor.tsx:109` / `panel/output/LogOutputView.tsx:122`，嵌入的 `agents/PromptMonacoEditor.tsx:329` 同）；`MergeEditor` 未显式写，但 0.55 默认 true 同样命中。版本落在 `pnpm-workspace.yaml` catalog `^0.55.0`（lock 0.55.1）。
- 【规范】**`editContext: true` 下编辑器子树内不再向普通 `addEventListener` 派发 paste 等输入事件**：Chromium 的 EditContext 接管输入管线，`native-edit-context` 及其 Monaco 祖先都不派发。键盘/剪贴板/输入类监听必须挂在 **Monaco DOM 之外的宿主元素**、且用 **capture 阶段**；挂 `ed.getContainerDomNode()` 在真实环境永不触发（回退逻辑本身正确，只是挂错元素）。落点范例见 `apps/editor/src/renderer/services/acp/cases-prompt-images.md`（paste 从 containerDomNode 挪到 PromptInput 的 drop-host div）。
- 单测在 stub textarea 上合成 `fireEvent.paste` 覆盖不到这个差异（假绿）——此类行为**必须 e2e 真事件验证**。

## 可撤销编辑：用户可见的编辑必须走 `pushEditOperations`，`applyEdits` 只用于清理

- 【规范】`ITextModel.applyEdits` **不进撤销栈**（类型注释写死 "without adding the edits to the undo stack"）。嵌入编辑器里任何用户可见、期望 `Ctrl+Z` 能撤回的文本写入（插入引用药丸、程序化插入片段、格式操作）都必须用 `model.pushEditOperations(beforeCursorState, edits, () => null)`；`applyEdits` 只留给「清理残文」这类本就不该可撤销的收尾。
- 撤销边界用 `pushStackElement()` 显式切分：独立操作前后各一次；批量操作（如一次拖入多个文件）用 `begin/endUndoGroup` 式的深度计数包住，整组只留两个边界。组是 model 状态，**组内不得 `await`**。
- **撤销/重做不会自动恢复 decoration**：被逆编辑覆盖的 range 会塌缩，redo 也不会扩回。挂在编辑区间上的 decoration 必须响应 `onDidChangeModelContent` 的 `isUndoing` / `isRedoing` / `isFlush`：undo 只挂起追踪、不改文本（Monaco 已应用逆编辑，再删一次就是双重删除）；redo 按 `e.changes` 的文本重新定位并重建。
- **相邻编辑会被压缩**：Monaco 把同一撤销元素里的相邻编辑用 `compressConsecutiveTextChanges` 合并成一个 change，redo 事件里拿到的是拼接后的整段文本（如 `@a.txt @b.txt `），不能假设一个 change 对应一次插入。`contentChanges` 按偏移降序给出，且每个 `rangeOffset` 已经是最终文本坐标（从尾向头应用），各 change 可独立处理。
- **`forceMoveMarkers` 会把编辑点上的 marker 拖过新文本**：insertion 恰好落在某条 decoration 的边界时，传 `forceMoveMarkers: true` 会撑大该 decoration 的 range，之后基于 range 文本的校验会把新旧内容一起判死。插入用默认（false）+ 合适的 stickiness，别用 force 去「保持光标」。同理，基于 range 的追踪必须在编辑**之后**按实际插入区间挂 decoration。
- **`setValue` 是核弹**：清空 undo/redo、销毁全部 decoration，并（在 prompt 里）触发宿主的非文本撤销栈重置。需要「替换整个 buffer」时才用，普通局部写入别用它。
- 真实撤销语义不在单测 stub 里（stub 无 undo 栈）：单测验证契约与挂起/重建逻辑，按键路径交给 e2e。范例见 `apps/editor/src/renderer/services/acp/cases-prompt-ref-pills.md`。

## 嵌入实例的焦点桥接：用专用 context key，绝不冒充 `editorTextFocus`

- 工作台的 `editorTextFocus` 覆盖普通文本编辑器与实时 Diff 修改侧。`fileEditorTextFocus` 对应挂载在 `FileEditorRegistry` 的正文，包括可折叠和查找的只读 Schema 查看器。`extensionTextEditorFocus` 对应扩展 API 能取得的普通文件或 Untitled 正文。对嵌入 Monaco 使用了错误的能力键时，按键会被命令认领，但命令取不到目标。
- 正解：嵌入表面用**专用 key**（ACP prompt = `acpPromptInputFocused`：`ContextKeyContribution` seed + `workbench/agents/PromptMonacoEditor.tsx` 的 `onDidFocusEditorText`/blur 桥接）。`useGlobalKeybindingHandler` 的 inTextSurface 守卫并入该 key——`editContext` 下焦点宿主不是 DOM-editable（`isEditableTarget` 判不到），并入后同时兜住 Delete/Backspace/裸字符键的保留。
- 同类症状的排查套路（「键在输入框里失效、别处正常」先查导入层）见 skill `fix-keybinding-not-firing`。

## standalone Monaco 的 `addCommand` 无编辑器作用域（跨编辑器吞键）

- 【规范】`editor.addCommand(...)` 注册在**共享的 StandaloneKeybindingService** 上、**没有编辑器作用域**——在任意 Monaco 编辑器里按该键都会触发。ACP 输入框曾用它绑 Enter 提交：打开/恢复一个 session editor 后，所有编辑器的 Enter 都被吞。`.md` 免疫是假象（`markdown.editing.onEnter` weight 300 在全局分发器先认领 Enter），`.ts` 依赖 Monaco 默认 Enter 才被劫持。
- 正解：编辑器局部键一律走**作用域化的 DOM capture keydown**（`dom = ed.getContainerDomNode()` + `addEventListener('keydown', h, true)`，与既有 ArrowUp/Tab 处理同址）；处理函数返回 false 时**不 `preventDefault`**，让原生 Enter 插入换行（fall-through，不 trigger）。
- 守护：`apps/editor/e2e/specs/agents/agentsPromptEnterLeak.spec.ts`（@p1/@regression——开 .ts 按 Enter → 开 session editor → 切回 .ts 断言 Enter 仍插换行；已验证旧代码下该 spec 正确失败）。
- 姊妹线：skill `register-monaco-command` 是反向流程（把 Monaco 命令**接进**命令面板）；「只该在本编辑器生效」的键位不要用它。

## 文本 Diff：布局偏好与实际布局分开

普通和 Swarm 文本 Diff 原位更新 Monaco 的 `renderSideBySide` 与 `useInlineViewWhenSpaceIsLimited`。两项要一起写，因为 `updateOptions()` 会保留未传入的选项；否则从强制并排切回自动会丢失窄宽回落。

Monaco 没有公开的实际布局读取 API。布局菜单打开时，只读本组 diff 根节点的 `side-by-side` 类用于「当前为…」提示，不用它驱动布局。升级 Monaco 后用 `apps/editor/e2e/specs/editor/diffEditorLayout.spec.ts` 验证这条约定。

## Diff 符号导航与实时修改侧

Diff 两个窗格已经有 Monaco 原生定义链接，不另绑鼠标。`DocumentSyncContribution` 在 `DiffEditorRegistry` 注册窗格后核对修改侧是否就是 `DiffEditorInput.peekModifiedModel()` 返回的共享模型，并补扫已挂载的窗格。镜像随模型释放，不随单个窗格卸载。`diff-original:` / `diff-modified:` 是冻结快照；`openableResource` 只是「打开文件」的目标，不能拿来解释快照的行列。

定义、引用、实现和类型定义共用 `querySymbolLocations()`。它通过文档镜像等待宿主确认当前版本，并在请求前和回包后都核对模型、版本、语言及宿主连接。实时 Diff 缺镜像时跳过查询。Peek 按需加载的预览仍可使用原有未跟踪模型路径。

工作台的符号导航走 `gotoLocationActions`。快捷键取正文焦点所在的编辑器，命令面板用活动组与最近聚焦侧恢复调用位置。正文右键菜单携带打开菜单的窗格及模型，通过 Monaco 的窗格上下文枚举原生条目，将符号项转给同 ID 的工作台命令。

### 从 VS Code 的调用链看本项目的适配

下表的上游路径相对于 VS Code 1.150 的 `src/vs/`。本项目嵌入 Monaco 0.55.1，工作台和 Monaco 各自注册命令与快捷键。

| 环节 | VS Code | 本项目 |
| --- | --- | --- |
| 动作、焦点与 F1 | `editor/browser/editorExtensions.ts` 的 `EditorAction2` 优先取聚焦的代码编辑器。焦点在命令面板时，工作台 `CodeEditorService.getActiveCodeEditor()` 可以取活动 Diff 的修改侧。 | 11 个同 ID 的工作台动作把目标交给 Monaco。按组找已挂载实例，并用模型对象确认实时修改侧。命令面板取走焦点后仍尊重最近聚焦的窗格。 |
| 键位的 `when` | `platform/keybinding/common/abstractKeybindingService.ts` 按事件目标取上下文，目标 DOM 的上级作用域提供继承值。 | `getEditorKeybindingContext()` 根据事件目标找到所属窗格，读取 Monaco 的语言能力和工作台的状态。键盘、Vim 对用户绑定的优先级判断、正文菜单的键位标签都用这套取值。 |
| 右键与速览 | `editor/contrib/contextmenu/browser/contextmenu.ts` 用窗格上下文与模型 URI 枚举菜单，由同一命令系统执行。 | 继续使用 Monaco 的菜单项、速览分组与其他贡献项。符号项通过工作台命令执行，菜单保留打开时的组、窗格和模型，过期后不会执行。 |
| 多窗口 | 工作台提供自己的 `ICodeEditorService`，负责定位和打开代码编辑器。 | Monaco 的 standalone 服务由各窗口共享。宿主在首次初始化时注入其子类，多个窗口同时记住焦点时，在活动文档内优先选文本焦点，再选组件焦点。 |
| 扩展编辑命令 | `workbench/api/browser/mainThreadDocumentsAndEditors.ts` 跟踪代码编辑器实例，扩展宿主有各自的编辑器标识。 | 当前扩展的活动文本编辑接口支持普通文件和 Untitled。Markdown 编辑和数字书签的切换键声明 `extensionTextEditorFocus`；数字书签的跳转键只排除终端焦点（`!terminalFocus`），不依赖编辑器焦点。实时修改侧可以运行符号查询，Markdown 的 Enter 则交给该窗格的 Monaco。 |
| 打开位置与历史 | `workbench/services/editor/browser/codeEditorService.ts` 识别修改侧同资源跳转，显式侧开交给目标组。 | 同模型跳转留在修改侧。显式侧开和跨文件跳转需等待实际文件实例挂载，再设置选区。后退和前进用组和编辑器输入还原 Diff。 |

Vim 的六个 `g` 系列符号手势沿用 `editor-command` 映射。普通文件和实时 Diff 在执行时将对应 ID 交给工作台。没有工作台导航回调的嵌入编辑器继续通过本地 Monaco 执行。

主窗口和辅助窗口可以各自记住一个有文本焦点的编辑器。弹出菜单时使用来源窗格所属文档的容器，Monaco 执行动作时也要从活动文档取编辑器。升级 Monaco 后，用 `diffSymbolLinks.spec.ts` 检查双窗口的菜单、光标和复制行为，以及自定义键位、速览子菜单和内联删除区还原。

实时修改侧的同模型跳转用文件模型 URI 做语言查询，但后退/前进记录的是 `diff:` 标签及来源组，避免回到普通文件标签。回放在该组的修改侧执行；首次 Diff 计算尚未完成时，先恢复保存的视图和共享光标，再应用历史选区，不再跳到首处改动。历史选区只在本次导航和挂载期间有效。

跨文件或侧开时，先捕获来源，再等目标窗格挂载并应用选区，最后一起记录两端。目标标签在中途关闭或来源在等待期间被编辑时，宿主结束这次打开并保留已有的前进记录。这个取消结果也会终止 standalone 的后续打开处理器，防止它把同 URI 侧开退回到原窗格。

### 点击链接的打开落点（openTarget）

代码编辑器的定义链接与 Markdown 文档链接支持三种点击落点：触发修饰键 + 点击（原地跳转）、叠加侧开修饰键（右侧组）、叠加 `Shift`（复用辅助窗口）。Monaco 补丁在 `clickLinkGesture.js` 解析 `openTarget: 'side' | 'newWindow'`，沿两条链路进入工作台：

- 定义链路：`goToDefinitionAtPosition.js` → `goToCommands.js` 的 `DefinitionAction` → `openCodeEditor({ options: { openTarget } })`；多个结果进入 peek 时由 `referencesController.js` 保存，用户选择结果后在 `openReference` / `_gotoReference` 继续透传同一落点，peek 的 `Alt+Enter` 通过 `openReference` 的显式落点参数走同一路径。`OpenDefinitionInNewWindowAction`（`editor.action.revealDefinitionInNewWindow`）复用同一路径，默认无快捷键。
- 文档链接：`links.js` 把 `openTarget = 'newWindow'` 放进 `openerService.open` 的 `editorOptions`；`side` 仍走 `openToSide`。

`MonacoLoader.ICodeEditorOpenInput.options` 声明 `openTarget`，`EditorOpenerContribution` 读取它：仅 `default` 落点在源模型同资源时短路交给 Monaco 移光标；显式落点绕过该短路，经 `openWithTarget` 的 `openExistingInputWithTarget` / `openUriWithTarget` 打开，来源组取自打开处理器传入的 `source`（`getMountedEditorGroupId`）而不是全局活动组。`HistoryContribution` 对带 `openTarget` 的请求不再按同文件 Diff 光标跳转处理。悬停提示由 `getNavigationGestureHint` / `getNavigationGestureHintFromOptions` 按当前 `editor.multiCursorModifier` 生成，仅追加到可交由编辑器打开的本地链接（外部 scheme 保持原提示）；补丁新增文案的中文放在 `monacoNlsBootstrap.ts` 的 `PATCHED_MESSAGES_ZH_CN` 中维护，不要混进生成的 messages JSON。

回归护栏：`editorLinkClickTargets.spec.ts`（真实 tsserver 的定义链接）、`editorDocumentLinkClickTargets.spec.ts`（Markdown 源码文档链接与外部链接对照），以及 `EditorOpenerContribution.test.ts`。

## peek 引用树的裸键方向导航（`h/j/k/l`）

- 实现点在 `apps/editor/src/renderer/contributions/PeekNavigationContribution.ts` 的 window capture 分支：本地 `bareNavigationDirection()` 只认**不带任何修饰键**的 `h/j/k/l`（`e.key` 小写化，CapsLock 的 `J` 仍算；`Shift/Alt/Meta/Ctrl` 一律放行）。作用域是 `.ref-tree` 焦点 + `lastFocusedList.getHTMLElement().contains(activeElement)`（`IListService.lastFocusedList` 是 renderer 全局的，分屏 / 辅助窗口下可能指向别的树），并跳过可编辑焦点（`isEditableElement`），避免裸字母劫持树内输入控件。
- `Ctrl+H/J/K/L` **不认领**：它们保持全局含义（`Ctrl+J` 切底栏、`Ctrl+K` 开始和弦、`Ctrl+H/L` 替换 / 行选择），因此 peek 树聚焦期间 `Ctrl+K` 和弦可用。和弦待定（`isKeybindingChordPending`）时 peek 不处理任何键，第二击无条件归全局 dispatcher。
- 上下调树自己的 `focusNext/focusPrevious`；左右直接调 `AbstractTree.onLeftArrow/onRightArrow`（0.55 语义：左折叠或退到父项、右展开或进首个子项），不手写折叠/父子逻辑。调用返回后同步 `setSelection(getFocus(), event)` + `reveal` 驱动预览；边界落空也吞键，与全仓列表一致。
- 必须在 window capture 用 `preventDefault + stopPropagation + stopImmediatePropagation`：全局派发器在 document capture 且**不检查 `defaultPrevented`**，不停止传播的话裸 `j/k` 会触发全局命令（例如 ACP 时间线的 j/k），Monaco 的 list typeahead 也可能再吃一次。
- 与裸方向键的差异：裸方向键由 Monaco 的 KeyboardController 在 **bubble 阶段**移动焦点，只能挂一次性 `onDidChangeFocus` 等移动落地；`focusNext` / `onLeftArrow` 是我们主动同步调用，返回时 focus 已落定，直接镜像即可，不要复用 pending 监听。
- 与 Vim 模式开关无关：`ctrlNavigationRegistry` 的 window 监听可能先执行，但树聚焦时宿主编辑器 `textFocused=false`，`vimEditorController` 让行，裸键仍落到这里。代价是树内 `h/j/k/l` 不再触发 Monaco 的 list typeahead；`Esc` 仍是关闭整个 peek，而不是把焦点移回编辑区。

## 0.55 升级踩坑（命名空间顶层化 / NLS 索引制）

**命名空间顶层化**：0.55 把 `monaco.languages.{json,typescript,css,html}` 移到顶层 `monaco.{json,typescript,css,html}`。除 `MonacoLoader.ts` 外，两个 mock 桩必须同步——`apps/editor/test-stubs/monaco-editor.ts` 与 `overrideServicesInit.test.ts` 的 `vi.mock`；桩不跟着提，全 renderer 测试在 setup 阶段就崩（`_monaco.json` undefined）。

**NLS：string-key → 索引制，改用英文桥接**：

- 0.55 ESM 是 prebuilt：`localize('key', "EN")` 全变成 `localize(786, "EN")`，经 `lookupMessage` 查 `globalThis._VSCODE_NLS_MESSAGES[index]`。旧机制（patch nls.js 让 string-key 查 `__MONACO_NLS__[key]` + `zh-cn.json` 是 key→中文）**整套失效**，monaco 内置 UI（查找框/右键/peek）回退英文。
- 方案（零新依赖）：`__MONACO_NLS__` 改**英文→中文**表；patch `lookupMessage`（正则锚 `function lookupMessage(index, fallback)`，native 索引优先、英文表兜底），实现 `apps/editor/src/renderer/workbench/editor/monaco/monacoNlsPatch.ts`。
- 数据流：monaco 索引→英文（inline fallback）⋈ vscode 源码 key→英文 ⋈ 现有 `zh-cn.json` key→中文 ⇒ 英文→中文。build 脚本 `apps/editor/scripts/build-monaco-nls.mjs` 扫 vscode 源码树（`VSCODE_SRC_ROOT`，需源码树而非构建产物）生成 `apps/editor/src/renderer/vendor/monaco-nls/zh-cn.messages.json`（英文→中文、入库，bootstrap 读它）；源字典 `zh-cn.json`（key→中文）仅供 build 桥接。命中率 ~80.5%（1150/1428），未命中多为版本文案微调或本不该译的修饰键名。
- 本地化遗漏的通用排查（裸文本/中文 defaultMessage/zh-CN 缺 key）见 skill `fix-nls-gaps`；本条是它没覆盖的**机制侧**。

**测试桩注（疑似已不可再现，未复核）**：升级当时 `DiffEditor` 测试 stderr 有 `getModifiedEditor().getPosition is not a function`——桩缺方法的被吞清理错误，不致 fail。DiffEditor 各测试已自带 mock 且 `test-stubs/monaco-editor.ts` 已补 `getPosition`，本轮未复核是否仍可复现；遇到时按「桩缺方法」处理即可。

## 相关

- `apps/editor/src/renderer/services/acp/cases-prompt-images.md` —— 图片输入三入口、paste 监听的宿主+capture 落点。
- `apps/editor/src/renderer/services/acp/cases-prompt-input-monaco.md` —— prompt 输入框的 Monaco 集成与局部键位分发。
- `apps/editor/e2e/specs/editor/peekPreview.spec.ts`（布局护栏）、`agents/agentsPromptEnterLeak.spec.ts`（addCommand 全局泄漏护栏）。
