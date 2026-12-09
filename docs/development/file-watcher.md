# 文件监视：UtilityProcess 隔离与 win32 崩溃复盘

在已开窗口执行「打开目录」（切换工作区）曾导致整个应用闪退。根因是 `@parcel/watcher` 的 Windows native 后端在 `unsubscribe()` 时的 use-after-free，而 watcher 当时跑在 main 进程里——native 崩溃 = **全部窗口闪退**。VSCode 的对策一样：文件监视放独立进程，崩了只重启它。

> e2e 视角的同一根因（`Target page ... closed`、只多 worker 才崩、`@serial` 隔离的来龙去脉与后续摘除）已成文于 [fix-ci-e2e-flake 案例库](../../.claude/skills/fix-ci-e2e-flake/references/cases.md) **案例 12 / 16 / 26 / 44**——本文不复述那套叙事，只写进程架构与崩溃证据链。

## 进程架构（为什么 main 里没有 native watcher）

| 件 | 位置 | 职责 |
|---|---|---|
| `WatcherHost` | `packages/node-services/src/watcher/watcherHost.ts` | 在独立进程中管理 Parcel 订阅，默认使用 npm 后端，也可注入后端；不依赖 Electron |
| utility process 入口 | `apps/editor/src/main/services/fileWatcher/watcherHostMain.ts` | electron-vite 的 `watcherHost` 入口；Windows x64 加载修复版 addon，再将 `parentPort` 桥接到 `WatcherHost` |
| `WatcherProcessClient` | `packages/node-services/src/watcher/watcherProcessClient.ts` | app 单例（`IWatcherProcessService`）：**desired-state 重放 + 崩溃 300ms 自动重启 + 60s / 3 次熔断**（`RESTART_DELAY_MS` / `RESTART_WINDOW_MS` / `MAX_RESTARTS`）；Electron-free（transport 注入）故可 node 单测 |
| transport | `apps/editor/src/main/services/fileWatcher/watcherUtilityTransport.ts` | 唯一 electron-coupled 的一层：`utilityProcess.fork` + pid 角色登记 |
| per-window 编排 | `.../fileWatcherMainService.ts` | root/exclude dedupe、re-subscribe 合并、event debounce、out-of-workspace 的 `node:fs.watch`（无 native addon，留进程内安全） |

**崩溃恢复链**：utility process exit → 重启 → 按 desired state 重放订阅 → `onDidRestart`（`fileWatcherMainService.ts:192` 透传 → ProxyChannel 桥到 renderer）→ `ExplorerTreeService` 的 `onDidRestart` 订阅重同步可见展开层，其余已缓存目录标 stale（展开时再读），补上崩溃窗口内漏掉的 fs 事件。

**订阅挂起与恢复**（`WatcherProcessClient`）：单条订阅遇到可恢复的路径错误时不当作永久失败——subscribe ack 的 `ENOENT` / `ENOTDIR`、运行期 `watch-error` 携带这两类错误、或事件流中出现根目录自身的 `delete`，都会保留 desired、中止该 id 的订阅（不 reject 调用方），并用 `fs.watchFile` 每 5s 轮询根目录（`watcherRecoveryPoller.ts`，判定存在且 `isDirectory()`，同时覆盖 `ENOTDIR`）。调用方 `watch()` 的 Promise 在挂起期间保持 pending；根恢复后 same-id 重订，成功后 fire `onDidRestart` 让 Explorer 重扫。挂起期间 host 再崩溃时，replay 跳过挂起 id，由轮询独立恢复；`unwatch` / `dispose` / 崩溃熔断会 reject 挂起的 Promise 并停掉轮询。挂起中的同 id 再次 `watch()`：同一目录只并入等待（不制造订阅风暴），换目录则立即尝试新目标。轮询器可通过 `WatcherProcessClientOptions.createRecoveryPoller` 注入，单测不依赖真实计时器。

## 主进程 rename 事件分类（异步有界探测）

`node:fs.watch` 对创建和删除都只报 `rename`。外部目录的递归监听和聚焦模式的根文件监听运行在主进程；如果在事件回调里逐条 `existsSync`，慢盘会阻塞所有窗口的主进程请求。这两类监听现在按以下规则分类：

- `change` 直接报告 `modified`，不等其它路径的磁盘查询；`rename` 使用异步 `access`，每窗口最多 8 个在途探测、1024 个排队路径。
- 同一路径按平台身份键合并，实际探测保留最新的路径拼写。较新的已知事件取消旧探测，新的 `rename` 则在旧探测结束后重查；监听撤销或替换后，该监听的迟到结果和回调作废。
- 队列溢出时记录告警；整轮排空后发一次 `onDidRestart`，让 Explorer 重扫漏掉的变化。低频的监听注册探测不变。

`WatcherHost` 还**显式固定 parcel backend**（`PARCEL_BACKEND`：win32=windows / darwin=fs-events / linux=inotify）：默认 backend 在 Windows 上会先 shell 出 `watchman` 探测（每次重订阅都打印一句 `'watchman' is not recognized`）再回落，点名 backend 直接跳过。

## 崩溃证据链（2026-07-29）

- 两份 dump（`<userData>/Crashes/`，09:53 与前一天）崩溃点**同一偏移** `watcher.node+0x2ab6e` → 确定性复现的 bug，不是随机损坏。
- 崩溃线程栈**全程在 `watcher.node` 内**（栈底 `BaseThreadInitThunk` → watcher 工作线程入口），Crashpad 注解 `ptype=browser` → 崩的是主进程，不是渲染进程。
- main 侧 `fileWatcher.log` **没有**打出 `unwatch <旧工作区>`——该日志在 `await sub.unsubscribe()` **之后**才写（`fileWatcherMainService.ts:1254`）→ 崩溃就落在 unsubscribe 调用窗口之内。
- 触发链：`openFolder` → `WorkspaceMainService` fire → renderer `ExplorerTreeService._syncWatch` → IPC → `FileWatcherMainService._subscribe` → `_teardown` →`sub.unsubscribe()`（旧订阅）→ native UAF。

minidump 的手工解析方法（node 脚本走 header → streams → ExceptionStream → ModuleList → Memory64List 栈扫描；Crashpad 注解读法；模块身份法=比 PE `SizeOfImage`）见 [error-diagnostics.md](error-diagnostics.md) 的「手工解析 minidump」。

## 2026-08-03 复发（2.6.0 仍存同族 race）与 re-subscribe 合并

升到 2.6.0 后 win32 native race **仍然存在**：发布版恢复 3 个窗口后 3 秒，watcher utility process 再崩 `0xC0000005`（`watcher.node+0x2c243`，与上次的 `+0x2ab6e` 不同偏移）。诱因是 **subscribe 风暴**——exclude 配置 hydrate 期间 `_onExcludeChange` 反复触发 `setExcludes`，每个窗口 2 秒内对同一路径做 3–4 次 same-id replace（main 侧 dedupe 只在 root + ignore 全同才跳过），host 内快速 unsubscribe→subscribe 命中该 race。这次**隔离+自愈按设计兜住了**（300ms 重启重放 3 个订阅，用户无感知）。

同日落地的缓解在 `fileWatcherMainService.ts:54-60`：re-subscribe 走 **500ms 滑动静默窗 + 2s 强制上限**（`RESUBSCRIBE_QUIET_MS` / `RESUBSCRIBE_MAX_WAIT_MS`；首次订阅立即 arm），`_subscribe` 用乐观占位目标状态防并发回退。两条只有踩过才知道的运维事实：

- **`watch()` 等 ack，`setExcludes` 是 fire-and-forget**（`ExplorerTreeService` 依赖 watch 的 ack）。测试里 `await setExcludes(...)` 会被静默窗口**吊住**——别把它当作同步点。
- `_teardown` 必须**无条件** `client.unwatch`（含 watch 失败、id 从未进 map 的路径）：desired 残留会在下一次崩溃重启时被重放成幽灵订阅（`fileWatcherMainService.ts:1245-1253`）。

## Windows x64 本地修复（2026-12-01）

正式版 0.25.0 的 `universe-editor-file-watcher` 仍会以 `0xC0000005` 退出（Electron 日志中的 `-1073741819`）。三份转储均指向 Parcel 2.6.0 的 `watcher.node`，其中两份在目录变更完成路径读到了已失效的订阅内存。`ReadDirectoryChangesW` 的缓冲和 `OVERLAPPED` 属于订阅；旧实现退订时释放订阅，跨线程调用的 `CancelIo` 不能替代等待 I/O 完成。进程隔离和 500ms 合并继续保留，但不能修复这个生命周期问题。

`packages/parcel-watcher-win32` 记录了基于 [Parcel #277](https://github.com/parcel-bundler/watcher/pull/277) 的补丁，并用 Windows I/O 完成端口串行处理开始、停止和读完成。每个在途读持有订阅引用；`CancelIoEx` 只发起取消，收到完成通知后才关闭句柄和释放缓冲。最后一次退订后，后端线程仍在进程内待命，订阅、目录句柄和未完成读归零。合批时在同一把锁下取走整批事件，避免取出和清空之间丢事件。JS wrapper、事件分类、排除规则和 IPC 不变。

- 开发与 E2E 从仓库构建目录加载；打包从 `resources/parcel-watcher/watcher.node` 加载。只在 watcher 子进程验证原生身份并打印「已加载修复版 Windows Parcel Watcher（2.6.0）」，可在 `fileWatcher.log` 核对；缺失、版本或身份不符时不回退到旧预编译件。构建及封包见 [build-tooling.md](build-tooling.md#4-electron-builder-打包)。
- 仅覆盖 Windows x64 本地桌面进程。其他平台、架构及远端守护进程仍用对应的 npm 后端，包括 Windows 远端。
- 只有上游正式版本的 Windows x64 预编译件包含等效生命周期修复，并且同一套原生回归与打包版测试通过后，才移除本地补丁和显式加载链路。

## 测试策略

- Windows 原生层：`pnpm --filter @universe-editor/parcel-watcher-win32 build` 后运行同包的 `test`；测试子进程先验证补丁身份，再检查事件、取消、快速重订阅和资源归零。缺少修复制品时测试失败。
- client 层：`FakeTransport` + fake timers 测熔断 / 重放 / ack 匹配；`FakeRecoveryPoller` 注入测挂起→恢复→重订、unwatch/dispose 清理、运行期 `watch-error` 与根 `delete` 触发挂起（`packages/node-services/src/watcher/__tests__/`）。
- per-window 编排层：stub client + 受控事件 + fake timers 测合批窗口与路径去重；不要对真实 `fs.writeFile` 断言批次数上限，CI 负载会让写入与 native 事件投递跨越多个窗口。
- rename 分类：模拟 `node:fs.watch` 回调驱动真实事件路径，验证回调不同步探测、change 取消在途 rename、慢探测不延迟无关 change、并发上限、溢出排空后重扫，以及 watcher 撤销/移除后的迟到事件被丢弃。
- 集成层：in-memory transport 跑**真 parcel**，含 `simulateCrash` 端到端用例（`apps/editor/src/main/services/fileWatcher/__tests__/fileWatcherMainService.test.ts:533-536`）；testing/ 下另有 `inMemoryWatcherTransport.ts` / `stubWatcherProcessClient.ts` 供上层复用。
- 真实进程链（fork 失败、真崩溃、退出码）只由 e2e 覆盖；`@serial` 相关约定见 `apps/editor/e2e/CLAUDE.md` 与上述案例 12/16/26/44。
