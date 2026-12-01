# 文件监视：UtilityProcess 隔离与 win32 崩溃复盘

在已开窗口执行「打开目录」（切换工作区）曾导致整个应用闪退。根因是 `@parcel/watcher` 的 Windows native 后端在 `unsubscribe()` 时的 use-after-free，而 watcher 当时跑在 main 进程里——native 崩溃 = **全部窗口闪退**。VSCode 的对策一样：文件监视放独立进程，崩了只重启它。

后续修复分两层：**Windows 不再执行 parcel 的 native 路径**（改用 `node:fs.watch({recursive:true})`），以及**把「事件可能缺失」变成显式 resync 协议**，让崩溃/重武装期间的漏事件可以补读。本文记录这两层、证据链与测试方式。

> e2e 视角的同一根因（`Target page ... closed`、只多 worker 才崩、`@serial` 隔离的来龙去脉与后续摘除）已成文于 [fix-ci-e2e-flake 案例库](../../.claude/skills/fix-ci-e2e-flake/references/cases.md) **案例 12 / 16 / 26 / 44**——本文不复述那套叙事，只写进程架构与崩溃证据链。

## 进程架构（为什么 main 里没有 native watcher）

| 件                     | 位置                                                                   | 职责                                                                                                                                                                                                            |
| ---------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WatcherHost`          | `packages/node-services/src/watcher/watcherHost.ts`                    | 跑在 utility process 里，按平台选后端；刻意 transport-agnostic（生产接 `process.parentPort`，集成测试接 in-memory port）                                                                                        |
| Windows 后端           | `packages/node-services/src/watcher/windowsFsWatch.ts`                 | **仅 win32**：`node:fs.watch({recursive:true})` 的小型递归订阅，不加载 `watcher.node`                                                                                                                           |
| parcel 后端            | `watcherHost.ts` 的 `createParcelBackend`                              | **仅非 win32**：`@parcel/watcher` 动态 import，按平台点名 backend                                                                                                                                               |
| utility process 入口   | `apps/editor/src/main/services/fileWatcher/watcherHostMain.ts`         | electron-vite 独立 chunk（`electron.vite.config.ts` 的 `watcherHost` input）；只桥 `parentPort` → `WatcherHost`                                                                                                 |
| `WatcherProcessClient` | `packages/node-services/src/watcher/watcherProcessClient.ts`           | app 单例（`IWatcherProcessService`）：**desired-state 重放 + 崩溃 300ms 自动重启 + 60s / 3 次熔断**（`RESTART_DELAY_MS` / `RESTART_WINDOW_MS` / `MAX_RESTARTS`）；Electron-free（transport 注入）故可 node 单测 |
| transport              | `apps/editor/src/main/services/fileWatcher/watcherUtilityTransport.ts` | 唯一 electron-coupled 的一层：`utilityProcess.fork` + pid 角色登记                                                                                                                                              |
| per-window 编排        | `.../fileWatcherMainService.ts`                                        | root/exclude dedupe、re-subscribe 合并、event debounce、out-of-workspace 的 `node:fs.watch`（无 native addon，留进程内安全）                                                                                    |

**崩溃恢复链**：utility process exit → 重启 → 按 desired state 重放订阅 → 新 host ack 后 `onDidRestart`（`fileWatcherMainService.ts:192` 透传 → ProxyChannel 桥到 renderer）→ `ExplorerTreeService` 的 `onDidRestart` 订阅重同步可见展开层，其余已缓存目录标 stale（展开时再读），补上崩溃窗口内漏掉的 fs 事件。

parcel 后端仍显式指定 darwin=fs-events / linux=inotify，避免默认后端探测 watchman；Windows 不再走 parcel。

## Windows 后端：为什么换成 `node:fs.watch`

截至本次修复，官方 latest 仍是 2.6.0。本项目使用预构建 `.node`，文本 patch 改不了二进制；其 Windows 后端在释放 Subscription 后，排队中的 APC / I/O 完成回调仍持裸指针。2026-11-30 与 12-01 的三份 dump 都落在 `watcher.node`（两份 `+0x6c32`、一份 `+0x2c243`），对象内存已被 ignore 正则字符串占用，与释放后使用吻合。进程隔离与合批只能缩小影响、减少触发，不能消除原生生命周期缺陷。

`windowsFsWatch.ts` 的边界刻意收窄：

- **只在 win32 启用**；Linux/macOS 继续 parcel（inotify / fs-events），避免用户态递归监听撞 inotify 配额。
- 创建前 stat 根：ENOENT / ENOTDIR 明确报订阅失败，不伪装成功；根丢失或有界重试耗尽报 `watch-error`。
- `rename` 按存在性转 create/delete；`change` 仅对仍存在的文件发 update。目录改名、原子保存、Unicode 与绝对路径 filename 均由路径分类处理；同批同路径先聚合，再读取最终状态。
- 复用 platform `makeExcludeMatcher`，**stat/IPC 前过滤**；ignore 变化时原位替换 matcher，保留不受新排除规则影响的在途事件，不重建句柄。
- 路径边界用 `relativePathUnder` / `getPathComparisonKey` + `normalizePlatform`，不手写大小写折叠。
- 16ms 微批、待处理路径容量 1024、stat 并发上限 16；超限转 resync，不为每条原始事件立即创建异步任务。
- **空 filename**（libuv 丢事件的一种形态）→ resync；`error` → 关闭句柄、有界指数退避重建（60 秒内最多 3 次），重建成功发 resync；根丢失或放弃重建也发 resync 和 `watch-error`。
- `close` 前置 inactive，清定时器/队列，丢弃迟到事件；host 用订阅化身（incarnation）屏蔽替换后的旧回调。
- **UNC 未验证**：ReadDirectoryChangesW 的缓冲区约束是「不超过 64KB」（不是必须 64KB）；没有可用的网络环境，未对 UNC 路径做真实验证。

## 重同步协议与跨重启订阅恢复

**协议**：`watcherProtocol.ts` 新增 `{ kind: 'resync' }` 响应，表示「事件可能缺失、缓存需补读」，不绑定具体订阅，也不伪造逐文件事件。它改变了远程 watcher 的 wire 契约，因此 `REMOTE_PROTOCOL_VERSION` 16 → 17（`remoteProtocol.ts` 头注释写明旧 daemon 的后果：旧 daemon 不会发 resync，新客户端在远端 watcher 重启后会漏掉重扫信号、留在陈旧视图）。升级后旧 daemon 握手失败，按既有自愈链重装。

**client 恢复（`watcherProcessClient.ts`）**：host 异常退出是**暂时中断**，不是订阅失败——

- 仍被需要的 subscribe 等待者跨 300ms 重启保持 pending，直到重放 ack 才结算；不再先 reject 给 main 触发永久清理。
- 重启延迟内的新 watch 合并进最新 desired，由单一协调循环 `_reconcile()` 推进，不会抢跑出第二个 transport。
- 每个 ack / 回放都核验 transport generation 与订阅版本；回放期间再次退出会丢弃旧回放，陈旧 ack 不影响新状态。
- unwatch / supersede / dispose / 熔断及时结束相应等待者；unwatch 后不重放幽灵订阅；300ms 重启与 60s / 3 次熔断策略不变。
- host 返回的**真实订阅错误**（ENOENT/ENOTDIR 等）仍 reject 并从 desired 移除，不会无限重试；不按错误字符串猜 transport exit。
- 收到 `resync` 时复用 `onDidRestart`，现有消费者无需新增通道。

**remote**：`remote-server/src/server.ts` 把服务端 watcher client 的 `onDidRestart` 转发成 `{ kind: 'resync' }`——既覆盖远端 watcher 子进程重启，也覆盖服务端 Windows 后端重武装/溢出；不新增 IPC 通道。

**消费侧**：Explorer/文件索引继续走既有 `onDidRestart` 补读链路（`ExplorerTreeService._refreshLoadedNodes`），不为 resync 合成具体文件修改事件。

## 诊断日志

- `[watcher-host] backend=windows|parcel platform=...`：utility process 启动时记录选中的后端（Windows 不应出现 parcel）。
- `[watcher] rearming root=... attempt=...` / `giving up root=...` / `batch overflow ...`：Windows 句柄 error 的有界重建、放弃与容量降级。
- `[watcher-host] resync count=N`：host 发出的 resync 次数（按时间窗合并，不逐文件打印）。
- main 的 `fileWatcher` 频道仍有 `watcher host exited (code=...)`、`restarting and replaying N subscription(s)` 与 `watcher error`，用于区分「重启恢复」与「永久失败」。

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

## 测试策略

- client 层：`FakeTransport` + fake timers 测熔断 / 重放 / ack 匹配；新增覆盖「in-flight subscribe 遇退出后最终恢复」「恢复期间新增/替换/unwatch」「回放中二次退出」「陈旧 ack」「真实 ack error 不重试」「resync 通知」（`packages/node-services/src/watcher/__tests__/watcherProcessClient.test.ts`）。
- host / Windows adapter 层：`watcherHost.test.ts` / `windowsFsWatch.test.ts` 用注入的 fake watcher 跨平台验证后端选择（win32 不 import parcel）、同 id 去重、ignore 原位更新、迟到事件屏蔽、dispose 竞态、null filename、error 有界重建、微批与容量上限、根丢失。
- per-window 编排层：stub client + 受控事件 + fake timers 测合批窗口与路径去重；不要对真实 `fs.writeFile` 断言批次数上限，CI 负载会让写入与 native 事件投递跨越多个窗口。`fileWatcherMainService.test.ts` 另有多 scope 订阅中途崩溃的恢复用例（desired 不丢、永久错误仍清理）。
- 集成层：in-memory transport 跑**真后端**，含 `simulateCrash` 端到端用例（`apps/editor/src/main/services/fileWatcher/__tests__/fileWatcherMainService.test.ts`）；testing/ 下另有 `inMemoryWatcherTransport.ts` / `stubWatcherProcessClient.ts` 供上层复用。
- remote 层：`packages/remote-server/src/__tests__/server.test.ts` 验证服务端 client 重启被转发为 `resync`、真实错误不被伪装成 resync。
- 真实进程链（fork 失败、真崩溃、退出码、PID 变化）只由 e2e 覆盖：`apps/editor/e2e/specs/explorer/explorerExternalWatch.spec.ts` 的 watcher-recovery 用例通过 `app.getAppMetrics()`（只含本 app 进程）精确定位 watcher utility PID，杀进程后断言新 PID、两个窗口的崩溃窗口写入被补读、以及快速 exclude/focus 重配置不重启 host。**禁止**按进程名做全系统扫描（会误碰用户正在运行的编辑器）。`@serial` 相关约定见 `apps/editor/e2e/CLAUDE.md` 与上述案例 12/16/26/44。
