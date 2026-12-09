/** Localization stub for the perforce extension. Keys + English defaults
 *  establish the translation contract; ZH_CN provides the current Chinese
 *  surface. Mirrors extensions/git/src/nls.ts (manifest NLS is a separate
 *  mechanism — see package.nls*.json). */

const ZH_CN: Readonly<Record<string, string>> = {
  // client.ts
  'perforce.input.placeholder': '默认 changelist 的提交描述',
  'perforce.group.default': '默认 Changelist',
  'perforce.group.defaultShort': '默认',
  'perforce.group.numbered': '#{0}: {1}',
  'perforce.group.numberedNoDesc': '#{0}',
  'perforce.group.shelved': '已搁置的文件',
  'perforce.group.resolve': '需要合并',
  'perforce.group.reconcile': '改动',
  'perforce.group.reconcile.scanning': '扫描中 {0}/{1}',
  'perforce.group.reconcile.scanPhase': '正在扫描 {0}（{1}/{2}）',
  'perforce.group.reconcile.truncated': '仅显示 {0}/{1}',
  // status-bar busy labels (spinner text during long p4 operations)
  'perforce.busy.edit': '正在签出',
  'perforce.busy.add': '正在标记新增',
  'perforce.busy.delete': '正在标记删除',
  'perforce.busy.revert': '正在还原',
  'perforce.busy.reconcile': '正在收集改动',
  'perforce.busy.submit': '正在提交',
  'perforce.busy.reopen': '正在移动文件',
  'perforce.busy.shelve': '正在搁置',
  'perforce.busy.unshelve': '正在取出搁置',
  'perforce.busy.resolve': '正在解决冲突',
  'perforce.busy.change': '正在更新 changelist',
  'perforce.busy.deleteChangelist': '正在删除 changelist',
  'perforce.busy.deleteShelved': '正在删除搁置的文件',
  'perforce.busy.refresh': '正在刷新',
  'perforce.busy.openChange': '正在打开更改',
  'perforce.busy.openMergeEditor': '正在打开合并编辑器',
  'perforce.busy.sync': '正在拉取',
  'perforce.busy.scan': '正在扫描工作区',
  'perforce.busy.generic': '正在处理',
  // command titles reused at runtime
  'perforce.command.commit': '提交',
  'perforce.command.submit.title': '提交',
  'perforce.command.revertUnchanged.title': '还原未改动的文件',
  'perforce.command.openChange.title': '打开更改',
  'perforce.openChange.tooLarge': '此文件的 Perforce have 版本超过 {0} MiB，无法打开文本差异。',
  'perforce.command.openMergeEditor.title': '在合并编辑器中解决',
  // login prompt
  'perforce.login.prompt': 'Perforce 密码 / ticket',
  // mutating command confirmations + buttons
  'perforce.btn.delete': '标记删除',
  'perforce.delete.confirm': '将 “{0}” 标记为删除？',
  'perforce.delete.confirmMany': '将 {0} 个文件标记为删除？',
  'perforce.btn.revert': '还原',
  'perforce.revert.discardOne': '放弃 “{0}” 的工作区改动？此操作不可撤销。',
  'perforce.revert.discardMany': '放弃 {0} 个文件的工作区改动？此操作不可撤销。',
  'perforce.revert.discardDir': '放弃 “{0}” 下的工作区改动？此操作不可撤销。',
  'perforce.revert.discardDirs': '放弃 {0} 个目录下的工作区改动？此操作不可撤销。',
  'perforce.revert.leaveClHeader': '以下文件将离开 changelist。本地更改将丢失。',
  'perforce.revert.leaveClLine': '{0}  （{1}）',
  'perforce.revert.leaveClMore': '…以及另外 {0} 个',
  'perforce.revert.alsoUnopened': '其余 {0} 个未签出文件的工作区改动也会被丢弃。',
  'perforce.revert.alsoDirUnopened': '此目录下未签出的工作区改动也会被丢弃。',
  'perforce.revert.alsoDirsUnopened': '这些目录下未签出的工作区改动也会被丢弃。',
  'perforce.revert.dirOpenedUnknown':
    '此目录中已签出的文件将离开 changelist（无法列出清单）。本地更改将丢失。',
  'perforce.btn.revertAll': '全部还原',
  'perforce.revertChangelist.confirm': '还原 {0} 中的所有文件？本地更改将丢失。',
  'perforce.btn.submit': '提交',
  'perforce.submit.confirmDefault': '将默认 changelist 提交到 depot？此操作不可撤销。',
  'perforce.submit.confirmNumbered': '将 changelist #{0} 提交到 depot？此操作不可撤销。',
  'perforce.submit.noDescription': '请先填写 changelist 描述。',
  // changelist management / shelve / resolve (Phase 3)
  'perforce.newChangelist.prompt': '新建 changelist 的描述',
  'perforce.reopen.placeholder': '将文件移动到 changelist',
  'perforce.reopen.newChangelist': '新建 Changelist…',
  'perforce.editChangelist.prompt': 'Changelist 描述',
  'perforce.shelve.defaultEmpty': '默认 changelist 没有可搁置的文件。',
  'perforce.shelve.defaultPrompt': '搁置到的新建 changelist 的描述',
  'perforce.btn.unshelve': '取出搁置',
  'perforce.unshelveByNumber.prompt': '要取出搁置的 changelist 编号',
  'perforce.unshelveByNumber.invalid': '请输入数字形式的 changelist 编号。',
  'perforce.unshelveByNumber.confirm':
    '取出 changelist #{0} 的搁置内容？将覆盖其涉及文件的本地副本。',
  'perforce.btn.deleteShelved': '删除搁置',
  'perforce.deleteShelved.confirm': '删除 changelist #{0} 中已搁置的文件？',
  'perforce.deleteShelved.confirmFile': '删除已搁置的文件 “{0}”？',
  'perforce.btn.deleteChangelist': '删除 Changelist',
  'perforce.deleteChangelist.notEmpty':
    'Changelist #{0} 仍有已打开的文件。请先移动或还原它们再删除。',
  'perforce.deleteChangelist.confirm': '删除 changelist #{0}？其中已搁置的文件也会被删除。',
  // resolve（解决冲突）
  'perforce.btn.acceptYours': '接受我的版本',
  'perforce.btn.acceptTheirs': '接受对方的版本',
  'perforce.resolveAcceptYours.confirm': '接受我的版本解决 “{0}”？对方的改动将被丢弃。',
  'perforce.resolveAcceptYours.confirmMany': '接受我的版本解决 {0} 个文件？对方的改动将被丢弃。',
  'perforce.resolveAcceptTheirs.confirm': '接受对方的版本解决 “{0}”？你的本地改动将被丢弃。',
  'perforce.resolveAcceptTheirs.confirmMany':
    '接受对方的版本解决 {0} 个文件？你的本地改动将被丢弃。',
  'perforce.resolve.summary': '已自动合并 {0} 个，{1} 个仍需手动解决。',
  'perforce.resolve.done': '已自动合并 {0} 个文件。',
  'perforce.resolve.still': '{0} 个文件仍需手动解决。',
  'perforce.resolve.completed': '解决冲突完成。',
  'perforce.openMergeEditor.notControlled': '该文件不在 depot 中，无法进行三方合并。',
  'perforce.mergeEditor.yours': '我的版本',
  'perforce.mergeEditor.yoursRev': '我的版本（have #{0}）',
  'perforce.mergeEditor.theirs': '对方的版本',
  'perforce.mergeEditor.theirsRev': '对方的版本（head #{0}）',
  // sync（拉取版本）
  'perforce.syncPick.placeholder': '要拉取哪个版本？（红色项为强制拉取，会覆盖本地文件）',
  'perforce.syncPick.head': '最新版本',
  'perforce.syncPick.changelist': '指定 changelist 时的版本…',
  'perforce.syncPick.date': '指定日期时的版本…',
  'perforce.syncPick.rev': '指定修订号…',
  'perforce.syncPick.forceHead': '强制拉取：最新版本',
  'perforce.syncPick.forceChangelist': '强制拉取：指定 changelist 时的版本…',
  'perforce.syncPick.forceDate': '强制拉取：指定日期时的版本…',
  'perforce.syncPick.forceRev': '强制拉取：指定修订号…',
  'perforce.syncPrompt.changelist': 'Changelist 编号',
  'perforce.syncPrompt.date': '日期（yyyy/mm/dd，可带时间）',
  'perforce.syncPrompt.rev': '修订号',
  'perforce.btn.forceSync': '强制拉取',
  'perforce.btn.forceSyncDeleteUntracked': '强制拉取并删除未跟踪文件',
  'perforce.sync.forceConfirm':
    '强制拉取会覆盖本地文件——即使 Perforce 认为它们已是最新，其中未收集的改动（包括未被跟踪的同名文件）将丢失。目标版本：{0}；未签出的文件会被重置到该版本。范围：{1}。此操作不可撤销。',
  'perforce.sync.forceConfirmDeleteUntracked':
    '强制拉取会覆盖本地文件——即使 Perforce 认为它们已是最新，其中未收集的改动（包括未被跟踪的同名文件）将丢失。选择「删除未跟踪文件」还会删除范围内 depot 不跟踪、且未被 .p4ignore 保护的本地文件。目标版本：{0}；未签出的文件会被重置到该版本。范围：{1}。此操作不可撤销。',
  'perforce.sync.deleteUntrackedUnavailable':
    '删除未跟踪文件需要由 p4delta 执行强制拉取（{0}）；未执行任何操作。',
  'perforce.sync.forcePickTitle':
    '强制拉取将用 depot 版本覆盖勾选的文件，其中未收集的本地修改与未被跟踪的占位文件将丢失，且不可撤销。（黄色 = 有本地修改，紫色 = 未被跟踪的同名文件）',
  'perforce.sync.forcePickOk': '强制拉取所选 ({0})',
  'perforce.sync.failed': '拉取版本失败。{0}',
  'perforce.sync.scopeRefused': '未执行拉取：{0}',
  'perforce.btn.collectChanges': '收集改动',
  // reconcile（收集改动）—— 范围（scope）拦截
  'perforce.act.get': '拉取文件',
  'perforce.act.collect': '收集改动',
  'perforce.act.newChangelist': '收集改动到新 changelist',
  'perforce.act.clean': '清理文件',
  'perforce.scope.outsideTargets':
    '{0} 包含工作区范围未完整覆盖的路径：{1}。这些路径由你明确指定，因此不会被静默裁剪——请选择如何处理。',
  'perforce.scope.refused': '未执行{0}：{1}。未做任何修改。',
  'perforce.scope.unusable': '未执行{0}：工作区范围不可用。{1}',
  'perforce.scope.unusableReason': '请打开工作区范围文件修复它。',
  'perforce.scope.blockedNotice':
    '工作区范围无法解析，日常 Perforce 操作（发现、收集、清理）已暂停：{0}',
  'perforce.scope.btn.obey': '遵守工作区范围',
  'perforce.scope.btn.run': '按所选执行',
  // reconcile 降噪排除（perforce.reconcile.excludeFolders）
  'perforce.noise.coveredTargets':
    '{0} 包含被 reconcile 排除规则隐藏的路径：{1}。这些路径由你明确指定，因此不会被静默裁剪——请选择如何处理。',
  'perforce.noise.btn.skip': '跳过它们',
  'perforce.noise.btn.run': '按所选执行',
  'perforce.reconcile.allExcluded': '所选路径在工作区范围之外，或被排除规则隐藏。',
  'perforce.reconcile.carveFailed': '部分目录无法读取，其中的文件已被跳过。',
  // 预览 → 拉取之间配置改动的提示（仅提示；执行按当时的配置）
  'perforce.sync.previewConfigMoved': '工作区范围在预览之后发生了变化——本次按当前配置执行。',
  // 清理（p4 clean）的破坏性确认：文件清单在**执行那一刻**才重新确定
  'perforce.revert.confirmCurrentRules':
    '本次按当前配置执行：要丢弃的清单在执行时按当时生效的工作区范围与收集排除规则重新确定。',
  'perforce.sync.upToDate': '已是最新版本。',
  'perforce.sync.refusedModified': '{0} 个文件未更新——它们有尚未收集的本地修改',
  'perforce.sync.refusedOverwrite': '{0} 个文件未更新——本地已存在未被跟踪的同名文件，已被跳过',
  'perforce.btn.viewRefusedDiff': '查看差异',
  'perforce.sync.refusedPickDiff': '选择一个文件查看它未收集的本地修改',
  'perforce.sync.refusedNoLocalPath': '无法显示差异：被跳过的文件没有映射到当前工作区。',
  'perforce.sync.unrecognized': '拉取版本没有返回可识别的结果，详情请查看 Perforce 输出。',
  'perforce.sync.applied': '已更新 {0} 个文件',
  'perforce.sync.trackedDeleted': '已同步删除 {0} 个已跟踪文件',
  'perforce.sync.untrackedDeleted': '已删除 {0} 个未跟踪文件',
  'perforce.sync.handoff': '{0} 个文件已交由 p4 同步',
  'perforce.sync.keptOpen': '{0} 个已跳过（正在签出中）',
  'perforce.sync.mustResolve': '{0} 个需要合并',
  // 拉取结束后的系统通知：只新增标题，正文复用上面各终态的 toast 文案
  'perforce.sync.notify.done': '拉取完成',
  'perforce.sync.notify.failed': '拉取失败',
  'perforce.sync.notify.unknown': '拉取结果未知',
  'perforce.btn.resolveNow': '解决冲突',
  'perforce.previewSync.failed': '无法预览将要拉取的内容。',
  'perforce.previewSync.placeholder': '共有 {0} 个文件将被拉取——选择一个可直接打开',
  'perforce.copyDepotPath.notControlled': '该文件不在 depot 中。',
  'perforce.sync.progressTitleHead': '拉取最新版本',
  'perforce.sync.progressTitle': '拉取 {0}',
  'perforce.sync.progressTitlePicked': '拉取所选文件',
  'perforce.sync.progressFiles': '{0} 个文件{1}{2}',
  // 状态栏 sync 进度 tooltip
  'perforce.status.syncing': '正在拉取 {0}',
  'perforce.status.syncCounts': '已拉取 {0} 个文件',
  'perforce.status.syncCurrent': '当前：{0}',
  'perforce.status.syncElapsed': '已耗时 {0}',
  'perforce.status.syncDisk': '磁盘 +{0}',
  'perforce.status.syncDiskTooltip':
    '文件监视观察到的磁盘写入：{0} 个（近似值；监视事件分批上报且可能被截断）',
  'perforce.status.syncTarget': '目标：{0}',
  'perforce.status.lastSyncTarget': '上次拉取：{0}',
  'perforce.status.syncTargetHead': '最新版本',
  'perforce.status.syncTargetPicked': '所选文件',
  'perforce.status.syncTargetChangelist': 'changelist {0}',
  'perforce.status.syncIoTooltip':
    'p4 进程 IO：读取 {0}，写入 {1}，其他 {2}（取自操作系统进程计数器——读/写是 p4 自身的管道与工作区文件 IO，其他是前两者完全看不到的目录/元数据扫描，在不单列它的系统上恒为 0；均不等于落盘量）',
  'perforce.status.syncPhase': '阶段 {0}/{1}：{2}',
  // graph 合并历史（多选查看历史，extension.ts 的 perforce-graph.getChanges）
  'perforce.graph.multiClient': '所选路径不属于同一个 Perforce 工作区，无法合并查看它们的历史。',
  // graph sync（sync to change，extension.ts 的 perforce-graph.syncToChange）
  'perforce.sync.multiClient': '所选文件属于不同的 Perforce 工作区，无法在一次操作中同步。',
  'perforce.graphSync.invalidChange': '无效的变更列表：{0}',
  'perforce.graphSync.noCommonClient':
    '所选路径不属于同一个 Perforce 工作区，无法同步到该变更列表。',
  'perforce.graphSync.timeTravelConfirm':
    '未打开编辑的文件将回到变更列表 {0} 时的状态；已签出的文件受服务器保护，不受影响。',
  'perforce.graphSync.emptyScope': '没有可用的同步范围：请求未携带任何有效路径。',
  'perforce.btn.confirmSync': '确认同步',
  'perforce.btn.cancel': '取消',
  // 取消在飞操作前的二次确认（extension.ts 的 confirmAndCancelBusy）
  'perforce.btn.stopOperation': '停止操作',
  'perforce.cancelBusy.confirm':
    '{0} —— 要停止吗？已完成的部分会保留，未完成的保持原状；本工作区里其它正在进行的 p4 操作也会一并停止。',
  // 他人占用（Explorer 灰字）
  'perforce.deco.occupied.tooltip': '他人占用——{0} 打开着此文件',
  'perforce.deco.behind.tooltip': '远端有更新——服务器已到 {0}',
  // p4Error.ts
  'perforce.btn.openOutput': '打开 Perforce 输出',
  'perforce.error.offline': 'Perforce 服务器不可达——请检查连接与 P4PORT',
  'perforce.error.sessionExpired': '会话已过期——请重新登录',
  'perforce.error.notLoggedIn': '尚未登录 Perforce 服务器',
  'perforce.error.noClient': '未找到 Perforce 工作区（client）——请检查 P4CLIENT / P4CONFIG',
  'perforce.error.noCli': '未找到 p4 命令行工具——请安装 Helix Core CLI 后重试',
  // sync / resolve guidance (classifySyncError)
  'perforce.error.clobber':
    '文件有未收集的本地修改。可以用强制拉取覆盖（会丢失这些修改），或者先收集修改',
  'perforce.error.mustResolve': '文件存在未解决的冲突，请先解决冲突后再同步',
  'perforce.error.upToDate': '已是最新版本',
  'perforce.error.noSuchFile': '文件不在 depot 中或不在当前 client 视图内',
  // status bar
  'perforce.status.offline': '离线',
  'perforce.status.notLoggedIn': '未登录',
  'perforce.status.tooltip': 'Perforce：{0} · {1} 个已打开',
  'perforce.status.openGraph': '打开 Perforce 图谱',
  'perforce.status.cancelTooltip': '{0} —— 点击可确认取消',
  // 状态栏扫描进度 tooltip
  'perforce.status.scanning': '正在扫描工作区 {0}',
  'perforce.status.scanCounts': '已扫描 {0} 个目录 / 待扫描 {1} 个',
  'perforce.status.scanPhase': '阶段 {0}/{1}：{2}',
  'perforce.status.scanCurrent': '当前：{0}',
  'perforce.status.scanCurrentRoot': '当前：工作区根目录',
  'perforce.status.scanDrift': '已发现 {0} 个差异文件 · 已耗时 {1}',
  'perforce.status.clickToCancel': '点击可确认取消',
  // 状态栏修订（#have / #head）
  'perforce.status.revAdded': '新增',
  'perforce.status.revAddedTooltip': '新文件，尚未提交到 depot',
  'perforce.status.revTooltip': '本机修订 #{0}，服务器 head 修订 #{1}',
  'perforce.status.revTooltipBehind': '本机修订 #{0}，服务器已到 #{1} —— 点击拉取此文件的最新版本',
  'perforce.status.revHeadTooltip': '服务器 head 修订 {0}',
  'perforce.status.revHaveTooltip': '本机修订 #{0}',
  // 切换工作区（client）
  'perforce.switchClient.placeholder': '切换到 Perforce 工作区（client）',
  'perforce.switchClient.none': '无法列出 Perforce client。请检查连接并先登录。',
  // timeline (file history)
  'perforce.timeline.providerLabel': 'Perforce 历史',
  'perforce.timeline.pendingChanges': '待定更改',
  'perforce.timeline.openComparison': '打开比较',
  'perforce.timeline.secondsAgo': '{0} 秒前',
  'perforce.timeline.minutesAgo': '{0} 分钟前',
  'perforce.timeline.hoursAgo': '{0} 小时前',
  'perforce.timeline.daysAgo': '{0} 天前',
  'perforce.timeline.weeksAgo': '{0} 周前',
  'perforce.timeline.monthsAgo': '{0} 个月前',
  'perforce.timeline.yearsAgo': '{0} 年前',
  // swarm (P4 Code Review)
  'perforce.command.swarm.requestReview.title': '发起新的 Swarm 审核…',
  'perforce.swarm.notConfigured':
    '尚未配置 Swarm。请设置 perforce.swarm.enabled 与 perforce.swarm.url。',
  'perforce.swarm.ping.ok': '已连接到 Swarm：{0}。',
  'perforce.swarm.error.unauthorized': 'Swarm 认证失败。请登录 Perforce 后重试。',
  'perforce.swarm.btn.login': '登录',
  'perforce.swarm.error.generic': 'Swarm 请求失败：{0}',
  'perforce.swarm.status.tooltip': '打开 Swarm 审核',
  'perforce.swarm.status.count': '{0} 个审核需要你处理',
  'perforce.swarm.status.none': '没有需要你处理的审核',
  'perforce.swarm.requestReview.clPrompt': '要审核的 changelist（编号，或 “default”）',
  'perforce.swarm.requestReview.descPrompt': '审核描述',
  'perforce.swarm.requestReview.reviewersPrompt': '审核人（逗号分隔，可选）。以 ! 前缀表示必选。',
  'perforce.swarm.requestReview.shelveFailed': '无法为审核搁置该 changelist（是否为空？）。',
  'perforce.swarm.requestReview.created': '已创建 Swarm 审核 #{0}。',
  'perforce.swarm.updateReview.clPrompt': '要为本审核重新搁置的 changelist（编号，或 “default”）',
  'perforce.swarm.updateReview.done': '已更新 Swarm 审核 #{0}。',
  'perforce.swarm.updateReview.enterId': '输入审核编号…',
  'perforce.swarm.updateReview.pickPlaceholder': '选择要用 changelist {0} 更新的 Swarm 审核',
  'perforce.swarm.updateReview.noneAuthored': '你没有进行中的审核——请输入要更新的审核编号',
  'perforce.swarm.updateReview.idPrompt': '要更新的 Swarm 审核编号',
  // agent chat context（提示输入的 `#` 列表；changelist 部分在 chatContext.ts）
  'perforce.chat.changelist.label': 'Perforce Changelist…',
  'perforce.chat.changelist.description': '把一个待定或最近提交的 changelist 加入对话',
  'perforce.chat.changelist.empty': '没有可加入的 changelist。',
  'perforce.chat.changelist.placeholder': '选择 changelist',
  'perforce.chat.state.pending': '待定',
  'perforce.chat.state.submitted': '已提交',
  'perforce.chat.swarm.label': 'Swarm Review…',
  'perforce.chat.swarm.description': '把一个 Helix Swarm 代码审核加入对话',
  'perforce.chat.swarm.empty': '没有可加入的 Swarm 审核。',
  'perforce.chat.swarm.placeholder': '选择 Swarm 审核',
  // p4delta managed copy (perforce.p4delta.autoInstall / the install command)
  'perforce.p4delta.installed': '已安装 p4delta {0}。',
  'perforce.p4delta.updated': '已安装 p4delta {0}（原为 {1}）。',
  'perforce.p4delta.install.title': '正在安装 p4delta',
  'perforce.p4delta.install.showLog': '显示日志',
  'perforce.p4delta.install.upToDate': 'p4delta {0} 已是当前版本。',
  'perforce.p4delta.install.failed': '无法安装 p4delta：{0}',
  'perforce.p4delta.install.throttled': '刚刚检查过，请稍后再试',
  'perforce.p4delta.install.noStorage': '此宿主没有扩展存储目录，无法安装托管的 p4delta。',
  'perforce.p4delta.install.unsupportedPlatform':
    'p4delta 没有为当前平台发布构建。请自行安装并设置 perforce.p4delta.path。',
  // 版本被准入门槛拒绝时的唯一一次警告（低于最低版本 / 读不出版本）
  'perforce.p4delta.version.older':
    'p4delta {0}（{1}）低于要求的 {2}，正在使用原生 p4。请升级 p4delta，或将 perforce.p4delta.path 指向更新的版本。',
  'perforce.p4delta.version.unreadable':
    '无法确认 {0} 处的 p4delta 版本（要求至少 {1}），正在使用原生 p4。请升级 p4delta，或将 perforce.p4delta.path 指向更新的版本。',
  // 「显示 p4delta 信息」命令：当前生效的副本（版本 / 来源 / 完整路径）
  'perforce.p4delta.info.found': 'p4delta {0}（{1}）— {2}',
  'perforce.p4delta.info.noVersion': 'p4delta 位于 {0}（{1}）；--version 没有给出答案。',
  'perforce.p4delta.info.notFound':
    '没有找到可用的 p4delta，正在使用原生 p4 命令。原因见 Perforce 输出频道。',
  'perforce.p4delta.info.disabled': 'p4delta 已被 perforce.p4delta.enabled 关闭。',
  // p4delta 运行日志（extension.ts 的 openLog / 打开最近一次日志）
  'perforce.p4deltaLog.noRun':
    '找不到与这次拉取关联的 p4delta 运行——没有这条历史记录，或这条记录里没有运行引用。',
  'perforce.p4deltaLog.noStorage':
    '此宿主没有扩展存储目录，p4delta 运行日志不会落盘。P4delta 输出频道里仍有实时诊断。',
  'perforce.p4deltaLog.missing': '该 p4delta 运行日志已不在磁盘上（可能已被保留策略清理）。',
  'perforce.p4deltaLog.snapshot': '这次运行尚未结束——打开的是刚刚抓取的快照。',
}

const useZhCn = (process.env.UNIVERSE_DISPLAY_LOCALE ?? '').toLowerCase().startsWith('zh')

export function localize(
  key: string,
  defaultMessage: string,
  vars?: Record<string, unknown>,
): string {
  const template = (useZhCn ? ZH_CN[key] : undefined) ?? defaultMessage
  if (!vars) return template
  return template.replace(/\{([^}]+)\}/g, (match, rawKey) => {
    const k = String(rawKey).trim()
    const v = vars[k]
    return v === undefined ? match : String(v)
  })
}
