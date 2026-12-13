# 测试

本仓库分三层测试，全部经 `pnpm check` / CI 门禁：**单元测试**（vitest）、**集成测试**（vitest，跨窗口/多进程场景）、**E2E 冒烟**（Playwright + Electron，跑打包产物）。

> 只想跑一遍全绿：`pnpm check`——`docs:check` + `skills:check` + `knowledge:check` + lint/typecheck（turbo 缓存）+ `test:scripts`（`scripts/**` 侧的 node:test 全量，仓库自检护栏在这里）+ 按变更选测试（纯测试变更只跑变更文件；叶子包源码变更用 `vitest related` 按 import 图选受影响测试；配置类 / 非叶子包源码 / 删除走 turbo `--affected` 包级测试；无变更跳过；lockfile / turbo.json 等全局文件退全量）。需要全量语义用 `pnpm check:full`。改了交互逻辑再跑 `pnpm e2e:smoke`（@p0 冒烟）或 `pnpm e2e`（全量）。本地是快信号，完备性由 CI 全量兜底。

## 一览

| 层 | 跑什么 | 环境 | 命令 |
|---|---|---|---|
| 单元 | `src/**/__tests__/*.test.ts(x)` | platform/main → node；renderer → happy-dom + `@testing-library/react` | `pnpm test`（turbo 全包）/ `pnpm --filter <pkg> test`（editor 例外，用 `test:unit` 或 `test:main` / `test:renderer-node` / `test:renderer-dom`） |
| 集成 | `apps/editor/integration/scenarios/*.test.ts` | node，真实多窗口/多进程编排 | `pnpm --filter @universe-editor/editor test:integration` |
| E2E | 核心 `apps/editor/e2e/specs/`；扩展 `extensions/<ext>/e2e/specs/` | Playwright 驱动 `out/` 打包产物 | `pnpm e2e`（核心）/ `pnpm --filter <ext> e2e`（扩展） |

## 单元测试

- 测试文件放 `src/**/__tests__/`，命名 `*.test.ts(x)`。
- `apps/editor` 用 vitest `test.projects` 同时跑三档：`main`（node，`src/main/**` + `src/shared/**`）、`renderer-node`（node，`src/renderer/**/*.test.ts`，无 React/Monaco 预热）、`renderer`（happy-dom，`*.test.tsx`）。新增 renderer 纯逻辑测试默认落 `renderer-node`，需要 DOM 才写 `.tsx`。
- platform / 主进程 → node；renderer → happy-dom。
- **React 测试默认跑在 StrictMode 下**（`configure({ reactStrictMode: true })`，见 `packages/workbench-ui/vitest.setup.ts`、`apps/editor/vitest.renderer-strict-setup.ts`），与 dev 运行时一致。dev 的 StrictMode 会对新挂载组件演练 setup→cleanup→setup，而 e2e 跑生产构建、不会双调用，所以“effect 非幂等”类 bug 只能靠单测拦截（先例：`FocusScopeOverlay` 在 cleanup 里一次性消费焦点快照，演练时被提前吃掉，导致 Esc 关命令面板后焦点丢到 body）。写法约定：一次性快照/守卫不要在 cleanup 里消费或置位，guard 要以实例为键，需要“真卸载才做”的副作用推迟到微任务，并用会话号判断是否已被重新 setup 取代。测试断言不要按“effect/渲染恰好一次”计数：改测最终状态、活跃订阅数（订阅−释放）、相对基线的增量或最新实例。浮层焦点恢复统一走 workbench-ui 的 `focusRestore`（见 [浮层层级](overlay-layers.md)）。
- 跑法：`pnpm test`（turbo 全量、带缓存）或 `pnpm --filter @universe-editor/editor test:unit` 单包。

## 集成测试

跨窗口 / 多进程、reload 不能复位的场景（如 per-window 文件监听），单元测试的 mock 覆盖不到。住在 `apps/editor/integration/scenarios/`，走独立 `integration/vitest.config.ts`。

```bash
pnpm --filter @universe-editor/editor test:integration
```

依赖 `platform` + `workbench-ui` 的 `dist/`（CI 会先 `pnpm build --filter=...`）。

## E2E 冒烟

Playwright + `_electron` 跑**打包产物** `out/`，通过 `window.__E2E__` 探针驱动服务，**不戳 DOM 内部、不 mock 服务**。写 spec / 加探针 / 定优先级的套路见 [`apps/editor/CLAUDE.md`](../../apps/editor/CLAUDE.md) 套路 F；选 fixture / PO 分层 / 踩坑见 [`apps/editor/e2e/CLAUDE.md`](../../apps/editor/e2e/CLAUDE.md)。

### 核心与扩展分离（模块化）

E2E 已按「内核 vs 插件」物理拆分：

- **核心** spec 住 `apps/editor/e2e/specs/`，按领域分子目录（`agents/` / `editor/` / `vim/` / `remote/` …），文件名不带 `smoke.` 前缀，优先级只靠用例标题里的 tag；基线**不激活任何扩展**（fixture 传 `extensions: []`）——冷启动不 spawn tsserver / markdown-LSP，消除大半 LSP-warmup flake。领域目录与归属规则见 [`apps/editor/e2e/CLAUDE.md`](../../apps/editor/e2e/CLAUDE.md)。
- **扩展专属** spec 跟随扩展住 `extensions/<ext>/e2e/`（markdown / typescript / ai / perforce / numbered-bookmarks），各自带 `playwright.config.ts` + `e2e` script + scoped fixture（只激活自己：`extensions: ['@universe-editor/<ext>']`）。**删扩展即删其测试**。
- 少数核心 spec 需某扩展来**搭建**其（核心 UI 的）场景，走 `apps/editor/e2e/fixtures/core*App.ts` scoped fixture（基线 `[]` 之上只加所需扩展），如 `coreGitApp`（dirty-diff / 键位）、`coreTypescriptApp`（引用预览）、`coreMarkdownApp`（跨文件链接定义）。

> 判归属：某能力是**扩展提供**的（LSP 符号/定义/诊断、SCM quick-diff、tsserver 语义）才需 scoped fixture 或迁到扩展目录；markdown/mermaid **预览渲染**与 **ACP/agents** 是**核心**，其 spec 用基线 `[]` 即可。

共享 driver（fixture 工厂 + 6 个 PO + 启动/泄漏门禁）抽在 `packages/e2e-harness`；探针类型契约（`E2EProbe` + `window.__E2E__` 全局）抽在零依赖包 `packages/e2e-contract`（app 与 harness 单一事实源）。少数必须在无窗口 / 无 renderer 时断言的主进程场景另用 `globalThis.__E2E_MAIN__`（如后台模式探针，见 [`backgroundMode/CLAUDE.md`](../../apps/editor/src/main/services/backgroundMode/CLAUDE.md)），它不属于 e2e-contract 契约。

### 最小扩展集启动

harness 的启动 fixture 接收 `extensions: string[]`（扩展 id allowlist），拼进 launch env `UNIVERSE_ENABLED_EXTENSIONS`，扩展宿主 bootstrap 只激活列表内的 **built-in** 扩展 + 核心。**allowlist 只门控 built-in**——用户运行时安装的 vsix（如装 vsix 的核心 spec）始终激活，不受 allowlist 拦截。

### tag 体系

tag 打在**用例级**标题末尾（`@regression` 尤其是单用例级）。**tag 分流策略集中在共享 config**（`packages/e2e-harness/src/playwrightConfig.ts` 的 `grepOptions`）——core 与**每个扩展**用同一套过滤，行为一致（此前扩展跑裸 `playwright test`，其 `@regression` 用例每次都跑，现已统一）。各 npm script 不再传 `--grep`，只翻三个环境变量：`UNIVERSE_E2E_INCLUDE_REGRESSION=1`（把 @regression 并回主趟）、`UNIVERSE_E2E_ONLY_TAG=<tag>`（只跑某 tag，用于 @serial/@regression/@flaky/@perf/@visual 的独立趟）、`UNIVERSE_E2E_ONLY_TAG_INVERT=<正则>`（在 ONLY_TAG 趟上叠加排除，`e2e:smoke` 用它把 @p0∩@serial 的用例挡在并行趟外）。

除 `UNIVERSE_E2E_ONLY_TAG=@serial` 的串行趟自身外，**所有 `ONLY_TAG` 趟都会自动把 `@serial` 并入 `grepInvert`**——专用趟同样是并行趟（CI 的 `@regression` 趟用 2 worker），`@serial` 用例混进去会跨 worker 互抢 OS 剪贴板（案例见 skill `fix-ci-e2e-flake` 116）。新增专用趟无需再手工维护该排除。

**约定：`@p0` 不与 `@serial`/`@flaky`/`@perf`/`@visual` 同标**——smoke 的语义是「可并行的主路径冒烟」；历史反例（`workbench/workspace.spec.ts`）由 `e2e:smoke` 的 INVERT 兜住。

| tag | 含义 | 默认 `pnpm e2e` | `pnpm e2ea` | CI |
|---|---|---|---|---|
| `@p0` | 核心冒烟，失败阻塞 | ✅ | ✅ | 并行趟，Linux shard×2 / Windows shard×4 |
| `@p1` | 一般冒烟，阻塞 | ✅ | ✅ | 并行趟，Linux shard×2 / Windows shard×4 |
| `@regression` | 守护已修复 bug | ❌ 排除（保持轻快） | ✅ 并回 | 单独并行趟，阻塞；Windows 仅 push/nightly 跑，PR 跳过 |
| `@serial` | 跨进程竞态需隔离 | 单独 `--workers=1` 趟 | 同左 | 单独串行趟，仅 shard 1 |
| `@flaky` | headless 偶发（如 DnD） | 排除 | 排除 | `continue-on-error`，不阻塞 |
| `@perf` | 性能观测（启动 / 交互响应），observe-only 不卡预算 | 排除 | 排除 | 写 metrics 工件 |
| `@visual` | 视觉回归 | 排除 | 排除 | 需显式跑（`test:visual`） |

### 命令

```bash
# E2E 入口（core + 所有扩展）；本地未提交改动仅含 core spec 时自动只跑改动文件（见下节）
pnpm e2e                    # 默认：排除 @regression/@serial/@flaky/@perf/@visual；core 额外跑 @serial 趟
pnpm e2e specs/vim         # 显式只跑某个领域目录（相关改动但明确知道影响面时）
pnpm e2e specs/vim/vimChat.spec.ts   # 或只跑单个 spec
pnpm e2e:smoke              # 只跑 @p0 冒烟（ONLY_TAG=@p0 + INVERT 挡 @serial 等 hazard tag），不含扩展 suite
pnpm e2ea                   # 含 @regression 的全量（turbo `e2ea` task，独立缓存条目）
pnpm e2e:force              # 忽略 turbo 缓存强制真跑 e2e（复跑 flaky 用），build 仍走缓存不重复
pnpm e2ea:force             # 同上，含 @regression
pnpm --filter @universe-editor/editor e2e:regression   # 只跑 core @regression
pnpm --filter @universe-editor/editor e2eg "<用例标题>"  # 自由 grep 调试（能选中任意 tag）
pnpm --filter @universe-editor/editor e2e:ui           # 交互调试

# 单个扩展 E2E（改了某扩展代码时，走 turbo 自动 build 宿主+扩展）
pnpm e2e:ext @universe-editor/markdown      # = turbo run e2e --filter …
pnpm e2e:ext @universe-editor/typescript
pnpm e2e:ext @universe-editor/ai
pnpm e2e:ext @universe-editor/perforce
```

> **全量 `pnpm e2e` 走 turbo 缓存**：core（`@universe-editor/editor`）与全部扩展（`./extensions/*` glob，无 `e2e` script 的包自动跳过，加扩展零同步）的 e2e 都是 turbo task，输入未变则**命中缓存直接返回上次结果、不重跑**。缓存 key 已含依赖任务 `editor#build` 的 output hash——改宿主（editor/platform 等上游）会自动令下游所有 e2e 缓存失效重跑，改单个扩展只失效该扩展。`--concurrency=1` 让各 suite **串行**（每个 suite 冷启独立 Electron，并行易触发跨进程资源争抢 flake）；前置 build 命中缓存瞬时跳过，不占串行时间。

> **想无视缓存强制真跑 → `pnpm e2e:force` / `pnpm e2ea:force`**（例如复跑 flaky、或怀疑缓存掩盖问题；`e2ea:force` 含 @regression）。它分两步：先 `turbo run build`（**走缓存**，命中即秒过），再 `turbo run e2e … --force --only`——`--force` 忽略 e2e 缓存强制重跑，`--only` 只执行 e2e task 不执行父 build（否则 `--force` 会把 `editor#build` 也一起重建，造成 build 重复跑）。

> **子包裸跑 e2e 也会自动 build 了**：`pnpm --filter <ext> e2e`（及 `e2ea`/`e2eg`/core 的 `e2e:regression`/`e2e:headed`/`e2e:ui`）的脚本前置了 `scripts/e2e/ensure-e2e-build.mjs`——裸跑时先 `turbo run build --filter=editor... --filter=<self>...` 把宿主 + 被测扩展 + 上游全刷新到最新（命中缓存则秒过），再启动 Playwright，杜绝「跑旧产物假绿/假红」。已在 turbo task 上下文里（根 `pnpm e2e`/`e2e:ext`，探测 `TURBO_HASH`）则跳过，不嵌套第二个 turbo。**与 `pnpm e2e:ext <包>` 的差别**：`e2e:ext` 走 turbo 的 `e2e` task、连 e2e **结果**都进缓存（输入未变直接返回上次结果）；子包裸跑只保证 **build** 新鲜、e2e 每次真跑（适合诊断单 spec、反复调）。core 套件的 `core*App` fixture 激活 git/typescript/markdown，这三个是 editor 的 devDependencies，`--filter=editor...` 的 `...` 已自动带上。

### 本地只跑改动的 spec

`pnpm e2e` / `pnpm e2ea`（根或 apps/editor 内）的入口是 `scripts/e2e/run-e2e.mjs`：当**未提交改动**（staged + unstaged + untracked）全部落在 `apps/editor/e2e/specs/**/*.spec.ts` 时，自动只对改动文件跑「主趟 + `@serial` 趟」（`e2ea` 主趟照常含 `@regression`），几秒到十几秒即可验证；其余情况——fixtures/pages/harness/src 等任何非 core-spec 改动、工作区干净、CI、turbo 任务内——一律回退原全量命令。

- **显式指定 spec / 领域**：`pnpm e2e specs/vim`（整个领域目录）或 `pnpm e2e specs/vim/vimChat.spec.ts`（也接受 `e2e/specs/...`、`apps/editor/e2e/specs/...` 形式，位置参数可多个）——改了 src 但明确知道影响哪个 spec 时跳过 git 检测直接定向跑；路径不存在会直接报错（防拼错假绿）；CI / turbo 任务内此参数被忽略仍全量。
- 部分运行**绕过 turbo** 直接 spawn Playwright：turbo 缓存的 e2e 成功永远是全量成功，语义不被部分运行污染。
- 强制全量：设 `UNIVERSE_E2E_FULL=1`；查看判定结果：`node scripts/e2e/run-e2e.mjs --dry-run`。
- 判定只看未提交改动——已提交（含未推送）的 e2e 改动走全量，turbo 缓存照常生效。
- 与 CI 的关系：本地是**文件级**缩小，CI 是 **suite 级** affected（见下「CI affected 选择性执行」），互不干扰。

### 写 core spec 的两个定位坑

- **断言 quick pick 的行要 scope 到面板**：隐藏视图仍留在 DOM 里，其 `<select>` 的原生 `<option>` 同样匹配 `option` role，且按文档顺序排在 portal 之前——`page.getByRole('option').nth(i)` 会取到它，报错形如 `resolved to <option value="…">` + `unexpected value "hidden"`。用 `workbench.quickInput.dialog.getByRole('option')`。
- **别让真实指针停在会被重排的行上**：`locator.hover()` / `click()` 会把指针留在原地，列表因这次操作重排后，Chromium 会对新落到指针下的行重发 hover。若组件本身"指针悬停即移动焦点"（如 quick pick 行的 `onMouseMove`），这条浏览器行为会顶掉被断言的代码路径，让"有 bug 也照过"。需要只点不指时用 `locator.dispatchEvent('click')`，光标位置改由键盘摆放。

### 外部（marketplace）扩展 E2E

`extensions-external/*`（eslint / pdf / excel-diff）是独立发布的 marketplace 扩展，**不在 pnpm/turbo workspace 内**，走单独一套 e2e。对齐 VSCode 的 `--extensionDevelopmentPath`：**从磁盘目录直接加载 unpacked 扩展跑测**（内核认 `UNIVERSE_USER_EXTENSIONS_DIR` env，fixture 把扩展根 junction 进隔离临时目录），**不打 vsix、不重启 host**。

```bash
pnpm e2e:external    # 建 editor 一次 + 串行跑 eslint/pdf/excel-diff 全部外部 suite
pnpm e2ea:external   # 同上，含 @regression
npm --prefix extensions-external/<ext> run e2e   # 单个外部 suite（runner 会自动先建 editor+host）
```

> 外部扩展 bare-import 解析不到 workspace 里的 harness / `@playwright/test`，故其 `playwright.config.ts` 用**相对 import** 拉 harness dist，且 runner（`scripts/e2e/run-external-e2e.mjs`）从 harness 包解析出**唯一一份** playwright CLI 来 spawn。tag 分流仍复用 `UNIVERSE_E2E_*` env（单一事实源 `grepOptions`）。runner 会先刷新 editor + extension-host 的 build（`turbo`，命中缓存则秒过）再 build 该扩展 `dist/`，故单包裸跑也不会测到旧宿主；根 `e2e:external` 已一次性建好时用 `UNIVERSE_E2E_EDITOR_PREBUILT` 跳过重复。套路详见 `apps/editor/e2e/CLAUDE.md` 的「外部（marketplace）扩展 e2e 套路」。


## CI affected 选择性执行

E2E 在 CI 里**按改动范围选择性执行**，避免插件越多 E2E 越重：

- **PR**：`scripts/e2e/affected-e2e-matrix.mjs` 用 turbo affected（`--filter=...[origin/main]`）算出受影响的 suite，只跑它们。改一个扩展只跑该扩展 E2E；改 `platform` / `e2e-harness`（上游）→ 依赖传递触发全量兜底。
- **main / nightly**：无条件全量（`--all`），防 affected 漏网。nightly 由 `schedule`（`17 18 * * *`）触发，与 push / dispatch 共用同一套全量路径。
- CI 三段式：`detect-affected` 算矩阵 → `e2e`(核心) 按 `core` 门控 → `e2e-extensions` matrix 按 `fromJson(extensions)` 展开，每 suite 按 `prep` 条件化装 vendored tsserver / excel-diff vsix。`detect-affected` 不跑 `pnpm install`（turbo `--dry=json` 只读清单；无本地 turbo 时脚本回退到 lock 版本的 `pnpm dlx`）。
- 核心 E2E 的 shard 矩阵按 OS 分：**Linux 2 shard、Windows 4 shard**（Windows E2E 是成功 run 的关键路径）。PR 上 Windows 跳过 `@regression`（smoke/serial/flaky 保留），push / nightly 全跑。每个 pass 额外输出一份 JSON 报告（`UNIVERSE_E2E_JSON_REPORT`），与 HTML 报告一起按 OS×shard 上传，便于按 spec 统计耗时。
- **bench** 为 observe-only 软任务；PR 仅在 benchmark 输入变更（`apps/editor/src|bench`、`packages/`、`scripts/bench/`、lockfile 等，见 `computeShouldRunBench`）时运行，非 PR 事件由 `--all` 强制运行。
- 核心 scoped fixture 运行时激活 git/typescript/markdown，这三个已声明为 `apps/editor` 的 devDependencies，故 turbo affected 在它们变更时会经依赖图 fanout 到 core（`@universe-editor/editor`），自动触发核心重跑——无需手工维护额外的包清单。
- **外部扩展**（`extensions-external/*`）turbo 看不见，改用 **git path diff**：`affected-e2e-matrix.mjs` 的 `computeExternalMatrix` 算受影响 suite（改某 suite 目录只跑它，改共享基建 editor / e2e-harness / e2e-contract / extension-host / extension-api / scripts/e2e 扇出全部），输出喂 `e2e-external` matrix job。
- **跨仓 ACP 契约**（`acp-contract` job）单独门控：git path diff（`computeShouldRunAcpContract`）命中 `vendor/`（含 submodule 指针 gitlink 变更）、`apps/editor/src/renderer/services/acp/`、main 侧 acpHost / claude|codex Binary|Config、integration 的契约/隔离用例与 `vitest.config.ts`、`scripts/e2e/affected-e2e-matrix.mjs`（含其单测）、CI 自身定义，才跑。该 job 先 `agent:build`，再跑真 fork dist 的 wire 契约——**无网络模型**（app-server 由 fork 自带的本地二进制拉起，故别称其「完全离线」）——然后用 **Node 24** 跑 codex fork 自身的 `typecheck` + 单测（`RUN_E2E_TESTS=false`，跳过需真模型的 e2e）。每条保留行为挂在哪个测试入口（真进程 / 桩 / 缺口）见 skill `update-codex-acp` 的 `.claude/skills/update-codex-acp/references/acceptance-matrix.md`。普通 `docs/`（含本文件）不触发它。

本地预演矩阵：

```bash
node scripts/e2e/affected-e2e-matrix.mjs --base origin/main   # 相对主干算受影响
node scripts/e2e/affected-e2e-matrix.mjs --all                # 全开（等价 main 全量）
```

## 多 worktree / 多 clone 的 turbo 缓存

**git worktree 之间无需任何配置**：turbo ≥ 2.10 原生把 worktree 的本地缓存统一存到主仓库的 `.turbo/cache`（worktree 内运行可见日志 `using shared worktree cache`）。worktree A 跑过的任务，worktree B 在相同输入下直接 `FULL TURBO`。

同机**多个独立 clone**（非 worktree）之间默认各自一份缓存。想共享，设**用户级**环境变量 `TURBO_CACHE_DIR` 指向一个固定绝对路径：

```bash
# Windows（setx 写入用户环境变量，新开的 shell 生效）
setx TURBO_CACHE_DIR "D:\cache\turbo"
# macOS / Linux（写入 ~/.bashrc / ~/.zshrc）
export TURBO_CACHE_DIR="$HOME/.cache/turbo-universe"
```

- **安全性**：turbo 缓存按内容 hash 寻址、并发写安全，多方共享同一目录不会互相污染——hash 不同的条目各存各的，hash 相同意味着输入完全一致、产物可复用。
- **代价**：目录只增不减，磁盘涨了直接删整个目录即可（等于清缓存）。
- 不写进仓库配置（`turbo.json` 的 `cacheDir` 是仓库相对路径且对所有人生效），机器级偏好留给各自的 shell 环境。

## 临时目录策略

测试套件（尤其 e2e）每个用例都要建 workspace / userDataDir / HOME 之类的一次性目录，量级是每轮上千个。默认落 `os.tmpdir()` 时，Windows 上就是 `%TEMP%`——**在用户 profile 内**，登录时 User Profile Service 要遍历它，几十万条目能把登录拖到分钟级。因此临时根被统一收口。

**单一真相源**：`@universe-editor/temp-root`。`scripts/**` 是根目录裸 node 脚本（无构建步骤，解析不到 workspace 包），保留一份等价实现 `scripts/lib/temp-root.mjs`；两份的 `TEMP_PREFIXES` 与默认根算法由 `scripts/__tests__/temp-root-drift.test.mjs` 守护，改一边必须同步另一边。

**根的位置**（`getTempRoot()`）：`UNIVERSE_TMP_ROOT` 环境变量 → win32 且 cwd 在仓库内时取仓库所在卷的 `<volume>/UniverseTmp`（与仓库同卷，临时文件 rename 进仓库不跨卷触发 EXDEV）→ 其余（非 win32、或仓外进程如打包版编辑器，cwd 可能是 System32 之类）一律 `os.tmpdir()`，绝不按 cwd 的卷根建目录。显式配置的 `UNIVERSE_TMP_ROOT` 建不出目录会直接抛错——静默退回 profile 正是要根治的问题；默认根建不出则告警并回退。

**runner 层一次覆盖**，不需要逐个调用点改造：vitest 的 `globalSetup: ['@universe-editor/temp-root/vitest-setup']` 与 e2e 的 `packages/e2e-harness/src/globalSetup.ts` 各建一个运行专属 run 根（`ue-run-*` / `ue-e2e-*`）并写 `TEMP`/`TMP`/`TMPDIR` 与 `UNIVERSE_TMP_RUN_ROOT`。globalSetup 在 worker fork 之前执行，改动被所有 worker 与被拉起的子进程（Electron / git / p4）继承，于是各处 `os.tmpdir()` 自动跟随。整轮结束时删掉整个 run 根，单次运行对临时根是净零的；被 `process.exit()` 跳过的收尾由 `process.once('exit')` 兜底。

> `UNIVERSE_TMP_RUN_ROOT` 是 runner 交接给子进程的显式标记，`mkTempDir` 无条件采信它。没有它就只能从继承来的 `TEMP` 反推，而「反推」对 cwd 落在别的卷上的子进程会失效——它算出的基准根与 run 根不同卷，于是把继承来的 TEMP 判成「不是我们的」，静默写回 profile。

写测试时用 `mkTempDir('<prefix>-')` 取代 `mkdtempSync(join(tmpdir(), ...))`；`scripts/check-temp-root.mjs`（已接入 `pnpm check`）会拒绝裸调 `os.tmpdir()`——它会剥掉行尾注释与字符串字面量再匹配，所以文案里提到 `os.tmpdir()` 不会误报。确属「查询宿主环境描述」而非「我们要写文件」的调用（目前只有 `packages/remote-server` 握手里的 `tmpDir`），在该行加 `temp-root:allow` 注释豁免。

**新增往临时根写东西的调用点，要把前缀登记进 `TEMP_PREFIXES`**——护栏拦得住裸 `tmpdir()`，但拦不住一个没登记的新前缀，它只会让残留无法被清理。`scripts/__tests__/temp-root-drift.test.mjs` 会扫全仓 `mkTempDir('<字面量>-')` 反查漏登记，且已随 `pnpm test:scripts` 接入 `pnpm check`——漏登记在本地就红，不必等 CI。前缀同时也是清理命令的允许清单，所以**只清一级条目里自己建的、且 mtime 超过 TTL 的那些**（目录与散文件都收，剪贴板中转文件 / p4 argfile 这类就写在根一级），绝不递归清空 `os.tmpdir()`。

```bash
pnpm tmp:clean --dry-run                  # 先看会删什么（默认 24h TTL，同时扫临时根与 %TEMP%）
pnpm tmp:clean                            # 实跑，收敛历史残留
pnpm tmp:clean --max-age-hours 0          # 连刚生成的也清（用于人工核对）
```

崩溃 / 强杀（含 turbo 在别的任务失败时取消同级任务）留下的 run 根不会自我回收，由上一条命令按 TTL 兜底。**清空用户 `%TEMP%` 是运维动作，不要写进代码**——清理入口只认 `TEMP_PREFIXES` 里的前缀。

生产代码同样走 `getTempRoot()`：搜索的 listing 缓存（`fileSearchService`）、p4 的 argfile、远端部署的中转包与 `cwd`。编辑器主进程**不设** `UNIVERSE_TMP_ROOT`——否则编辑器内终端会看到被改写的 `$env:TEMP`，那是对用户可见的行为变更。

`TEMP_LIVE_DIR_NAMES` 里的目录名（`universe-editor` 剪贴板暂存树、`universe-editor-file-listings` 搜索缓存）在临时根下**一律跳过**：它们是「建一次、之后只在里面增删」，自身 mtime 创建即冻结，按 TTL 判会被误判成陈旧。缓存自身的回收由各自的模块负责（如 `fileSearchService` 的定期清扫 + 字节预算）。

## flaky 排查

「CI 偶发挂、本地稳过」的排查流程、案例库（含已知环境 flake 登记）全部收敛在 skill **`fix-ci-e2e-flake`**（按需加载）。遇 flaky 先查它，别当回归改产品代码。

## 性能观测（@perf）

性能类 spec 打 `@perf` tag，**observe-only**：只记录指标到工件、不断言预算（CI 共享 runner 噪音太大，硬门禁必然误伤）。CI 在 Linux shard 1 单独跑这一趟（`continue-on-error`），工件上传到 `perf-metrics` artifact。

- **启动性能**：`diagnostics/startupPerformance.spec.ts` 聚合 main + renderer 双端 perf marks，产出 `test-results/startup-metrics.json`（各阶段耗时），供回归追踪。
- **交互响应性报告**：`diagnostics/interactionPerfReport.spec.ts` 用真实可信键鼠把典型编辑手势跑一遍（quick open / 打字 / 大文件滚动 / 切 tab / 撤销重做 / 命令面板 / 搜索 / 资源管理器点击 / 保存），按场景窗口归桶慢交互，产出 `test-results/interaction-perf-report.{json,md}`——Markdown 报告含总览、分类型 p95/p99/max 直方图、每场景慢交互明细（input/processing/present 三段分解 + `recordPerfPhase` 相位与 LoAF 脚本归因 + target/editor 上下文），可直接喂给 agent 定位卡顿。

采集层是常驻的 `IInteractionPerfService`（Event Timing ≥16ms 聚合 + LoAF 归因，慢交互阈值 `performance.responsiveness.warnThresholdMs` 默认 200ms）；热路径想进归因报告，用 `recordPerfPhase(name, fn)` 包一层即可。机制与打点套路见 [`apps/editor/CLAUDE.md`](../../apps/editor/CLAUDE.md) 套路 G。

本地复现交互卡顿 / 给 agent 采集现场：

```bash
pnpm --filter @universe-editor/editor e2eg "drives an editing tour"
# 报告：apps/editor/e2e/test-results/interaction-perf-report.md

# 对着真实文件夹采集（真实 watcher/索引/搜索负载；写操作只落自清理的探针文件）：
UNIVERSE_PERF_WORKSPACE=<目录> pnpm --filter @universe-editor/editor e2eg "drives the editing tour against a user-picked folder"
# 深采（降阈值放大归因）：加 UNIVERSE_PERF_THRESHOLD_MS=50
# 报告：apps/editor/e2e/test-results/interaction-perf-collect.md
```

排查方法论（采集 → 定性 JS 瓶颈 vs 渲染管线 vs 环境噪音 → 优化）收敛在 skill **`analyze-interaction-performance`**（按需加载）。

用户侧的手动排查路径（报告页 / `interactionPerf.log` / 配置项）见 [`docs/user/zh-CN/reference/troubleshooting.md`](../user/zh-CN/reference/troubleshooting.md)。
