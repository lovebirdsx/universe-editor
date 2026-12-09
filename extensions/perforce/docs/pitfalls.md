# Perforce 踩坑红线（完整叙事归档）

> 本文是 `extensions/perforce/CLAUDE.md` 的配套详情档。主文件只留每条坑的一句判据；这里保留「现象 + 根因 + 修法 + 实测数据」的完整叙事，供排查与改相关逻辑前查阅。

## 目录

- [共享 FIFO 并发门被大扇出灌满 → 交互命令排队几分钟](#共享-fifo-并发门被大扇出灌满--交互命令排队几分钟本轮根因)
- [连接解析：`-p` 端口绝不从 `p4 info` 推导](#连接解析-p-端口绝不从-p4-info-推导)
- [`-Mj` 在部分命令上会退化成单个 `data` blob](#-mj-在部分命令上会退化成单个-data-blob)
- [`changes` 不带 `-l` 时描述被截断为前 31 字符](#changes-不带--l-时描述被截断为前-31-字符踩过)
- [blame 元数据绝不走 `describe -s`（巨型 CL 挂死）](#blame-元数据绝不走-describe--s巨型-cl-挂死踩过)
- [搁置发现绝不扇出 `describe -S -s`](#搁置发现绝不扇出-describe--s--s同款挂死风险)
- [`opened`/`reconcile -n` 的 `clientFile` 是 client 语法](#openedreconcile--n-的-clientfile-是-client-语法不是本地路径踩过)
- [sync 拒绝有三个形态](#sync-拒绝有三个形态只解析一个就会谎报已是最新踩过)
- [δ 的 get：七条只有契约才说得清的事](#-δ-的-get七条只有契约才说得清的事--sync--force)
- [`P4Service` 首条流式通道：`onStdoutLine`](#p4service-首条流式通道p4execoptionsonstdoutlinesync-进度条数据源)
- [`--parallel` 下 stdout 突发输出 → 状态栏数字冻结数分钟](#--parallel-下-stdout-成突发输出--状态栏数字冻结数分钟真机实测)
- [unresolved 信号只认 `fstat -Ru`](#unresolved-信号只认-fstat--ruopened-从不报真机实测)
- [巨量 stdout 会撑爆 V8 字符串上限 → 宿主崩溃](#巨量-stdout-会撑爆-v8-字符串上限--扩展宿主崩溃踩过)
- [自动文本基线必须从生产端按原始字节硬限流](#-自动文本基线必须从生产端按原始字节硬限流dirty-diff-的-getheadcontent--openchange--审阅基线)
- [p4 子进程永不退出 → 宿主无限挂起](#p4-子进程永不退出--宿主无限挂起44-分钟闩锁卡死)
- [中文/非 ASCII 路径 argv 乱码；超长 argv ENAMETOOLONG](#中文非-ascii-路径经-argv-传给-p4-会乱码超长-argv-会-enametoolong已修复-x-argfile)
- [宿主侧内建 `.p4ignore` 读取与 `p4 ignores -i` 的语义差异](#-宿主侧内建-p4ignore-读取与-p4-ignores--i-的语义差异)
- [图谱同步点：have 查询的成本是 scope 内文件数](#图谱同步点have-查询的成本是-scope-内文件数真机实测)
- [图谱同步点改记账：四个只在真机上才暴露的坑](#图谱同步点改记账四个只在真机上才暴露的坑)
- [已消失的路径不是文件 spec：裸路径查不出被删目录的子树](#-已消失的路径不是文件-spec裸路径查不出被删目录的子树真机实测)
- [跨生产者的路径身份：同一目录的两种拼写被判成两个路径](#-跨生产者的路径身份同一目录的两种拼写被判成两个路径真机实测)

---

## ⚠️ 共享 FIFO 并发门被大扇出灌满 → 交互命令排队几分钟（本轮根因）

**根因（实测）**：所有 p4 命令共用一个上限 4 的 FIFO 并发门（`ConcurrencyGate`）。用户在有 9115 条待收集改动的 workspace 点 SCM 文件行，磁盘复核把 9115 条候选切成 ~114 批 `reconcile -n` 用 `Promise.all` 一次性提交，**灌满门数分钟**；点击触发的 `p4 fstat` + `p4 print` 排在 FIFO 队尾，于是 diff 要等几分钟才打开。（这条具体的大扇出源头——待收集组的磁盘复核把全量候选切成批——**已随「待收集」组删除**；静态预留的教训仍适用于任何批量 p4 命令。）

**为什么是静态预留而非动态**：动态（比如「interactive 可以插队」）仍会让大扇出先占满所有槽，点击只能在队尾等；静态预留一个槽（background 硬顶 `max - reserve`，默认 4→3）保证任何时候都留着一个槽给 interactive，用户点击永远先于后台批次。**为什么 background 硬顶在 `max - reserve` 而非软上限**：软上限 = 没任务时后台也能用满 `max`，一旦某个 refresh 正好在点击前扇出，槽又被占满，预留失效。`reserve` 是「background 的静态天花板」，不是「background 的地板」。

**interactive 标记判据（最终清单，加新 p4 命令照此办）**：用户点击/悬停触发的读、且用户要等它才能看到东西 = interactive；扫描 / 轮询 / 批量（reconcile 复核、refresh、后台扇出）= background（默认）。**超时选用**：能断言「正常该多快」的元数据读 → `INTERACTIVE_EXEC`（30s 紧超时）；耗时随数据量线性增长的内容传输（`print`，以及巨型 CL 上 GB 级输出的 `describe -s`/`describe -S -s`）→ `INTERACTIVE_CONTENT_EXEC`（只提优先级，保留 600s 预算）。

- **interactive（已标）**：`fstat`（gutter/Timeline/openChange diff）、`print`（diff/baseline 内容，CONTENT）、`annotate` + `changes -l`（blame）、`diff -se`（timeline pending 探针）、`filelog`（Timeline 视图/切活动编辑器）、`changes -s submitted`（开图谱）、`describe -s`（点图谱节点，CONTENT）、`opened` 经 `_openedFiles`（图谱 pending 节点）、`opened` 经 `openedStateAmong` / `openedInTree`（统一 Revert 确认的 live 预检）、`where` 经 `_whereLocalPaths`（图谱/Swarm 读调用方）、`describe -S -s` 经 `describeChangeFiles`（展开 Swarm review，CONTENT）。
- **刻意不标（background 默认）**：refresh 的 `opened`/`changes -s pending`、`_fetchShelved` 的 `describe -S -s`（带 30s 紧超时）、`reconcile -n` 全扫/增量批、`deleteChangelist` 的 `describe -S -s`、`_applyCommittedChange` 的 `print`/`where`、他人占用扫描的 `opened -a`（带 20s 紧超时）、behind 灰字探针 `checkBehind` 的逐文件 `fstat`（带 20s 紧超时）——这些是 mutation、后台扇出或渲染路径被动突发，不是点击读。
- **共享 helper 的处理**：`_whereLocalPaths` 同时被 mutation（`_applyCommittedChange`）和 graph/Swarm 读调用，故默认 background、加可选 `options` 参数由调用方定优先级（读调用方显式传 `INTERACTIVE_EXEC`）；`_openedFiles` 只有图谱 pending 两个消费方（refresh 自己跑 `opened`，不经过它），故直接标 `INTERACTIVE_EXEC`。
- **以后加任何批量 p4 命令都要想**：它会不会把门灌满、把交互命令挡在队尾——批量命令一律 background，用户读一律显式标 interactive。

## ⚠️ 连接解析：`-p` 端口绝不从 `p4 info` 推导

**头号连接坑（踩过）**：`p4 info` 的 `serverAddress` 是**服务器自报的内部 bind 地址**（P4P 代理后端常是 `p4:1666` 这种不可路由地址），**不是**客户端拨号用的 P4PORT。真正的 P4PORT 由 p4 CLI 自己按 **cwd 逐级向上查找 P4CONFIG/P4ENVIRO/env/`p4 set`** 解析。

- `connectionFor`（`clientDiscovery.ts`）**只在** `perforce.port` 显式设置时才传 `-p`（逃生阀）；否则**省略 `-p`**，让 p4 自解析 P4CONFIG。插件用 `clientRoot` 做子进程 cwd（`P4Service` 构造），p4 本就能解析出对的 port/user/client。
- `-c`（client）**必须传**：扫描兜底分支里 folder 属于 ambient 之外的 client 时，不钉 `-c` 会让 cwd 的 P4CONFIG 解析回 ambient client。`-u` 已知则传。
- **诊断法**：命令静默失败（exit 0 但 stderr `Connect to server failed; TCP connect to <addr> failed`）→ 多半是 `-p` 传了错地址。对比 `p4 <cmd>`（裸跑，走 P4CONFIG）与插件拼的 `-p ... -u ... -c ...` 即可定位。

## ⚠️ `-Mj` 在部分命令上会退化成单个 `data` blob

`-Mj`（marshalled JSON）并非对所有命令都吐结构化字段。**观察到 P4D 2024.2 上 `annotate` / `describe` 的 `-Mj` 把每行/整块塞进单个 `{"data":"..."}`**，丢掉 `lower`/`upper`/`user`/`time`/`desc` 等字段；只有 `-ztag` 才带这些。`fstat`/`opened`/`changes` 的 `-Mj` 正常。

- blame（`getBlame`）因此改用 `execTagged`（`-ztag`）跑 `annotate -c -q` + `changes -l`。**加任何"报表型/多字段"命令前，先在真服务器上 `p4 -Mj <cmd>` 验证它是否吐结构化键**；不确定就用 `-ztag`（`execTagged`）更稳。
- 另一坑：`-ztag annotate -u` 的 `time` 是**显示日期串**（`2026/04/30 05:56:38`）而非 unix 秒 → 别 `Number()*1000`。author/time 从 `changes -l`（`time` 是干净 unix 秒）取，annotate 只取 `lower` 拿 changelist。

## ⚠️ `changes` 不带 `-l` 时描述被截断为前 31 字符（踩过）

`p4 changes` 默认只报描述的**前 31 个字符**（`-L` → 250，`-l` → 全文，Perforce 命令参考明说）。refresh 的 pending 查询曾漏 `-l`，于是 SCM 分组标题只显示 31 字符前缀，changelist 的多行描述（`首行 + 空行 + 详情`）整体不可达——悬停 tooltip 与标题是同一段文本，一起被砍。

- **凡是要读 `desc` 的查询一律带 `-l`**：图谱 `changes -s submitted -l`、blame `changes -l <file>` 都带了，只有 refresh 的 `changes -s pending` 漏过。不读 `desc` 的查询（sync 回读的 `changes -s submitted -m 1 <spec>`，只取 `change`）不必带，带了只是白传文本。
- 截断在**服务器侧**发生，`-Mj` / `-ztag` 都逃不掉。`-ztag` 下多行 desc 的续行还带一个前导 tab（`parseZtagAsMarshal` 原样保留，`pre-line` 渲染时塌成一个空格）。
- 标题只取首行（`descriptionFirstLine`），全文进 tooltip（`fullDescription`，空描述返回 `undefined` 而不是空串——空 `data-tooltip` 会让气泡**完全不弹**，连回退的标题都没了）。
- 回归护栏：`clientChangelistTooltip.test.ts`（断言 refresh 的 argv 含 `-l`）、`changelist.test.ts`（`fullDescription` 规范化）、e2e `perforceChangelist.spec.ts` 的 group-header tooltip journey。

## ⚠️ blame 元数据绝不走 `describe -s`（巨型 CL 挂死，踩过）

`describe -s <cl>` 即使不带 diff 也列出该 CL 的**全部文件**（`depotFile0..N`）。对巨型 branch CL（initial branch，几十万文件）输出是 GB 级、命令永不返回（实测 >3min）——`getBlame` 曾按 unique CL 串行 `describe -s` 补 summary，blame 因此永远不显示。修法：元数据（user/time/desc 第一行）改从**一次** `p4 -ztag changes -l <file>` 取（单文件历史，亚秒级），解析复用图谱的 `parseChangesList`，缓存走 `P4CacheNs.changesSubmitted`（key `blame:<file>`）。回归护栏 `clientBlame.test.ts`（describe 挂起时 getBlame 仍须返回 + 断言零 describe 调用）。同理，任何新功能需要"CL 的元数据"时都用 `changes`/`change -o`，**不要** `describe`。

## ⚠️ 搁置发现绝不扇出 `describe -S -s`（同款挂死风险）

搁置组（`shelved:<n>`）需要每个 CL 的搁置文件列表，只能靠 `describe -S -s <cl>`——**但绝不能对每个 pending CL 都跑一遍**。`_fetchShelved` 曾如此（注释写了"只查有搁置的"，`parsePendingRecord` 却把标记字段丢了 → 实际全量扇出），在大 depot 上 O(pending CL 数) 条串行 GB 级命令，正是收集操作 spinner 长时间转圈的头号挂死源。

**实测事实（P4D 2024.2，真服务器验证）**：

| 探测 | 结果 |
|---|---|
| `p4 -ztag changes -l -s pending -c <client>` | 记录带**裸键** `... shelved `（无值）；**只有该 CL 真有搁置时才出现**，否则整个键缺席 → 存在性即信号 |
| `p4 -Mj changes ...` | 在该服务器上塌成 `{"data":...}` blob（故走 `execRecords` 自动回退 `-ztag`） |
| `p4 changes -s shelved -c <client>` | **不过滤**——同一个 CL 仍以 `*pending*` 返回，不能当权威索引用（曾按此设计，已被验证推翻） |

**现行实现**：`PendingChangelist.shelved: boolean`（`changelist.ts`）由 `parsePendingRecord` 按 `record['shelved'] !== undefined` 填充（`openedParser.ts`）→ `_fetchShelved(ids)` 只收 `pending.filter(c => c.shelved)` 的 id，**零额外往返**；余下 O(有搁置的 CL 数，通常 0–2) 条 describe 用 `Promise.all` 并行提交（由 `ConcurrencyGate` 排队），每条带 `SHELVED_DESCRIBE_TIMEOUT_MS`（30s）紧超时作硬顶。单条失败记日志跳过，**绝不回退成逐 CL 扇出**。

## ⚠️ `opened`/`reconcile -n` 的 `clientFile` 是 client 语法，不是本地路径（踩过）

**头号数据坑**：`p4 opened` 和 `p4 reconcile -n` 的 `-Mj` 输出里 `clientFile` 字段是 **client 语法**（`//客户端名/相对路径`），**不是本地文件系统路径**——**只有 `fstat` 的 `clientFile` 才是本地路径**（[Perforce filespecs 文档](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/filespecs.html)）。曾经 `openedParser.ts`/`reconcileParser.ts` 注释误写「Local filesystem path」并直接当本地路径用，引出两个连锁 bug：

- **改动显示成整文件删除**：`client.ts` `openChange()` 里 `readFile('//客户端名/...')` 在 Windows 被当 UNC 主机访问 → 失败 → `modified=''` → diff 右侧空 → 看起来像删了整个文件（不是真删除，是读不到工作区内容）。
- **`//` URI 报错**：同一 client 语法路径喂进编辑器打开源文件，`file://` URI 的 `//` 变成非法 authority/双斜杠 → `_validateUri` 抛 `path cannot begin with two slash characters`。
- **附带**：文件监视增量 reconcile 里 `norm(本地路径)` vs `norm(client语法)` 比不上，去重/清理静默失效。

**修法**：纯函数 `pathUtil.ts` `clientToLocalPath(clientFile, clientRoot)`——client 语法**天然以 client root 为根**，故只需前缀替换（去掉 `//客户端名/` 拼到 `clientRoot`），**无需 `p4 where` 往返**；已是本地路径（非 `//` 开头）原样返回，可无条件套用。`parseOpened`/`parseReconcile` 加可选 `clientRoot` 参数（`client.ts` 传 `this.root`；测试省略则保持 verbatim）。`getOpenedForGraph` 因此也顺带修好（`f.clientFile` 现在是本地路径，`where` 只兜底缺失项）。

- **⚠️ `opened -a` 是这条坑的镜像（他人占用扫描踩点）**：`-a` 输出的 `clientFile` 是**别人 client** 的 client 语法（`//otherclient/Source/...`），用自己的 clientRoot 翻译会拼出本地不存在的假路径——「他人占用」灰字的本地路径**必须从 `depotFile` 走 `_whereLocalPaths` 反查**（`runOpenedByOthersScan` 里 `parseOpened` 刻意**不传** `this.root`，且别人 client 的语法路径绝不回传给任何 p4 命令）。真机输出形态见 `e2e/fixtures/PROBE-FINDINGS.md` §4。
- **fake-p4 也要对齐**：`fake-p4.mjs` 原来 `opened`/`reconcile` emit 本地路径 → 掩盖了这个 bug。现在 `clientSyntaxOf()` emit client 语法（`//client/rel`），并补了 `fstat`/`print`（baseline diff 需要）+ `toDepotFile()`（吃本地/depot/client 三种语法）。
- **回归护栏**：这条 phantom delete `@regression` 已迁进 `e2e/specs/perforceWorkingTreeHint.spec.ts`——盘上改过的未签出文件 → Explorer 出 `RM` 徽标 → `perforce.openChange` 打开 diff → 断言 modified 侧 == 真实盘上内容（不是空）。改坏 `clientToLocalPath` 会红。单测见 `pathUtil.test.ts`/`openedParser.test.ts`/`reconcileParser.test.ts`。

## ⚠️ sync 拒绝有三个形态，只解析一个就会谎报「已是最新」（踩过）

`p4 sync` 拒绝更新文件时，形态**取决于 client 的 `Options` 与拒绝原因**，三者结构/语义都不同，**必须都解析**（前两种真机实测见 PROBE-FINDINGS §13，第三种 2026-09-09 在 `allwrite noclobber` client 的 `--parallel` run 里抓到）：

| | `allwrite noclobber`（游戏项目常见） | `noallwrite` clobber | `can't overwrite existing file`（孤儿文件占位） |
|---|---|---|---|
| 文案 | `can't update modified file` | `Can't clobber writable file` | `can't overwrite existing file <local>` |
| 通道 | **stdout** | **stderr** | **stdout** |
| exit | **0** | **1** | **0** |
| 范围 | **只跳过该文件**，其余照常更新 | **中断整次 run** | **只跳过该文件**，其余照常更新 |
| 语义 | 本地有**已修改的**未收集内容 | 可写文件被覆盖 | 本地有**未被 p4 跟踪的孤儿文件**占位（`p4 have` 无记录、`fstat headAction add`） |
| `-ztag` | 行**照样在 raw stdout**，只是没有结构化记录（无 `... key value` 前缀，被 `parseZtag` 丢弃）——`previewSync` 因此能从 `result.stdout` 捞回来 | 走 stderr，不受影响 | 同第一列（raw stdout，无结构化记录） |
| `-Mj` | 塌成 `{"data":…}` blob | 同上 | 同上 |

- **曾经的 bug**：只有 clobber 被解析 → allwrite client 上 `parseSyncOutput` 四个正则全不命中（`APPLIED_LINE` 要求 ` - ` 后紧跟 `updated`/`updating`/…，实际紧跟 `can't`）→ 全零 summary → `runSync` 弹「已是最新版本」= **假成功**，用户被送走时以为落后的文件已是最新。同一根因让 `previewSync`（走 `execTagged`）拿到零记录报 `upToDate`，与 rev chip 的 `↓#head` 自相矛盾。**第三种形态是同型 bug 的复发**：`--parallel` run 里 7 行 `can't overwrite existing file` 全不被识别 → 全零 summary → 弹「Get revision returned no recognized result」。
- **现行**：`REFUSED_MODIFIED_LINE` → `SyncRunSummary.refusedModified`、`REFUSED_OVERWRITE_LINE` → `SyncRunSummary.refusedOverwrite`（两者都使 `unrecognized` 转假，**分别计数、不并桶**）。纯函数 `parseSyncRefused` 只把 **refusedModified** 行折回 `SyncPreviewFile[]`（update 行 `action: 'not updated'`），`previewSync` 并进 `files` 使三处信号一致（`total` 仍只读 records —— `totalFileCount` 已含拒绝行，别叠加）。`sync()` 顺带把 `refusedFiles`（**仅 refusedModified**）带出来供「查看差异」用，避免再跑一条可能与用户所见不一致的 p4 命令。
- **同一族的第二个词 `can't delete modified file`**：目标修订把文件删掉了，本地副本却还带着未收集的改动，于是 p4 跳过这次删除——同 stdout / exit 0 / 只跳过该文件，正则一条 `can't (?:update|delete) modified file` 收下，计数进同一个 `refusedModified`（collect/diff 补救同样适用）。**两行的差别只在 `#rev` 的含义**：update 行带的是**要拉进来的目标修订**，delete 行带的是 **HAVE 修订**（删除没有可钉的目标修订）。所以 delete 行拿单独的 `action: 'not deleted'`，凡把 `#rev` 拼成逐文件 `-f` 目标的地方都先过 `isForceGettableRefusal`——照旧钉 `#have` 会把这个文件按旧修订重新拉回来，**复活一个 depot 已删的文件**；pick 里直接不产出这一行（少一条逐文件出口，也不能复活一个已删文件）。
- **为什么孤儿文件（`refusedOverwrite`）必须独立桶、且不给 collect/diff**：`refusedModified` 的本地有「修改」——有真实内容可 diff、collect 会把改动排进合并；而 `refusedOverwrite` 的文件**不在 have 表**（多半是引擎安装残留/共享存储资产，`pathType share`），没有「修改」可言——collect 会把它**收集成 add**（把不该入库的东西塞进 CL），diff 会显示「depot 不存在 vs 孤儿文件」的噪音。唯一对症的补救是 `sync -f`（「不管磁盘现状强制写入」正对孤儿占位）或用户手动删掉孤儿文件。**并入 refusedModified 会让「收集改动」「查看差异」按钮对它出现，误导用户**。
- **分支顺序即优先级**：`refusedModified > 0` / `refusedOverwrite > 0` 都排在 `upToDate` 之前（一次多 filespec run 可同时产生拒绝与 up-to-date，报被拒绝的更有行动价值）。**「什么都没解析出来」绝不能再回落成「已是最新」**——那是最坏的答案（与成功不可区分），现在报「没有返回可识别的结果」+ 打开输出频道按钮。
- **`-f` 是逃生阀，不是默认补救**。对 refusedModified，p4 拒绝的唯一原因就是文件里有未收集的工作，而 `sync -f` 会永久销毁它（§11.2 已实测覆盖本地草稿）；对 refusedOverwrite，`-f` 是**唯一**能挪走孤儿占位的途径。所以三条硬约束缺一不可：① 它只能作为**显式按钮**出现（绝不自动重跑成 `-f`）；② 点击后弹**勾选式 per-file force 多选列表**（`pickForceGetFiles`）而非盲目全量重跑；③ 对 refusedModified，默认路径仍是先收集——按钮顺序固定为 `收集改动 → 查看差异 → 强制拉取`（收集是无损的、p4 会排合并，故领先；force 排在看过 diff 之后）。按钮集由纯函数 `refusedSyncButtons({refusedModified, refusedOverwrite, mustResolve, allowForce, forceTargets})` 拼装（`extension.ts`，带单测）：**`refusedModified > 0` 时给 collect/diff/force（orphan 计数只在 message 里呈现，refusedModified 语义优先）；纯 `refusedOverwrite > 0` 时只给 force**（不给 collect/diff，语义不符）。`allowForce` 在本次 run 已经是 `-f` 时为 false——同样的拒绝再给一次 force 只会原地打转；`forceTargets`（`refusedForceRows` 产出的行数）为 0 时也不给 force——全是 delete 拒绝时 picker 会是空的，按钮只会空转。clobber 分支同样给 force，但**不给「查看差异」**：它走 stderr/exit 1，`refusedFiles` 从 stdout 解析故为空，没有 per-file 本地路径可 diff（也无 per-file 列表可勾选，故 clobber 的 force 仍是原 scope 重跑 + `confirmForceGet(spec, scopeText)`）。
- **`-f` 的四个显式入口，两种确认形态**：① Explorer/命令面板 `perforce.sync` 的 quick pick **后四项**（label 前缀「强制拉取：」+ `labelColor: 'force'` 整行红；`#head` 只是其中一档，changelist/日期/修订号各有一档强制版）——事前，走共享的 `confirmForceGet(spec, scopeText)` 弹窗（**正文点名真实会跑的 spec 与 scope**，见下）后按选区 scope 全量 `-f`；② 上述 refusal 补救（事后，per-file picker）；③ **图谱行右键 "强制拉取（覆盖本地文件）"**（事前，同一个 `confirmForceGet`）。第 ③ 个是唯一**同时**携带两层破坏性的入口——它既是 `-f`（覆盖未收集改动）又是时间旅行（重置未签出文件），故把两层语义**合成一个弹窗**而不是叠两个 modal（Explorer 侧的 ① 现在也共用这句文案；正文用「目标版本」而非「changelist」，因为同一个 spec 位可能是 `@4521` / `@2026/08/01` / `#4` / `#head`，写死 changelist 会撒谎）。它走纯函数 `graphSyncConfirmKind`（三态，`graphSync.ts`），**`force` 压过 `graphSyncNeedsConfirm` 的全部三条豁免**（`isLatest` / `confirmed` / 单文件 scope）——`force` 刻意不进 `GraphSyncConfirmInput`，传进去即编译错误；少了这条，对最新行（`isLatest: true`）右击强制拉取会**静默**覆盖本地工作。测试双守卫：`graphSync.test.ts` 的纯函数真值表 + `PerforceGraphEditor.test.tsx` 对 payload 的 `toEqual` 精确断言（多带一个 `isLatest` 就红）；picker 那四档则由 `syncSpec.ts` 的真值表守（**档位顺序即屏幕顺序**，force 组必须在后——e2e 直接按 Enter 选第一项）。
- **`quick pick` 的单选形态没有 title 位**（`MainThreadWindow.$showQuickPick` 只透传 `placeHolder`，`title`/`okLabel` 仅多选生效），且渲染端的 `labelColor` 是**闭集**（`QuickInputPanel.labelColorClass` 只认 `modified`/`orphan`/`force`，未知 id 静默渲染默认色）。所以给单选 picker 加一档「危险项」需要三处一起动：色值注册（`universeColorIds.ts` 的 `picker.forceLabel`，被 `cssVarCoverage.test.ts` 当契约守）+ CSS 类（`QuickInput.module.css`）+ 映射分支；而**红色行的含义只能写在 label 与 placeHolder 里**（没有图例位），故 `perforce.syncPick.placeholder` 现在带一句「红色项为强制拉取，会覆盖本地文件」。
- **勾选式 per-file force（`pickForceGetFiles`）**：拒绝行本身就点名了每个被跳过的文件，对整个 scope 重跑 `-f` 会为这几个文件重传整个 scope（宽 scope 如 `//...` 在巨型游戏仓上是 GB 级），且会静默覆盖该 scope 内**所有**有未收集改动的文件——销毁面隐形扩大。故改为**只对被拒文件 force**：合并 `refusedFiles`(modified) + `refusedOverwriteFiles`(orphan) 成一个多选 picker，**默认全选**（用户逐个反选想保留的），`labelColor` 按来源着色（`'modified'`=黄 / `'orphan'`=紫），`description` 带 `depotFile#rev`，picker 的 `title` 即二次确认文案（说清勾选的本地副本将被销毁）不再叠第二层 modal。勾选结果经纯函数 `buildForceGetFilespecs`（`p4Filespec.ts`）拼成 `escapeFilespecPath(depotFile)#rev` 的 per-file filespec——**`#rev` 钉住被拒时的确切修订**，`-f` sync 不会漂到比用户刚看到的更新的 `#head`；转义在拼后缀前，路径里的字面 `#`/`%` 被编码而非被当成 rev 分隔符。`showQuickPick` 的多选形态（`canPickMany: true` + 每项 `picked: true` 预选 + `labelColor`）返回调用方传入的原数组元素（wire 只 round-trip 索引），故 picker item 上额外的 `depotFile`/`rev` 字段随对象穿透回来。确认按钮 `okLabel` 带 `{0}` 实时计数「强制拉取所选 (N)」，全不勾时禁用。行由纯函数 `refusedForceRows`（`extension.ts`，带单测）拼装，它在合并两桶前就丢掉 delete 拒绝行（见上一条）。
- **「查看差异」直调 `target.openChange`，不要绕回 `perforce.openChange` 命令**。runSync 已经持有发起这次 get 的 client；命令版会用 `resolveClient` 从路径重新解析，而它在无 root 命中时回退 active repository——那是命令路由语义，对一个我们已知归属的文件是错的。
- **同一个三形态在 δ 引擎里是 `kind:"conflict"` 记录**（`update-modified` / `delete-modified` / `overwrite-existing` → 编辑器的 `refusedFiles` / `refusedOverwriteFiles`），字段与映射见 `docs/json-contract.md` 与 `src/p4delta/CLAUDE.md`；**原生引擎没有结构化输出**，仍靠上表那两行正则。改其中一侧时另一侧不会跟着变——两侧都由各自的解析测试钉住。
- **加任何新的 sync 输出解析前**：先想「这条行走 stdout 还是 stderr、exit 几、中断还是跳过」四问，四个答案都不同就是一个新形态——再追问第五问「文件在 have 表里吗」，在/不在决定了它进 `refusedModified` 还是 `refusedOverwrite`。

## ⚠️ δ 的 get：七条只有契约才说得清的事（`--sync` 与 `--force`）

`p4delta --sync` 是普通同步，加 `--force` 则是强制修复；两档共用一条 argv 与 `mode:"sync"`，但它们的记录流与原生 stdout 都是**两套形状**。把原生那套解析套上去（或反过来）都不会报错，只会静默丢事：

- **拒绝现在有结构化记录，opened 提示仍只在 stderr**。普通同步里 p4 的三种逐文件拒绝（`update`/`delete` modified、`overwrite existing`）δ 现在发 `kind:"conflict"`（`reason`/`action`/`rev`/`stage`/`applied`/`force`，不进 `counts`/`total`，单独计入 `summary.conflicts`）；`clientFile` 是 client 语法。消费方**只读结构化记录**，并用 `summary.conflicts` 与记录条数对账——字段缺席或对不上即无结论；δ 的 stderr 文本（含范围外的拒绝）**永不参与解析**。`is opened and not being changed` 这类提示仍只由 δ 原样转写到 stderr，没有记录。
- **`class: resolve` 一条记录要喂两个计数器**。原生对「已打开、have 不在目标版本」的文件打印两行（`is opened and not being changed` + `must resolve #N`），δ 收成一条 `resolve`；只给 `keptOpen` 或只给 `mustResolve` 加一，「Resolve Conflicts」按钮与 `recordSyncPoint` 的 complete 判定会各错一半。
- **只有 `stage:"apply"` 记录或 `phase:"apply"` 进度能证明「已经动过盘」**，而它是失败分层的唯一依据：没进 apply → 同轮回退原生（一个字都没写，纯收益，但**还要原生接得住**：范围含排除项的根目标没有对应 filespec，原生跑起来必然失败，此时交回 `undefined` 只会让调用方再报一次范围错误、盖掉 δ 的真实失败——所以先问 `_nativeGetReject(options)`，接不住就如实上报 δ 的失败，且**这条未 apply 的失败不推高失败阶梯**，它不是引擎的过错）；已进 apply → **绝不重跑**（`-a` 可能已落一部分，换实现按自己的读法重跑，两个方向都可能做过头），合成 `P4ExecResult` 交 `classifySyncError` 并计入三振梯子。取消路径用「已收到的记录」扣漂移时**要额外核对 `stage === 'apply'`**：契约说 `-a` 只发 apply 段记录，但这里是唯一一个「读错会**藏起**本地改动」的读者（把预演当已落盘，就删掉了那条文件的漂移行），核对一下的代价远小于假定。**这条守卫只属于普通 get**：force 档没有 apply 阶段，`_p4deltaSyncStarted` 对它永答 false——恰好是「一个字都没写、可以放心重跑」这个唯一不能给出的答案——所以守卫显式写成 `!force && !started`：**force 的任何失败（exit 2 也一样）都如实报错、绝不自动重跑**，它在失败前可能已经覆盖了一部分文件。取消同理，force **一个漂移行都不清**（记录里看不出哪个文件已被覆盖，交给紧随的 refresh 用 have 重新对账）。
- **force 档的 `handoff` 是正常输出，不是违约**。δ 把一部分文件交回原生 p4 直接处理时发 `class:"handoff"`（`handoff:"sync"`），它们**不进 `counts`/`total`**，也拿不出逐文件的动作。所以它单独计数（`SyncRunSummary.handoff`；原生路径恒为 0），**不折进 `applied`、也不减漂移**——没有逐文件证据就不假装覆盖到了；`upToDate` / `unrecognized`（以及成功收口 `recordSyncPoint` 的 complete 判定）都额外要求 `handoff === 0`，否则「已是最新」会在真的有一批文件被改动时说出口。扫描 / 窄查那两条路径上 `handoff` 仍一律判「无结论」——它们问的是「有没有漂移」，一个没给出动作的文件答不了。
- **`--sync` 与 force 修复共用 `mode:"sync"` 与部分 class 表**，靠 summary 与**每条文件记录**的 `force` 布尔区分（契约里与 `applied` 同为「只有显式 true 才算」），所以这个布尔必须**与本次请求逐字相符**才算一条结论：普通 get 收到 `force:true` 是旧 build 的强制修复混了进来（**准入已按版本门槛拦掉 < 0.1.21 的构建**：`resolveP4deltaEngine` 采样 `--version`；这条仍是第二道防线，兜住「版本够但行为不对」的构建，不是对旧 build 的保证），force 收到 `force:false` 则是这一轮根本没按用户确认的方式跑。class 表也按档位选：普通 get 认 `add|update|delete`，force 认 `update|revert|restore|delete`——**force 的记录没有 `stage`、没有 `nativeAction`**，拿普通那套去读它只会得到「什么都没发生」。force 这一档在本地算完修复集后，按 `//depot/file#rev` 的精确规格直接交回 p4（没有预演 → apply 两段）。
- **别指望 `perforce.syncParallelThreads`**：δ 自己发 p4、自己调度，`--parallel` 不随行（同一个值只记一行日志——该设置默认就是 4，按次记会把输出通道刷满）。宽 scope 下首字节延迟也比原生久——δ 先跑一次 `p4 sync -n` 预演，然后才动手。
- **`kind:"progress"` 是提示，不是结论，而且各档的表不同**：它们只走 **stderr**（stdout 是纯 JSON Lines 记录流），`step` = 该档表里的下标 + 1、`total` = 表长。强制修复那一档是 `start`/`scan`/`analyze`/`untracked`/`digest`/`apply`/`done` 七段（`scan` 一次宽修复里占掉大半墙钟，`digest` 在没有文件需要校验时**整格跳过**，`untracked` 只在 `--delete-untracked` 时说话、同一步里可以有多条消息），且 δ 必须在 `start` 之前换表，否则 `start` 按默认表读成 1/5、与随后的 2/7 对不上。编辑器只把它当活性读数转发到状态栏（词用引擎原词、序号缺了只显示词），**绝不据它判成败或是否动过盘**——那个判断只有 `stage:"apply"` 记录与 `phase:"apply"` 进度能做（见上）。

## ⚠️ `P4Service` 首条流式通道：`P4ExecOptions.onStdoutLine`（sync 进度条数据源）

`sync` 需要逐文件推进的进度条，而 p4 每文件吐一行 stdout——这是本扩展第一条**流式**通道（`p4Service.ts` 新增 `onStdoutLine` 逐行回调，边收边回调，`carry` 存半个行跨 chunk 不拆行）。与既有「巨量 stdout」「子进程永不退出」两节**同款红线**：回调跑在异步 `data`/`close` handler 里，**必须 try/catch 吞掉用户回调的异常**（只记 `onStdoutLine callback threw` 日志），否则 uncaughtException 杀掉整个 extension host；超出 `maxOutputBytes` overflow 后停止回调（`if (overflowed) return`）。

- **单一真相**：逐行判定与最终 summary **共用** `syncParser.ts` 的 `classifySyncLine`——流式路径上缓冲 stdout 被整体跳过（正是它撑爆过旧的 256MB 上限），summary 由逐行累加构建而非从完整字符串 re-parse，两条路径仍零漂移；`syncLineFile` 从行里抠文件名显示。up-to-date 是整 run 判定（非逐行），流式版在 `onStdoutLine` 里顺手捕该行（`sawUpToDateLine`）+ 末尾 OR stderr，与 `parseSyncOutput` 的双通道判定对称。
- **缓冲跳过边界（`skipStdout` / `keepStdout`）**：流式默认跳过 stdout 累积（`skipStdout = onStdoutLine !== undefined && keepStdout !== true`）；`execRecords` 的 `recoverPartialOnTimeout` 内部 collector 与**非 recover 腿**都需要 buffered stdout 做 `-Mj` 塌陷检测 → `_execRecordsLeg` 对任何带调用方 `onStdoutLine` 的调用都强制 `keepStdout: true`（不只 recover 分支），否则塌陷检测会拿空串静默解析成空 records。
- **UI 侧 150ms 节流**（`extension.ts` 的 `PROGRESS_REPORT_INTERVAL_MS`）：p4 每文件一行，不节流就是上万条 RPC。本扩展**首次用** `window.withProgress`（`ProgressLocation.Notification`，不定形态 + `cancellable`）；取消按钮与状态栏进度条目 **统一经 `extension.ts` 的 `confirmAndCancelBusy` 二次确认**（先 `showWarningMessage`，确认后**复查 `cancellableEpoch` 未变**才 `target.cancelBusy()`——确认框是异步缺口，期间本次 run 可能已结束、后续 mutation（get 后的 collect）可能已起来，不复查就会误杀用户没看到的操作）；abort 机制仍然只有一套。**拒绝确认时 token 已经 trip 且不可撤销**：`runSync` 的 `res.cancelled` 来自 `target.sync()` 的返回值、只由 p4 子进程是否被 kill 决定，所以同步照常跑完、ledger 照常记账；通知上那个取消按钮因此需要平台层 re-arm（`NotificationService.cancelProgress` 在通知未 dismiss 时重新武装 handler），否则拒绝后按钮变哑。状态栏侧另有一条 200ms 节流（`client.ts` `_bumpSyncProgress`，镜像 `_setScanProgress`）。
- **无预扫、无总数**：sync **不做** `sync -n` 预扫计数（宽 scope 上预扫本身要走同款服务器比对、最坏近一分钟却一个字节不传——纯开销），进度条直接显示「已处理 N · 已用时」的不定形态（状态栏进度条目 `Syncing 421 · 1m 23s` + 通知条同款）。**绝不编总数**（编一个到 40% 就停的总数比没有总数更糟）。「预览将要拉取的内容」命令（`previewSync`，`sync -n` 列文件）是用户主动触发的只读预演，与此无关、保留。
- **syncProgress 生命周期**：`ClientStatus.syncProgress` 在 `_cancellable` settle 后立即 `_clearSyncProgress()`（success/failure/cancel 三路径同一时点），finally 只兜底 classify/parse 段的 throw——计数与 "Syncing" 标签同生共死，收尾 refresh（"Refreshing" 标签）期间绝不残留 sync 计数。非流式 sync（如 Explorer 单文件 `syncFiles`）从未 set 过该字段，`_clearSyncProgress` 有早退守卫不触发空 emit。

## ⚠️ `--parallel` 下 stdout 成突发输出 → 状态栏数字冻结数分钟（真机实测）

真机巨型仓库（游戏仓库、大块二进制资源）根目录拉取：`p4 sync --parallel=threads=N` 传输大文件期间**不输出任何行**，一批完成才 flush——状态栏的「已处理数」会整段冻结（几分钟到 10 分钟+），与 `-I` 进度指示互斥：`p4 help sync` 明说 *"Requesting progress indicators causes the --parallel flag to be ignored"*（`-I` 会退化成串行传输，大仓库不可接受，已否决）。

- **对策 A（已落地）**：sync 期间状态栏叠加**文件监视器磁盘写入计数**（`SyncProgress.diskWrites`）：挂起分支里对每个 watcher 事件计数并复用 `_bumpSyncProgress` 的 200ms 节流。它是**下限近似值**——renderer 每批截断 5000 事件（`MainThreadFileEvents.MAX_EVENTS_PER_BATCH`）+ `files.watcherExclude`，真实写入数恒 ≥ 计数；与 p4 计数**不同源**，UI 上两个数字分开呈现（`Syncing 421 · disk +567 · 3m20s`），tooltip 说明近似语义。计数在 scope guard 之前（语义是「工作区正在被写」，不是「有漂移」），重置在挂起 arm（深度 0→1）时、**不在** `_clearSyncProgress`（那里清零会让最后一次渲染归零）。
- **对策 B（已落地）**：sync 生命周期**挂起外部漂移处理**（`_beginExternalSuspend`/`_endExternalSuspend`，`_externalSuspendCount` 计数非布尔——`_busyOps` 是栈、runSync 可被状态栏/Explorer/graph/timeline 并发触发）。5s 自变更窗口（`SELF_MUTATION_SUPPRESS_MS`）对整仓 sync 必然过期，其后续写入全被当外部漂移 → reconcile 窄查询洪流与 sync 竞争 background 并发槽。挂起期事件只计数、绝不进 `_externalChangePending`；`_flushExternalChanges` 顶部挂起分支保留队列**不重排定时器**；释放时重新 arm 尾巴窗口（`SYNC_TAIL_SUPPRESS_MS`，晚到的 RPC 事件回流）并补跑一次 sync 前入队的窄查询。
- **对策 C（已落地）**：**读 p4 进程自己的 OS IO 计数器，状态栏显示读写合计速率**（`processIo.ts` + `SyncProgress.ioReadBytes`/`ioWriteBytes`/`ioOtherBytes`）。真机观察确认了对策 A 填不了的正是最需要填的那段：sync 早期 p4 在服务端比对文件列表 / 把内容先收进临时区，**一个工作区文件都还没写**，所以 `done` 与 `disk +N` 同时冻结在 0——对策 A 的计数只覆盖「已经开始落盘」之后。进程计数器则从第一次服务器往返就在涨，用 `p4Service.P4ExecOptions.onSpawn(pid)` 拿到 pid 后起采样器。
  - **为什么只有这条路**：Node 没有跨平台的子进程 IO 计数器（`@vscode/windows-process-tree` 不含 IO 字段）；Windows 上 `GetProcessIoCounters` 只能经 WMI（`Win32_Process` 的 `Read/Write/OtherTransferCount`，任务管理器同源）→ 常驻 `powershell.exe -NoProfile -Command -` 每秒轮询一次并按 pid 表输出**每拍增量**（新出现的 `--parallel` worker 取其当轮值，worker 退出不产生负增量/假峰值，pid 复用因差值为负被钳 0）；Linux 直接读 `/proc/<pid>/io` 的 `rchar`（**不是** `read_bytes`——那是块设备读，量的是刷盘而不是「进程处理了多少字节」；`rchar` 天然含 socket 接收与 `getdents`，所以 Linux 侧第三个计数器恒 0）；macOS 不实现。
  - **三个计数器的分工（Unix 直觉会骗人）**：`Read/WriteTransferCount` 量的是进程**读写文件与管道**的字节——**不含**网卡收发（实测：loopback 收 84MB，读计数 +0），也**不含**目录枚举与元数据读取（实测：`Get-ChildItem` 遍历 14s，读计数一动不动、其他计数 +95MB、其他操作数 2k→70 万），后两者全落在 **`OtherTransferCount`**。于是「扫描型」负载——强制修复开头的查询 + 工作区遍历、任何宽范围的目录比对——在读/写两侧可以长时间**恒为 0**，状态栏诚实显示 `000KB/s`，而进程明明在动：这正是补采第三个计数器的原因。速率 = 读 + 写，**两侧都为 0 时回落其他**，三个都不动才是真的 `000KB/s`（`_syncOtherRate` 第二个 `RateWindow`）；tooltip 三数分列，并写明它们都不是落盘量。
  - **探针脚本经 stdin 喂入，绝不用 `-EncodedCommand`**：`powershell -EncodedCommand <base64>` 是恶意软件的常见指纹，会被 Windows Defender 直接拦下——**进程根本没启动**，排查时极易误判成「脚本逻辑错」（曾经的调查结论就是这么被污染的）。现行形态是 `spawn('powershell.exe', ['-NoProfile','-Command','-'])`，脚本经 **stdin** 写入后 `end()`。**脚本必须拼成一行**：stdin 模式下 PowerShell 逐行解析，跨行未闭合的 `{}` 会把后面所有行当续行吞掉——块内与块后的语句**静默不执行**（可能到 EOF 才报错，也可能什么都不说）。要写多行脚本调试时改用 `.ps1` 文件 + `-ExecutionPolicy Bypass -File`。配套红线：`child.stdin` 那一次写入是**异步**的，子进程若在写入落盘前就退出（PowerShell 被策略掐掉、探针命令秒退），管道断开抛的是 stdin 上的 **`'error'` 事件**而非同步异常——**没挂监听就是 uncaughtException，整个扩展宿主陪葬**（已加一行监听，`processIo.test.ts` 有回归用例）。
  - **`p4 -I` 不在选项内**：进度协议会让 `--parallel` 静默失效（见本节开头），大仓库不可接受。
  - **降级与红线**：采样器起不来（macOS / PowerShell 被策略禁用 / WMI 挂）只写一行日志，状态栏回落 `disk +N`，**绝不 toast、绝不 throw**——采样回调跑在异步 stdout/定时器里，宿主崩溃红线同 `onStdoutLine`。失效分两档（`P4IoProbeFailureKind`）：**`missing`**（spawn 失败 / 一行都没执行就退出——启动行 `S 0 0 0` 是判据）按 **session 锁存**，之后不再白起进程；**`transient`**（15s 无输出判卡死、WMI 连续 5 拍失败、闲置超时）只作废**本次**运行，下次 sync 照常重试——一次卡顿升级成「整个 session 没速率」是过度反应（WMI 服务重启、机器高负载都能触发）。采样器自己也会在 p4 消失或**连续 15 分钟无字节流动**时退出（宿主崩溃不留残留；闲置判据必须含第三个计数器，否则纯扫描的十几分钟会被误判成闲置而砍掉）；**刻意不设挂钟 deadline**：整仓拉取本来就跑几十分钟，中途砍掉采样器正好把状态栏冻在 `000KB/s`——正是本对策要消除的假「卡死」信号。`UNIVERSE_P4_IO_PROBE=off` 关闭、其它值 = 覆盖采样命令（e2e 缝，脚本形态经 `process.execPath` 跑并**补回 `ELECTRON_RUN_AS_NODE`**，否则起成第二个编辑器窗口——与 fake p4 同一坑）。
  - **定宽是硬要求**：状态栏是一行，速率若随数字变长会每秒把相邻条目推来推去。故 3 位补零尾数 + 4 字符单位 = 恒 7 字符（`000KB/s` / `042MB/s` / `999MB/s`），配状态栏 CSS `font-variant-numeric: tabular-nums`。**刻意不用空格类填充**：普通空格被 HTML 折叠、NBSP 宽度 ≠ 数字宽度、U+2007 有缺字回退风险，前导零是唯一零字体风险的定宽手段。
  - **速率在渲染时算**（`RateWindow`，与 `elapsed` 同一范式）：心跳每 1s push 一次当前累计字节，写入停止后窗口自然滑走 → 衰减回 `000KB/s`，不需要 p4 再产生任何事件。有采样器时速率**替换**计数占位（计数进 tooltip，不重复显示）。
  - **喂进窗口的是 `ioReadBytes + ioWriteBytes`，不是只喂读**：两侧在不同阶段动（读在拉取、写在落盘），只喂读会在后段——**正好是磁盘最忙的时候**——衰减成 `000KB/s`，把本对策要消除的假「卡死」信号原样还回来（真机复现过；e2e `perforceSyncIoRate` 的写入阶段断言是这条的回归护栏）。合计**单调**（任一侧增长即增长）所以窗口差分仍是一个速率；但**合计不是传输量**：同一个字节可能被 p4 先写进临时区、再读出来写进工作区（一次传输记两三次），而网卡收发的那些字节一次都不计入。tooltip 保留读写分列，正文只出现合计（合计恒为 0 时用第三个计数器的速率，见上）。
  - **语义提醒**：读数是进程自己读写文件与管道的量（含中转临时文件），**不含**网卡收发，也**不含**目录枚举与元数据（那部分在第三个计数器里）；它表示「进程在干活」，**不等于落盘速度**。tooltip 里明写这句。
- **已知缺口（有意为之）**：挂起期间被丢弃的**外部**改动本 session 内不会被 re-derive——sync 后 refresh 只跑 `opened`/`changes`/`fstat`（不走工作区树），drift 只由每 session 一次的 reconcile 扫描 + 窄查询写入；成功路径 `_invalidateWorkspaceState()` 丢 checkpoint → 下次 session 重扫覆盖。Explorer 的 RC 徽标走 renderer 独立链（`ScmWorkingTreeHintService` + `checkWorkingTree`），不受影响。释放日志 `released external-change suspension (N watcher event(s) dropped)` 是量化盲区的判据。
- **诊断法**：状态栏数字冻结 ≠ UI 卡死。看 Perforce 输出频道：sync 期间持续有 reconcile 批 spawn（洪流）或完全没有新行（`--parallel` 静默期）都指向这里；真机验证判据=冻结期间 `磁盘 +N`（对策 A）或速率段 `042MB/s`（对策 C）是否还在跳动。两者都不动 = 早期服务端比对阶段（对策 C 尚未起飞或已降级）；**扫描段（读/写两侧恒 0、第三个计数器在涨）现在也有速率**，所以「三个计数器都不动」才是真的没动静——悬停条目可直接看这三个数。对策 C 降级时输出频道有 `sync I/O rate unavailable` 一行——**整个 session 只出现一次 = 这台机器没有可采样的源（`missing`，已锁存不再重试）；每次 sync 都出现一次 = 每次都被卡掉（`transient`，多半是 WMI 负载/服务重启），功能仍在重试**。

## ⚠️ unresolved 信号只认 `fstat -Ru`——`opened` 从不报（真机实测）

P4D 2024.2 实测（PROBE-FINDINGS §11.5）：`p4 opened` 通篇没有 `unresolved` 键（`p4 help opened` 也不文档化），「需要合并」信号只在 `fstat` 的裸键 `unresolved` 与 `fstat -Ru <scope>`（只列有 unresolved 整合记录的文件；走 opened/have 表，45 万文件工作区 ~1.2s）里。

- `client._doRefresh` 仅在 `openedFiles.length > 0` 时跑 `fstat -Ru //...`（零 opened 整个跳过，绝大多数刷新零额外 p4 工作）；**失败保留上一次集合**（失败 ≠ 零 unresolved，参照 `runOpenedByOthersScan` 先例），成功零记录才真的清空。`openedParser.unresolved` 保留作防御并与 fstat 集合 OR；U 行由合并集合**标记 `OpenedFile`**（`{...f, unresolved: true}`）后喂 changelist 组 + resolve 置顶组。
- 探针是 background 优先级 + `FSTAT_UNRESOLVED_TIMEOUT_MS`（20s）紧超时——它在 refresh 链路里，绝不能占 interactive 预留槽或 600s 预算。
- 零 opened 时真机输出 `<scope> - file(s) not opened on this client.` exit 0（-Mj 下塌 data blob → `execRecords` 自动回退 -ztag → 解析成**零记录**，不是假记录）。
- fstat 的 `clientFile` 是本地路径——探针结果直接 `norm()` 建集合，绝不再翻译。
- e2e 死链已修：fake-p4 的 `opened` **不** emit unresolved、`fstat -Ru` 才 emit 裸键——`perforceResolve.spec.ts` 的 U 组断言因此真守这条链（revert 掉 client 探针 5 条全红）。
- `parseResolveOutput` 真机四形态（`- merging` / `Diff chunks:` / `- merge from` / `- ignored`）已识别，见 syncParser 注释与单测。

## ⚠️ 巨量 stdout 会撑爆 V8 字符串上限 → 扩展宿主崩溃（踩过）

**根因（宿主崩溃，`01eece1e` 落盘后才抓到堆栈）**：`_spawn` 曾无条件 `Buffer.concat(stdout).toString('utf8')`。超大 depot 上某条命令（`print` 巨型文件 / `describe` 巨型 CL）stdout 累积超过 **V8 单字符串上限 `0x1fffffe8`（≈512MB）**，`toString` 抛 `Cannot create a string longer than ...`——**从异步 `close` 回调抛出、无 try/catch → 冒泡成 `uncaughtException` → 整个 extension-host 进程 `exit(1)` 崩溃重启**（不只是这一条 p4 命令失败，所有扩展一起挂）。

- **现防护（`p4Service.ts` `_spawn`）**：边收边计 `stdoutBytes`，超 `DEFAULT_MAX_OUTPUT_BYTES`（256MB，远低于 512MB 限）即清缓冲 + `proc.kill()`，`close` 时优雅返回 `{stdout:'', stderr:'... exceeded NMB and was aborted', exitCode:1}`；`toString` 再套 try/catch 兜底病态输入。`P4ExecOptions.maxOutputBytes` 可按命令覆写（测试用小 cap 复现）。
- **红线**：`_spawn` 的 `close`/`data` 回调是**异步**的，里面任何 throw 都无处可接 → **必须 resolve 成失败结果，绝不让异常逃逸**。加任何新的流式/缓冲逻辑（大输出命令）都守住这条：p4 命令失败是一等公民（非零退出本就不 reject），宿主崩溃不是。
- **δ get 同款（踩过）**：δ 每个文件一条 JSON 记录（约 380B），旧实现把记录全囤进 `result.records` 并按累计字节封顶，约 70 万文件的 get 被 256MB 上限中途 SIGTERM。现 get 以 `retainFileRecords: false` 跑：file 记录只流过 `onRecord`，由 `P4deltaSyncTally` 边收边记（计数不封顶、行列表封顶 `P4DELTA_SYNC_ROW_CAP`，超出走漂移复核），上限只计留下来的非 file 记录。
- **诊断法**：崩溃看 `<userData>/logs/<session>/extensionHost.log`（dev = `AppData/Roaming/Universe Editor - Dev/logs`），`uncaughtException` 堆栈直指 `extension.js` 行；`Buffer.toString` + `Cannot create a string longer than` 就是这个坑。测试见 `p4Service.test.ts`（`vi.mock('node:child_process')` 注入假子进程，`exec` 经并发门须 `await flush()` 再 emit）。

## ⚠️ 自动文本基线必须从生产端按原始字节硬限流（dirty-diff 的 getHeadContent / openChange / 审阅基线）

**现场信号**：`perforce.getHeadContent` 两次产生约 244 和 189 MiB 的回复，被 128 MiB 的 IPC 帧上限拒绝。同一会话另有扩展宿主因 64 MiB 半帧超限而重启；没有线程栈，不能据此推断最终的主进程挂起或 renderer OOM。

`getHaveContentResult` 用 `execBinary` 的 `maxOutputBytes` 在 `p4 print` 收取原始字节时封顶，而不是在转字符串、送 RPC 后才过滤。`getHeadContent` 的 `null` 表示无 have 版本（新增），`undefined` 表示基线不可用（失败或过大）。单文件 `fstat` 的 `no such file(s).` 即使退出码为 1 也属于前者；不能将权限或连接错误按新增处理。显式打开文本对比时超限提示，审阅侧返回 `too-large`；表格的字节读取走独立路径。

用 `baselineContent` 命名空间隔开普通 `print` 的旧缓存与在途请求。以**版本和字节上限**为键复用小基线或超限标记；否则在自动刷新或手动打开对比时会反复拉取同一大版本。瞬时 p4 错误不缓存。回归见 `baselineProvider.test.ts`、`clientOpenChange.test.ts`。

## ⚠️ p4 子进程永不退出 → 宿主无限挂起（44 分钟闩锁卡死）

`_spawn` 原本没有任何超时：一条 p4 命令 spawn 后若**永不退出**（凭据提示等待、服务器无响应、网络断在半开连接），`close` 事件永不来，promise 永不 settle。由于 renderer↔host RPC 也无全局超时，上游一层层等死——44 分钟后那条命令「成功」完成（子进程退出码 0），期间所有重试被 renderer 闩锁静默丢弃，零告警。这是「后台新 review 零通知」的头号根因（完整链路分析见 `src/swarm/CLAUDE.md`）。

- **SpawnWatchdog**（`p4Service.ts`）：每条命令带 deadline 定时器，到点 `proc.kill()`，`close` 时 resolve 失败结果（`stderr` 带 `timed out after Ns and was killed`，exitCode 1）。复用「巨量 stdout」同款防护通道与红线：**watchdog 回调是异步的，绝不 throw，只 resolve 失败**；onTimeout 先把 stderr 文案拼好，防止 kill 后 close 再覆盖。测试见 `p4Service.test.ts` 的 watchdog suite（假子进程 + fake timers）。
- **`perforce.commandTimeout`**（默认 600s，`0`=不限）：约束「永久挂死」而非「执行慢」——大 depot 的慢命令不受影响，只有真卡死才被强杀。**不约束内容传输写命令**（见下条 `CONTENT_TRANSFER_EXEC`）。经 `setP4CommandTimeoutSeconds` 在 `extension.ts` activate 时接线（含配置变更热更）。
- **`perforce.syncParallelThreads`**（默认 4，`0`=串行）：`p4 sync --parallel=threads=N` 的并行拉取线程数。硬前提是服务器开 `net.parallel.max`（默认 0 禁用），不支持时 p4 静默回落串行——客户端无需写降级。只加在真实 sync 的 args 上，预扫 `sync -n` 不带（不传输）。经 `client.setSyncParallelThreads` 接线（`extension.ts` 读配置 + 热更，`switchClient` 的 wiring 也带一份——换工作区后的新 client 也得拿到）。
- **凭据探针特例**：`swarmAuth.ts` 的 `p4 tickets` / `p4 login -s` 探针用 `CREDENTIAL_PROBE_TIMEOUT_MS`（15s）紧超时——ticket 探针本该毫秒级返回，15s 不返回就是挂死，不能让一次探针吃掉整条 600s 预算。
- **交互命令特例**：`INTERACTIVE_COMMAND_TIMEOUT_MS`（30s）+ `INTERACTIVE_EXEC = { priority: 'interactive', timeoutMs }`——用户点击/悬停触发的**元数据读**（open diff 的 fstat / gutter / blame / timeline pending 探针 / `diff -se`）本该亚秒返回，30s 不返回就是挂死，立刻 toast 失败而非让用户盯死 UI。与 `CREDENTIAL_PROBE_TIMEOUT_MS`（15s）/ `SHELVED_DESCRIBE_TIMEOUT_MS`（30s）同属「紧超时先例」：**能明确「正常该多快」的命令给紧超时；「执行慢但合理」的走 600s 预算；耗时随数据量线性增长的内容传输只给优先级、不套紧超时**。
- **内容传输例外（`INTERACTIVE_CONTENT_EXEC = { priority: 'interactive' }`，无 `timeoutMs`）**：`p4 print` 传输的是**整个文件内容**，延迟 = 文件大小 ÷ 带宽，跟挂死无关——5MB 文件在慢 VPN 上 40s 是正常不是卡死。所以 print 只插队（拿预留槽 + 压过后台批量），**不套 30s 紧超时**（省略 `timeoutMs` 回落 `perforce.commandTimeout` 的 600s 预算）。给 print 套 30s 会误杀大文件 diff（watchdog 强杀 → openChange 弹「timed out」且不 fallback，这是本轮引入过的用户可见回归）。判据就一条：**耗时随数据量增长的给优先级不给紧超时；能断言「正常该多快」的给紧超时**。
- **内容传输写命令豁免 600s（`CONTENT_TRANSFER_EXEC = { timeoutMs: 0 }`）**：上一条管**读**（print），本条管**写**——`sync` / `submit` / `shelve` / `unshelve`（含 `unshelveFiles`）/ `revert`（plain + `-c`）/ `clean`。这些命令的耗时随**传输字节数**线性增长（整仓 sync 合法跑几十分钟），600s 兜底会把「慢但健康」误判成「挂死」在传输中段强杀。`timeoutMs: 0` 让 SpawnWatchdog 不武装（`Number.isFinite(0) && 0 > 0` 为假），与 `commandTimeout` 的 `0`=不限同义。**豁免判据（唯一权威）**：耗时随传输字节数增长 → 豁免；随文件数**扫描**增长 → 保留 600s（扫那么久本身就是服务器锁争用，正是 watchdog 的意义）。**硬约束**：豁免的命令必须经 `client._cancellable` 注册取消源——没了 watchdog，状态栏/通知的「点取消」就是唯一逃生阀，故 `unshelveFiles` / `_unshelveFilesIndividually` 这两处原本无 signal 的也先包 `_cancellable` 再豁免。不带 `priority`：background mutation 体量大，占交互预留槽会饿死 fstat。**保留 600s 不动**：edit/add/delete/reconcile/reopen/revert `-a`/`-k`/resolve/change -d/shelve -d（元数据/扫描型）与预扫 `sync -n`。
- **P4ExecOptions.timeoutMs** 可按命令覆写（测试用小值复现挂死）。

## ⚠️ 中文/非 ASCII 路径经 argv 传给 p4 会乱码；超长 argv 会 ENAMETOOLONG（已修复：`-x` argfile）

**现象（修复前）**：unicode-enabled 服务器 + `P4CHARSET=utf8` 环境下，对含中文的 depotFile 跑 `p4 print`（Swarm review diff、图谱文件 diff 都走它）报 `Perforce client warning: No Translation for parameter ...` exit 1 → `printRevision` 静默 `return ''` → **diff 两侧全空**（纯 ASCII 路径正常，极具迷惑性）。另一条：对含上万文件的 DEFAULT 组头「移出 Changelist」（`revert -k` 展开全部路径）报 `spawn ENAMETOOLONG`，经 RPC 冒成 wire error。

- **乱码根因**：Windows 上 Node `spawn('p4', argv)` 用 `CreateProcessW` 传 UTF-16 argv；p4.exe 的 CRT `main` 按**系统 ANSI 代码页（cp936/GBK）**转回字节。而 `P4CHARSET=utf8` 让 p4 期望 argv 是 UTF-8 → GBK 字节里的中文无法翻译。
- **超长根因**：Windows `CreateProcess` 命令行上限约 32767 字符。组头操作展开全部路径后一次性 `spawn('p4', ['revert','-k', ...paths])`，ASCII 路径原先不走 `-x`，17k 条轻松超限。Node 常见路径是创建 ChildProcess 后 `error` 事件（也曾同步 throw）；原先 `proc.on('error')` 直接 reject → RPC。
- **已实测的死路（乱码）**：env 注入 `P4COMMANDCHARSET=winansi`（CP1252 ≠ 系统 ANSI）；`=cp936`（机器相关，不可作通用修复）；清空 `P4CHARSET`（改变用户既有配置语义，副作用大）。
- **修复（`p4Service.ts`）**：p4 全局选项 **`-x <argfile>`**——`prepareSpawnArgs` 在 `_spawn`/`execBinary` 层统一检测：
  - 切分点取 `min(首个非 ASCII, 超 `MAX_PATH_ARGS_CHARS`（8000）处)`：非 ASCII 从不留在 argv（进 UTF-8 临时 argfile）；巨型列表即使混入一个中文路径，命令行仍有界。
  - `reason: 'encoding'` 表示切在首个非 ASCII；`reason: 'length'` 表示切在长度预算。第一项就超则整段进文件。
  - 短 ASCII 命令零开销，不写临时文件。
  - p4 把 argfile 参数追加在命令行参数之后，顺序不变；`-x` 前置。命令结束同步删临时文件；写失败也会 best-effort 删半写文件。
  - **写文件失败**：仅当原 argv 未超 budget（纯 encoding 短命令）才回退直传；原 argv 已超长（length 切，或 encoding 切但列表本身已超）**禁止回退**，调用方不 spawn，resolve exit 1。
  - **ENAMETOOLONG/E2BIG**（`spawn()` 同步 throw 或 `error` 事件）一律 resolve `{exitCode:1}`，**不 reject**。ENOENT（p4 缺失）仍 reject。异步回调绝不 throw（宿主崩溃红线）。
  - spawn 日志逐项累计截断（前 500 字符 + 参数个数），禁止把上万路径 `join` 成大字符串。
  - 纯切分逻辑 `splitArgsForArgfile` 已导出，单测见 `p4Service.test.ts`；e2e 的 fake-p4 已支持 `-x`（`swarmReview.spec.ts` 有中文路径 review diff 回归用例）。
- **不在 `_mutate` 里按批切 mutation**：`-x` 是 p4 原生大参数通道（一条命令、原子、不灌满 `ConcurrencyGate`）。读路径的 `chunkByLength`（`reconcile -n` / `ignores` / `where`）保持分批，限制单次输出体积。

## ⚠️ 宿主侧内建 `.p4ignore` 读取与 `p4 ignores -i` 的语义差异

**背景**：会话更改视图里「推测」条目的忽略过滤走两条腿——**委托**本扩展的 `<providerId>.checkIgnore`，加上**编辑器内建**的 `.p4ignore` 解析（`apps/editor/src/renderer/services/scm/P4IgnoreService.ts` + `p4Ignore.ts`，纯函数）。内建那条必须在，因为委托给不出答案有三种形态，且**都长得像「没有忽略」**：扩展未安装/未激活（`sourceControls` 全空）、扩展在线但**离线**（`checkIgnore` 在连接守卫 `if (this._connection !== 'connected')` 后返回 `[]`，而 `_goOffline` **不移除** source control，`rootUri` 还在）、命令尚未注册（返回 `undefined`，且宿主会把整批缓存成「未忽略」且不再失效）。取并集而非「无归属才兜底」，正是因为这个「空数组」是假答案。

**差异清单**（判断「内建层是不是判错了」时逐条对）：

1. **自定义 `P4IGNORE` 名读不到**。`p4 set P4IGNORE=<名字>` 在 Windows 写注册表、Unix 写 `~/.p4enviro`，宿主无从读取；它只认进程环境变量里的 `P4IGNORE` 和链上 `.p4config` / `p4config.txt` 里的 `P4IGNORE=` 行。用自定义名的用户，这条兜底等于没开。
2. **不做 depot 剔除**。本扩展的 `checkIgnore` 会额外做一次 fstat，把**已在 depot** 的候选从忽略集合里剔掉（受控文件不该被判成忽略）；宿主侧没有这个信息，所以受控文件命中规则时会被当忽略丢掉。**影响面仅限「推测」条目**——Agent 明确上报的编辑完全不经过这一层。
3. **默认文件名偏宽**。宿主认 `.p4ignore` 与 `p4ignore.txt`（P4 Server 2023.2+ 起的默认）；更早的服务器没有默认名，必须显式 `p4 set P4IGNORE`。方向是「更宽」，属于安全的一侧。
4. **语法实现上有刻意的分歧**（都写在 `p4Ignore.ts` 的文件头）：只认**行首** `/` 为锚定（行中的 `/` 不锚定，与 gitignore 相反）；非 directoryOnly 的规则命中目录即连带子树；`{a,b}` / `[...]` 会被共享 glob 编译器解释（p4 本身无此语法）；**不实现** gitignore 的「父目录被排除后 `!` 无法恢复」——p4 文档没有这条，而 Unreal 风格的 `.p4ignore` 恰恰依赖 `**/DerivedDataCache/` + `!**/Source/**/DerivedDataCache/` 反向恢复生效。
5. **搜索上界是本扩展没有的概念**。宿主从文件所在目录**逐级向上**找规则文件（所以「工作区是 client root 子目录」时根目录的规则照样生效），上界取已注册 client root；完全没有 perforce source control 时退到文件系统根。可以用 `scm.ignoreFiles.searchCeiling: workspace` 把它限制在打开的文件夹内。
6. **刷新时机**：规则**内容**每次使用都按 `stat` 复验，所以改一条已有规则→下一次 flush 就生效；只有「规则文件**新出现**」可能滞后（目录探测缓存 30s，工作区内的文件变化有事件可提前失效）。**宿主刻意不给祖先规则文件挂 watcher**——main 侧把工作区外的文件实现为「对它所在**目录**做非递归 watch，任何兄弟变化都重新分类已登记的文件」，于是 client root 里正常的构建噪声会被反复报成 `.p4ignore` 的 `modified`，而这条事件流正是会话更改兜底读的那条：净噪层自己制造噪声（e2e 里表现为列表里冒出一行 `.p4ignore`）。

**排查入口**：宿主侧命中时会打一条 debug 日志，带规则原文与规则文件所在目录 —— `dropping p4-ignored path <path> (rule "<行原文>" in <目录>)`。拿它和 `p4 ignores -i -v <path>` 的输出对照，就能直接指出是哪一层判错了。单测见 `apps/editor/src/renderer/services/scm/__tests__/p4Ignore.test.ts` 与 `P4IgnoreService.test.ts`。

## ⚠️ 图谱同步点：have 查询的成本是 scope 内文件数（真机实测）

**现象**：「已同步」徽章在真机上**永不出现**（状态栏 tooltip 明明有 `Last pull: changelist NNNN`），同时图谱首屏被拖慢约 5 秒。两条症状同源，是三个独立缺陷叠加。

**根因**：

1. **探针预算是 5s，成本是 6–40s** → 每次都超时 → 返回 `null`；且失败**不缓存**，于是每次加载都重跑一遍注定超时的查询。`p4 changes <scope>@<client>` 的第一个动作是物化**整个 client 的 have 表**，成本与 scope 宽度基本无关：

| 查询 | 实测耗时（约百万文件工作区，经代理连接） |
|---|---|
| `changes -s submitted -m 1 <scope>`（列表本身） | 185ms |
| `changes -s submitted -m 1 <scope>@<client>` | 全工作区 **40s**；窄子树 12s；**单文件 6.3s** |
| `changes -s submitted -m 1 <scope>#have` | 全工作区 42s；窄子树 **339ms**；单文件 **177ms**（答案与 `@client` 逐字一致） |
| `changes -s submitted -m 1 <scope>@<CL>`（**get 后的落点回读**） | 单文件 **205ms**；中子树（`Source/Client/Content/...`）**12.8s**；大子树（`Source/...`）**20.1s**；工作区根 **27.3s**（host path / depot 语法 / client 语法三种拼写同量级 ⇒ 是 scope 宽度，不是拼写）。**图谱行入口判据成立时不付这条**——见「图谱同步点改记账」第 1 条的例外 |
| `changes -s submitted -m 1 "//...#have"` | **报错** `Path 'X:/p4ws/main' is not under client's root` |

2. **探针挂在 `getChanges` 的 `Promise.all` 里** → 列表要等它跑满预算才上屏（这条回归与「徽章不出现」一样真实）。
3. **`//...` 不能带任何修订说明符** → 「整仓库」scope（图谱的 globe 开关）的探针**从来没成功过**，一直静默返回 `null`。错误消息里那个路径是 **client 本地拼写**（不是 depot 路径，也不是「你写错了 filespec」），极易误读。

**修法**（改任一处前先读 `docs/graph.md` 的「本地同步点」节）：两段式（列表先上屏，`perforce-graph.getHaveChange` 后补徽章）+ 探针改 `#have`（拼在转义**之后**）+ `HAVE_CHANGE_EXEC` 改 background/60s + TTL 独立为 `max(workspaceTtlMs, 5min)` + scope 解析收口到 `resolveGraphScope`（两个命令同一组 filespec）+ 整仓库 scope 的探针改用 client root 通配符（`X:/p4ws/main/...#have`：have 修订只存在于视图映射到该 root 的文件，是 `//...` 列表的子集，不会命名列表外的 CL）。

**复查命令**（只读；scope 换成实际工作区根）：

```bash
p4 -c <client> changes -s submitted -m 1 "X:/p4ws/main/...#have"   # 秒级~几十秒；空输出 = 该 scope 从未同步
p4 -c <client> changes -s submitted -m 1 "//..."                   # 列表本身（185ms 量级）
```

**别做**：不要为「更快」再去找别的 scope 级 have 查询——bare `@client` 41.5s、`sync -n -q` 62s、通配符 `#have` 42s，本机实测没有一条更快；也不要按变更号反查文件集来缩小 scope（40 个 CL 展开出 13,664 个文件，超出 Windows argv 上限）。窄 scope（单文件 / 小目录）的 `#have` 才是快的那个（180–340ms），这也是「选区/文件图谱的徽章几乎瞬时」而「整仓库要等几十秒」的原因。

**两个附带结论**（都实测过，改探针前先对一下）：

1. **「什么都没匹配到」是 exit 0**：`p4 changes -s submitted -m 1 <不存在的路径>#have`（含单文件形式与本地未跟踪目录）→ **exit 0 + 零记录 + 184ms**。所以「空答案」与「失败」在退出码上是分开的，可以放心把空答案缓存（失败不缓存），不会退化成每次刷新重跑一遍全量查询。
2. **e2e 的 fake-p4 一度把 have 判定做成全局的**：`changes <spec>#have` 的正确语义是**同一条 filespec** 内的 have 收窄，即「某文件既在 scope 内、又已同步到该 CL 的修订」——逐文件同时成立。写成「先按 scope 过滤 CL、再按整个 client 的 have 表过滤 CL」两个独立 filter，会在「CL 同时碰了 scope 内文件与 scope 外已同步文件」时**高报**（真机上 scope 外的文件根本不在这条 filespec 里）。这个 bug 一直藏着，因为旧用例的 scope 都等于 client root；`perforceGraphHave.spec.ts` 新增的「打开 client 子目录」journey 才把它逼出来——**这也是为什么新回归用例必须让两个 scope 的答案不同**，否则点击前后断言都成立，等于没测。

## ⚠️ 图谱同步点改记账：四个只在真机上才暴露的坑

**背景**：`#have` 探针虽然不是首屏阻塞了，但它的成本仍是 scope 的规模——每次开图谱 / 换 scope / 刷新都付一遍几十秒。改成「编辑器内每次 sync 完成后记账，图谱读账本（零 p4 调用），宽 scope 首次打开显示 `#? (click to query)`，按钮才真查」。设计见 `docs/graph.md`「本地同步点」节。四个坑在写的时候都不明显：

1. **记「请求的 CL」是错的，必须回读落点——唯一例外是图谱行入口，且判据不是「从行发起」而是「本次 get 的 scope 覆盖列表 scope」**。`p4 sync src/@4521` 把 `src/` 落到 **4521 之前最后一个碰过 src 的 CL**，而 4521 很可能压根没碰过 `src/`（Explorer 的「拉取指定版本…」按目标选，不按内容选）。按请求值记账会把一个从未影响该 scope 的 CL 标成「已同步」——**比不显示徽章更坏**（用户会据此以为某个改动已经在本地）。修法：sync 结束后跑一次 `p4 changes -s submitted -m 1 <scope><suffix>`（`readGraphSyncPoint`，background / 5s）拿真实落点；后缀是原样的 `@4521` / `#head` / `#4` / 空——**同一段拼接逻辑覆盖全部四档**，不要为 `#head` 另写一条。
   - **例外**：图谱里那一行之所以在列表中，是因为它的 CL 碰过**列表 scope** 里的某个文件；所以只要本次 get 的 scope 覆盖列表 scope，回读**必然**答该 CL（集合含 CL，且不可能有更大的）——这是等价，不是近似，可以直接记下行的 CL、零回读（`directSyncPoint`）。**判据必须是扩展侧重算的**：多目录对话框挑的选区可能比列表更窄，让请求自己声明「列表就是我的 scope」会让判据平凡成立 ⇒ 高报。契约里传的是**推导输入**（列表 scope 坐标 + 行的 client 回显），结论由扩展侧算。**`wholeRepo`（`//...`）列表一律不适用**：它与账本坐标（client root 下的 host 路径）不在同一套坐标系里，覆盖判据退化成自己跟自己比、恒真，而「该 CL 碰过本次 get 的 scope」这个结论根本没被证过（只在 AltRoots 为空时成立）⇒ 直接拒绝、照旧回读。**列表述与「覆盖」的完整判据见 `docs/graph.md`**。
   - **这份坐标必须是「屏幕上那批行」的，不是「tab 现在指向」的**：换 scope 的重载失败时旧行会留在屏幕上，此时 `queryRef` 已经指向新 scope，拿它当判据输入就会用 A 列表的行去声称 B 列表的 scope——覆盖校验恰好自洽通过。renderer 侧因此把 scope 与 `result` 放在同一次提交里（`listed` state，派发时捕获）。

2. **`await` 的位置决定成败，但它只覆盖得了窄 scope**：回读的**快档**必须 `await` 在 `runSync` 内部（不是 `.then` 里），否则 renderer 的 revalidate 可能先读到盘上的旧记录，徽章要等下一次刷新才动。反过来说，回读**不能放在 sync 之前**（那时 have 还没更新）。**这条不变式只对单文件 scope 成立**——回读成本随 scope 宽度涨到 13–27s（见上一节的表），而快档只有 5s，所以宽 scope 的账是**迟到数十秒**才落的（见第 4 条）。

3. **查询成功必须覆盖记账，查询答「空」必须退役记录**。账本是「我们以为的」，查询是「实际是的」——不覆盖，一条旧记账会把答案冻在那一刻，用户按按钮也改不动；答「空」时不 `forget()`，退役不了的记录会比它描述的事实活得更久（`p4 sync` 到旧 CL、revert 都会让同步点真的后退）。反之**查询失败什么都不写**（`failed: true` 不是答案）。

4. **5s 快档 + 数十秒的真实成本 = 宽 scope 的回读必然超时，而超时当时被当成了「问不出来」**（症状：用户把工作区同步到更新的 CL，图谱徽章仍是更早那次**查询**的同步点，账本里连一条 `source: "sync"` 都没有）。三个要点，缺一条就退回原状：
   - **超时不是失败，是「这次没等到」**：`P4ExecResult.timedOut` 与「p4 非零退出」必须分开——后者再问一遍还是同一个答复（不重试），前者换更宽的窗口再问（`SYNC_POINT_READBACK_SLOW_EXEC`，background / 60s，fire-and-forget 不 await）。
   - **`timedOut` 必须先于 `exitCode` 判**：`_spawn` 的超时分支 resolve 的是**真实退出码**（`code ?? 1`），所以「p4 已经答完 exit 0、kill 才落地」会给出 `{ exitCode: 0, timedOut: true }` **且 stdout 已被丢弃**。判成「空答案」就会给一个刚同步的 scope 写墓碑，还会连带作废更宽的记录——比不写更糟。顺序反了这个洞只在事件循环忙碌时有概率出现，单测要专门造 `close(0)` 才守得住。
   - **不能靠「把快档调宽」解决**：5s 就是「宽 get 不许卡在自己的记账上」的那条线，调宽等于让每次宽 get 都多等几十秒。
   - **落账后必须 poke 一次 SCM observable**（`notifyScmStateChanged()`，零 p4 调用）：扩展→renderer 没有推送通道，图谱的自动刷新只订阅 SCM 分组，不 poke 的话记录躺在盘上、徽章要等用户下次碰图谱才动——**那正是用户报的现象**。
   - 附带一条同类修正：账本 `record()` 原来按 identity 无条件替换，于是**迟到但更旧**的答案会顶掉更新的记录（宽查询 42s 落地，压过它之后那次 get）。现在同 identity 的既有记录 `at` 更新时丢弃这次更旧的写入，但**仍保留它作为「更宽记录已过时」的证据**（那次 get 真的跑了）。

**外加两条设计红线**（不是坑，是推理错误的两个方向，都写进了 `docs/graph.md`）：

- **scope 推算按时间取、不按深度取**。对目标 scope，候选 = 所有**包含**它的记录（自身 + 更宽祖先，**不含更窄的**），取 `at` 最新那条。按「最具体优先」是错的：先 `sync A/B@4520`、再 `sync A@4560`，A/B/C 的答案应是 **4560**（后一次把整个 A 推到了 4560），按深度会答 4520 = **低报**。而反过来「更窄的记录回答更宽的问题」是**高报**——和上面第 2 条发现的 fake-p4 bug 是同一个错误方向。
- **答案来自更宽 scope 时是上界**（`widerScope`），UI 必须标注；同理 `complete: false`（有文件被拒绝 / 留在打开态 / 需要 resolve）= 部分同步，也只能算上界。

## ⚠️ 已消失的路径不是文件 spec：裸路径查不出被删目录的子树（真机实测）

**现象**：在工作区里删掉**一个目录**，Perforce 的「Changes」组不出现其下文件的删除（应出 `RD`）；而新增文件、修改文件、删除**单个文件**都正常。

**根因**：`stat` 抛错被当成「这是被删除的**文件**」——`_flushExternalChanges` 原先把 pending 路径二分为 `directories`（只失效 checkpoint）与 `files`（逐文件窄查），判据是 `_isDirectoryPath` 的 catch 分支。而 Windows 回收站删除 = **同卷 rename**，parcel watcher 对「整棵子树被移出监视树」只产生**一条**目录级 `delete` 事件（子树内文件**没有**逐文件事件）。于是消失的目录落进 `files` 桶，发出 `reconcile -n <目录裸路径>`。

**三条真机实测判据**（只读，`-ztag`）：

| 命令 | 结果 |
|---|---|
| `reconcile -n -a -e -d "<磁盘上不存在的路径>"` | **exit 0** + stdout 空 + stderr `<path> - no file(s) to reconcile.` |
| `reconcile -n -a -e -d "<同一目录>/..."` | 正确返回子树内所有「在 have 列表但磁盘缺失」的文件，`action delete` |
| 混合批 `["<不存在的裸路径>", "<目录>/..."]` | **exit 0**，delete 记录照常返回，stderr 空——裸 spec 匹配不到**不污染整批** |

**p4 的裸路径永远是单文件 spec**：目录展开按文件系统判断，路径没了就不再是目录——所以「路径不存在」推不出「它是个文件」。反过来 `<dir>/...` 的 `...` 展开走 depot/have 列表，**与磁盘上目录是否存在无关**（用一个「磁盘上是空目录、have 里有 2 个文件」的目录验证过）。

**修法红线**：
- 三态回答（`_pathKind`：`dir` / `file` / `gone`），`gone` **成对**发 `[<path>, <path>/...]`——裸 spec 覆盖「删的是文件」，`/...` 覆盖「删的是目录」。只发 `<path>/...` 会让删单文件丢失答案。
- 含 exclude 子目录时**只能 carve，绝不退化成 `<dir>/...`**（同扫描那条红线）；carve 失败退化为「只失效 + 日志」。
- 归属不能只靠精确回显：`<dir>/...` 的答案回显**文件**路径，与请求的目录路径对不上，须按子树包含关系认领。
- **`covered` 必须含被问路径本身**：扫描轮 settle 按字符串精确比对决定是否丢父 checkpoint，被问路径缺席会白丢覆盖它的检查点。
- stderr 分支**不能丢 `res.records`**：新路径的批含匹配不到的裸 spec，旧写法会把 `/...` 吐出的真实 delete 记录整批丢掉——等于在新路径上复刻同一个 bug。同款教训见 `checkIgnore`。

**连带发现（同源，已一并修）**：目录被**改名/移入**工作区时同样只有一条目录级事件，而 `directories` 桶只失效不查询 → 其内容本会话也不显示。（旧注释断言「新目录里的文件会各自来事件」只对**新建**成立。）

**回归护栏**：`clientReconcileScan.test.ts` 的「删除的目录按子树回答」「目录事件按子树回答且 checkpoint 就地修正」「carve 不退化成 `<dir>/...`」等用例，以及 `e2e/specs/perforceDirectoryDelete.spec.ts`（见 `e2e/CLAUDE.md`）。

## ⚠️ 跨生产者的路径身份：同一目录的两种拼写被判成两个路径（真机实测）

**现象**（Windows 独有；这条的机制已随范围回显一起删除，教训仍在）：**没有 `.p4delta-scope` 的工作区**里，δ 的扫描 / 窄查询结果**全部被丢弃**——改动徽标一个不出、Changes 组一行不列——而且**没有任何原生兜底**（用户看到的是「工作区很干净」，实际磁盘上有漂移）。

**根因**：当时「执行回显 == 冻结快照」的校验（`verifyScopeEcho` → `sameScopeSource`）对 `workspaceRoot` / `clientRoot` / `scopeFile` 三个字段做**原始字符串比较**，只有 `cwd` 走了 `scopeKey`。而这两个快照由**不同生产者**给出：编辑器写进请求的是 `X:/workspace`（正斜杠、规范盘符），δ 回显的是它自己 canonical 化的 `X:\workspace`。两者指同一个目录，`===` 却答「不是同一个」→ 每次执行都被判成「范围在准备与执行之间动了」，调用点因此 `return true`——不发布、不写检查点，**也不回退原生**（那是刻意的语义：回显不一致归为「引擎是健康的，只是范围动了」）。所以这条路径一旦误判，症状是**静默丢掉一切答案**，而不是慢一点。**Linux 上两种拼写恰好相同**（无盘符、无 `\`），所以这个 bug 在开发机 / CI 上完全不可见。

**教训（通用判据，机制删除后依然适用）**：凡比较**跨生产者边界**的路径身份，一律走按平台折叠大小写的键——扩展宿主侧是 `pathUtil.ts` 的 `scopeKey`（`norm` + 按平台折大小写），范围代数里是 `scope.ts` 的 `localPathKey`（分隔符形状 + 是否折大小写，平台策略是**参数**而不是隐式读 `process.platform`）；**绝不用 `===` 或 `norm` 单干**——`norm` 只折盘符与分隔符、漏大小写，`===` 连分隔符都不折。今天两侧的拼写来源**仍然不同**：配置文件里是 client root 相对的 `/` 拼法，编辑器与 δ 各自以自己的 `canonicalLocalPath` 把它接到 client root 上，所以「同一个目录」在 argv、日志与比较里仍会出现两种形状。
