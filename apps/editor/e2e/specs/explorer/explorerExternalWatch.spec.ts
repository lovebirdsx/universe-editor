/*---------------------------------------------------------------------------------------------
 *  Explorer auto-detects files created out-of-band (e.g. a shell
 *  `echo hello > test.txt`). The file watcher should surface the new file in the
 *  tree without any user action. Repro for "Explorer can't detect externally
 *  created files".
 *
 *  The two-window case guards the real regression: the file watcher is per-window,
 *  so opening a second window on a different folder must not tear down the first
 *  window's watch — both windows keep detecting their own external files.
 *
 *  The watcher-recovery block guards the Windows host crash fix: killing the
 *  watcher utility process must restart it, replay every window's subscriptions
 *  and backfill files created during the gap; rapidly changing exclude/focus must
 *  not crash the host at all. The watcher PID is read from THIS app's
 *  app.getAppMetrics() only — never from a system-wide process scan, which could
 *  hit the user's own running editor.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { test, expect } from '../../fixtures/electronApp.js'
import { evaluateWhenRestored, waitForProbeServiceable } from '../../pages/WorkbenchPO.js'
import type { ElectronApplication, Page } from '@playwright/test'

const WATCHER_SERVICE_NAME = 'universe-editor-file-watcher'

async function waitForProbe(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
  )
  await evaluateWhenRestored(page)
  await waitForProbeServiceable(page)
}

/** file-watcher utility 进程（本 app 内，可能有短暂 0/2 个的过渡态）。 */
function readWatcherMetrics(electronApp: ElectronApplication): Promise<{ pid: number }[]> {
  return electronApp.evaluate(({ app }, serviceName) => {
    return app
      .getAppMetrics()
      .filter((m) => m.serviceName === serviceName || m.name === serviceName)
      .map((m) => ({ pid: m.pid }))
  }, WATCHER_SERVICE_NAME)
}

/** 等到本 app 恰好只有一个 watcher utility 进程，返回其 pid。 */
async function waitForSingleWatcherPid(app: ElectronApplication): Promise<number> {
  let pid: number | undefined
  await expect
    .poll(
      async () => {
        const metrics = await readWatcherMetrics(app)
        pid = metrics.length === 1 ? metrics[0]?.pid : undefined
        return pid
      },
      { timeout: 15_000 },
    )
    .toBeDefined()
  return pid!
}

test.describe('@p1 explorer external file detection', () => {
  test('a file created externally appears in the tree automatically @regression', async ({
    workbench,
    scratchDir,
  }) => {
    // scratchDir, not a hand-rolled mkdtemp + rm: this directory is opened as
    // the workspace, so the watcher pins its root and a test-body delete races
    // handles the app still owns. Cleanup here runs after closeApp.
    const tmpDir = scratchDir('ue2-extwatch-')
    await fs.writeFile(path.join(tmpDir, 'existing.txt'), 'seed')

    await workbench.waitForRestored()
    await workbench.openWorkspace(tmpDir)

    await expect
      .poll(() => workbench.getContextKey<boolean>('sideBarVisible'), { timeout: 5000 })
      .toBe(true)

    // Tree has rendered the workspace; the seed file is visible.
    await expect(
      workbench.page.locator('[role="treeitem"]', { hasText: 'existing.txt' }),
    ).toBeVisible({ timeout: 5000 })

    // Out-of-band creation, mimicking `echo hello > test.txt` from a shell — no
    // editor command involved.
    await fs.writeFile(path.join(tmpDir, 'created-externally.txt'), 'hello')

    // The watcher must surface it without any user interaction.
    await expect(
      workbench.page.locator('[role="treeitem"]', { hasText: 'created-externally.txt' }),
    ).toBeVisible({ timeout: 8000 })
  })

  test('both windows keep detecting their own external files @regression', async ({
    electronApp,
    workbench,
    scratchDir,
  }) => {
    const dirA = scratchDir('ue2-extwatch-a-')
    const dirB = scratchDir('ue2-extwatch-b-')
    await fs.writeFile(path.join(dirA, 'seed-a.txt'), 'seed')
    await fs.writeFile(path.join(dirB, 'seed-b.txt'), 'seed')

    // Window A opens folder A.
    await workbench.waitForRestored()
    await workbench.openWorkspace(dirA)
    await expect(
      workbench.page.locator('[role="treeitem"]', { hasText: 'seed-a.txt' }),
    ).toBeVisible({ timeout: 5000 })

    // Window B opens folder B in a new window — this used to steal A's watch.
    const newWindow = electronApp.waitForEvent('window')
    await workbench.openFolderInNewWindow(dirB)
    const pageB = await newWindow
    await waitForProbe(pageB)
    await expect(pageB.locator('[role="treeitem"]', { hasText: 'seed-b.txt' })).toBeVisible({
      timeout: 8000,
    })

    // External creation in both folders.
    await fs.writeFile(path.join(dirA, 'created-in-a.txt'), 'hello')
    await fs.writeFile(path.join(dirB, 'created-in-b.txt'), 'hello')

    // Each window must surface its own new file without any user interaction.
    await expect(
      workbench.page.locator('[role="treeitem"]', { hasText: 'created-in-a.txt' }),
    ).toBeVisible({ timeout: 8000 })
    await expect(pageB.locator('[role="treeitem"]', { hasText: 'created-in-b.txt' })).toBeVisible({
      timeout: 8000,
    })
  })
})

/** 精确匹配单行标签（避免 `^x$` 里 dot 通配等误配）。 */
function treeRow(page: Page, label: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return page.locator('[role="treeitem"]', { hasText: new RegExp(`^${escaped}$`) })
}

async function isWatchArmed(page: Page): Promise<boolean> {
  return page.evaluate(() => window.__E2E__!.isWorkspaceWatchArmed())
}

test.describe('explorer watcher recovery', () => {
  // 冷启即挂一个临时工作区；两个用例各自拿到全新的一份。
  test.use({
    workspaceSeeder: {
      seed(dir: string) {
        mkdirSync(path.join(dir, 'packages', 'platform'), { recursive: true })
        writeFileSync(path.join(dir, 'seed-a.txt'), 'seed')
        writeFileSync(path.join(dir, 'seed.txt'), 'seed')
        writeFileSync(path.join(dir, 'packages', 'platform', 'index.ts'), 'export {}\n')
      },
    },
  })

  test('killing the watcher utility process restarts it and backfills both windows @regression', async ({
    electronApp,
    workbench,
    launchWorkspace,
    scratchDir,
  }) => {
    test.setTimeout(120_000)
    const dirA = launchWorkspace!.dir
    const dirB = scratchDir('ue2-watchrecover-b-')
    await fs.writeFile(path.join(dirB, 'seed-b.txt'), 'seed')

    // 窗口 A 随冷启直接打开 dirA；窗口 B 另开 dirB。
    await workbench.waitForRestored()
    await expect(treeRow(workbench.page, 'seed-a.txt')).toBeVisible({ timeout: 8000 })

    const newWindow = electronApp.waitForEvent('window')
    await workbench.openFolderInNewWindow(dirB)
    const pageB = await newWindow
    await waitForProbe(pageB)
    await expect(treeRow(pageB, 'seed-b.txt')).toBeVisible({ timeout: 8000 })

    // 两个窗口都 arm 之后，才只启动了一个共享的 watcher utility 进程。
    await expect.poll(() => isWatchArmed(workbench.page), { timeout: 15_000 }).toBe(true)
    await expect.poll(() => isWatchArmed(pageB), { timeout: 15_000 }).toBe(true)
    const oldPid = await waitForSingleWatcherPid(electronApp)

    // 只终止本 app 的这一个 PID（getAppMetrics 只返回本 Electron 实例的进程）；
    // 不做全系统进程名扫描，避免碰到用户正在运行的另一个编辑器。
    process.kill(oldPid, 'SIGKILL')
    // 紧凑轮询旧进程消失，以便把写入落在 300ms 重启窗口内。
    await expect
      .poll(async () => (await readWatcherMetrics(electronApp)).some((m) => m.pid === oldPid), {
        timeout: 10_000,
        intervals: [25, 50, 100, 250],
      })
      .toBe(false)

    // 崩溃窗口内写入：新订阅建立时这些文件已存在，因此收不到 create 事件，
    // 只能在订阅重放 ack 后的 resync/onDidRestart 补读里出现。
    await fs.writeFile(path.join(dirA, 'during-gap-a.txt'), 'hello')
    await fs.writeFile(path.join(dirB, 'during-gap-b.txt'), 'hello')

    let newPid: number | undefined
    await expect
      .poll(
        async () => {
          const metrics = await readWatcherMetrics(electronApp)
          newPid = metrics.length === 1 ? metrics[0]?.pid : undefined
          return newPid !== undefined && newPid !== oldPid
        },
        { timeout: 20_000 },
      )
      .toBe(true)
    expect(newPid).not.toBe(oldPid)

    // 两个窗口都要靠重扫补上崩溃窗口里的文件。
    await expect(treeRow(workbench.page, 'during-gap-a.txt')).toBeVisible({ timeout: 15_000 })
    await expect(treeRow(pageB, 'during-gap-b.txt')).toBeVisible({ timeout: 15_000 })

    // 新 host 接管后，实时事件仍必须工作（不是只有补读可用）。
    await fs.writeFile(path.join(dirA, 'after-restart-a.txt'), 'hello')
    await expect(treeRow(workbench.page, 'after-restart-a.txt')).toBeVisible({ timeout: 15_000 })
  })

  test('rapid exclude/focus reconfiguration keeps watching on the same host @regression', async ({
    electronApp,
    workbench,
    launchWorkspace,
    page,
  }) => {
    test.setTimeout(90_000)
    const dir = launchWorkspace!.dir
    test.skip(process.platform !== 'win32', '验证 Windows 后端的订阅生命周期')

    await workbench.waitForRestored()
    await expect(treeRow(page, 'seed.txt')).toBeVisible({ timeout: 8000 })
    await expect.poll(() => isWatchArmed(page), { timeout: 15_000 }).toBe(true)
    const pidBefore = await waitForSingleWatcherPid(electronApp)

    // 快速连续改 exclude/focus（同一个 tick，不 await）：main 侧合并 re-subscribe，
    // Windows host 需要原位替换 ignore matcher / 订阅而不重建或崩溃。
    // 全用 Memory 层，测试不落用户设置文件。
    await page.evaluate(() => {
      const e2e = window.__E2E__!
      e2e.updateConfigValue('workspace.focusEnabled', true)
      e2e.updateConfigValue('workspace.focusFolders', ['packages'])
      e2e.updateConfigValue('workspace.focusFolders', [])
      e2e.updateConfigValue('files.watcherExclude', { '**/node_modules/**': true })
      e2e.updateConfigValue('files.watcherExclude', { '**/dist/**': true })
      e2e.updateConfigValue('workspace.focusFolders', ['packages'])
      e2e.updateConfigValue('workspace.focusFolders', [])
      e2e.updateConfigValue('files.watcherExclude', {})
    })
    // 500ms 静默窗后的合并订阅落定；PID 必须不变 —— 变了就是 host 自然崩溃重启。
    await expect.poll(() => isWatchArmed(page), { timeout: 20_000 }).toBe(true)
    await expect
      .poll(async () => (await readWatcherMetrics(electronApp)).map((m) => m.pid), {
        timeout: 10_000,
      })
      .toEqual([pidBefore])

    // 重配置之后 create / rename / delete 仍旧实时可见。
    await fs.writeFile(path.join(dir, 'live-created.txt'), 'hello')
    await expect(treeRow(page, 'live-created.txt')).toBeVisible({ timeout: 10_000 })

    await fs.rename(path.join(dir, 'live-created.txt'), path.join(dir, 'live-renamed.txt'))
    await expect(treeRow(page, 'live-renamed.txt')).toBeVisible({ timeout: 10_000 })
    await expect(treeRow(page, 'live-created.txt')).toHaveCount(0)

    await fs.rm(path.join(dir, 'live-renamed.txt'))
    await expect(treeRow(page, 'live-renamed.txt')).toHaveCount(0, { timeout: 10_000 })

    // 整场重配置 + 文件操作都没有重启 watcher utility 进程。
    expect((await readWatcherMetrics(electronApp)).map((m) => m.pid)).toEqual([pidBefore])
  })
})
