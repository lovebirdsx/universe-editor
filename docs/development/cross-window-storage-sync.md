# 跨窗口 GLOBAL 存储同步（布局定制 / 窗格尺寸）

多个窗口共享 main 进程里的同一份 `state.json`（`StorageScope.GLOBAL`），但每个窗口各有独立的
`MainStorageService` 与 renderer 服务实例。若各窗口把启动时读到的整包快照直接 `set` 回
`workbench.viewCustomizations` / `workbench.layoutSizes`，后写者会覆盖先写者的修改，其它窗口也
收不到变更。当前机制由三层组成。

## 1. 契约（`packages/platform/src/storage/storageService.ts`）

`IStorageService` 增加两个可选能力（只有真实跨进程后端实现；测试/内存实现可缺失，调用方 feature-detect）：

- `onDidChangeValue?: Event<StorageValueChange>`：其它窗口改写 GLOBAL key 后触发，只携带 `{ key, scope }`；
  订阅方重新读取 canonical 值并合并本地未落盘修改。
- `mergeGlobal?(key, patch): Promise<unknown>`：在 host 侧原子合并并落盘，返回合并后的 canonical 值；
  `patch === null` 删除整个 key。补丁语义为 RFC 7396 风格：plain object 递归合并、`null` 删除嵌套 key、
  数组与原值替换（`apps/editor/src/shared/storage/mergePatch.ts` 的 `applyMergePatch` / `diffMergePatch`）。

IPC 无需额外样板：`ProxyChannel` 自动把 `on*` 属性桥接为事件、其余方法桥接为 call。

## 2. Main 侧广播与串行化（`storageMainService.ts`）

- 模块级 `storagePeers: WeakMap<Storage, Set<MainStorageService>>` 按共享 backend 维护活着的窗口实例；
  `set`/`remove`/`mergeGlobal` 完成后向除自身外的 peer fire `onDidChangeValue`，`dispose()` 注销 peer。
- 模块级 `mergeQueues: WeakMap<Storage, Promise<void>>` 把同一 backend 上所有窗口的 `mergeGlobal`
  read-modify-write 串行化，避免并发补丁在 `get` 与 `set` 之间互相丢失。
- WORKSPACE 作用域不广播（`workbench.views` / `workbench.layout` / `workbench.viewStates` 仍是各窗口
  按当前工作区切换，不在本机制范围）。

## 3. Renderer 侧基准快照与差量合并

`ViewDescriptorService` / `LayoutService` 各自维护：

- `_globalBase`：上一次已知的 canonical 快照（加载、合并返回值或远端广播读回后更新）。
- `_globalChain`：把「初次读取 / 防抖 flush / 广播 refresh」串成单队列，避免读写交错。
- 本地保存不再整包 `set`：计算 `diffMergePatch(_globalBase, 本地序列化)` 得到最小补丁，调用
  `mergeGlobal(key, patch)`；返回 canonical 后先更新 `_globalBase`，再把 await 期间新发生的本地修改
  （`diff(current, after)`）重放到 canonical 上，必要时循环再合并一次。无 `mergeGlobal` 的测试 stub
  退回整包 `set`。
- 收到 `onDidChangeValue` 时在队列内 `get` 最新 canonical：若无本地 pending 差异直接应用；若有，则计算
  `diff(_globalBase, local)` 并 `applyMergePatch(remote, localPatch)` 得到远端 + 本地未落盘修改的视图，
  保留 pending 继续防抖落盘。`reset()` 用 `mergeGlobal(key, null)` 清掉整个 GLOBAL key。

## 数据形态注意点

- `workbench.viewCustomizations.generatedContainers` 持久化为 `Record<id, {location, order}>`（旧数组
  形态仍可被 `normalizeCustomizations` 读取）。改成 id 键 map 是为了让递归 merge 能按生成容器逐项合并，
  并允许用 `null` 删除单个容器。
- 生成容器 id 的计数器初值带每实例随机基数（`<tag>.<random+counter>`），同时从持久化 id 解析最大值
  抬升计数，避免两个窗口同时拖到空白处生成同名容器互相覆盖。
- 尺度的 canonical 可以是部分字段（例如只有 `{sidebar, panel}`）；读取时 `normalizeLayoutSizes`
  以 `INITIAL_SIZES` 补齐默认值，写回仍是差量补丁，因此不会用默认值覆盖其它窗口改过的字段。
- 启动对账先同步清空旧 WORKSPACE bucket，再等待 hydration 与异步读回，读回只叠加存储字段；这样在
  对账等待期间用户做的折叠/尺寸/显隐操作不会被迟到的 load 清掉。

## 验证

- 单测：`apps/editor/src/main/services/storage/__tests__/storageMainService.test.ts`（广播、并发 merge
  串行化）、`ViewDescriptorService.test.ts` / `LayoutService.test.ts` 的多窗口分支（实时同步、并发合
  并、pending 保护、生成容器唯一、reset 传播）。
- e2e：`apps/editor/e2e/specs/window/multiWindowLayoutSync.spec.ts`（两个真实窗口互改尺寸与视图归属，
  校验实时广播、state.json 同时保留两边改动、重载恢复）。
