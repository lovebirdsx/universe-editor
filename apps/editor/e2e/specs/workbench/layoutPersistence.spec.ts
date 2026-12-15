/*---------------------------------------------------------------------------------------------
 *  Layout persistence smoke test (@p1).
 *
 *  验证 sidebar 宽度在重启后被正确恢复：
 *  通过预写 state.json（userData 目录）绕开保存步骤，直接测试 restore 路径。
 *
 *  测试边界
 *  - 侧栏/底栏尺寸是 profile-global 的（存在 state.json），visible 等布局状态是
 *    workspace-scoped 的（需要等 main 侧 workspace hydration 落地后才能读到）。
 *    为了不阻塞首屏，reconcileFromStorage() 在 React 挂载后异步执行
 *    （见 main.tsx）。因此 whenReady() 之后 sizes 可能仍是默认值 240，需要 poll
 *    等待 reconcile 落地。
 *  - reconcile 落地后 sizes.sidebar 变为 400，且 WorkbenchLayout 的 effect 会
 *    命令式 resize Allotment，DOM 侧栏宽度收敛到 400。
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  ENABLED_EXTENSIONS_ENV,
  INITIAL_SETTINGS,
  INITIAL_STATE,
  launchElectron,
  mkTempDir,
} from '@universe-editor/e2e-harness'
import { URI } from '@universe-editor/platform'
import { MAIN_ENTRY, APP_ROOT, closeApp } from '../../fixtures/electronApp.js'
import { expectNoLeaks } from '../../pages/WorkbenchPO.js'

const SAVED_SIDEBAR_PX = 400

/** Pane sizes are profile-global (VSCode sideBar.size / panel.size parity). */
const SEEDED_GLOBAL_SIZES = {
  'workbench.layoutSizes': {
    sizes: { sidebar: SAVED_SIDEBAR_PX, secondarySidebar: 300, panel: 200 },
  },
}

/** Pre-seeded workspace-scoped layout state (`workspaces/<id>.json`). */
const SEEDED_WORKSPACE_STATE = {
  'workbench.layout': {
    visible: {
      activityBar: true,
      sideBar: true,
      secondarySideBar: false,
      editorArea: true,
      panel: true,
      statusBar: true,
    },
  },
}

function workspaceIdFromUri(uriString: string): string {
  return createHash('sha1').update(uriString).digest('hex').slice(0, 16)
}

async function launchWithState(userDataDir: string) {
  writeFileSync(join(userDataDir, 'settings.json'), INITIAL_SETTINGS, 'utf8')
  const { ELECTRON_RUN_AS_NODE: _ignored, ...inheritedEnv } = process.env
  const app = await launchElectron({
    args: [MAIN_ENTRY, `--user-data-dir=${userDataDir}`],
    cwd: APP_ROOT,
    env: {
      ...inheritedEnv,
      UNIVERSE_E2E: '1',
      NODE_ENV: inheritedEnv['NODE_ENV'] ?? 'production',
      [ENABLED_EXTENSIONS_ENV]: '',
    },
  })
  // A failing readiness step must not leak the half-dead app (the test body's
  // own closeApp runs only after this helper returns).
  try {
    const page = await app.firstWindow()
    // 等首次导航 commit，避免 evaluate 撞上 "Execution context was destroyed"。
    await page.waitForLoadState('domcontentloaded')
    await page.waitForFunction(() =>
      Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
    )
    // whenReady() resolves as soon as LifecyclePhase.Ready is reached,
    // which happens BEFORE createRoot().render(). Any measurement taken
    // immediately after this call reflects the state at first React render.
    await page.evaluate(() => window.__E2E__!.whenReady())
    return { app, page }
  } catch (err) {
    await closeApp(app)
    throw err
  }
}

test.describe('@p1 layout persistence', () => {
  test('sidebar width is restored from storage on launch', async () => {
    // Self-launched cold boot: leave room for the graceful-close + force-kill
    // teardown under full-suite parallel load (see workbench/viewSizes).
    test.setTimeout(120_000)
    // Bare electron.launch cold start (workspace hydration → reconcile →
    // Allotment DOM settle) is heavy; on 2-core CI runners it can exceed the
    // 30s global timeout. Grant headroom like the other cold-start specs.
    test.slow()
    const userDataDir = mkTempDir('universe-editor-persist-')

    try {
      // Pane sizes live in the profile-global state.json; workspace-scoped
      // visibility goes into workspaces/<id>.json.
      const workspaceDir = join(userDataDir, 'fixture-workspace')
      mkdirSync(workspaceDir, { recursive: true })

      const workspaceUri = URI.file(workspaceDir)
      const workspaceId = workspaceIdFromUri(workspaceUri.toString())
      const sessionState = {
        ...(JSON.parse(INITIAL_STATE) as Record<string, unknown>),
        ...SEEDED_GLOBAL_SIZES,
        'workbench.windowsState': [
          {
            workspace: { folder: workspaceUri.toJSON(), name: basename(workspaceDir) },
            uiState: null,
            devToolsOpen: false,
          },
        ],
      }

      writeFileSync(join(userDataDir, 'state.json'), JSON.stringify(sessionState, null, 2))
      mkdirSync(join(userDataDir, 'workspaces'), { recursive: true })
      writeFileSync(
        join(userDataDir, 'workspaces', `${workspaceId}.json`),
        JSON.stringify(SEEDED_WORKSPACE_STATE, null, 2),
      )

      const { app, page } = await launchWithState(userDataDir)
      try {
        // ── Service level ──────────────────────────────────────────────────────
        // reconcileFromStorage() runs AFTER mount and waits for workspace
        // hydration, so poll until the persisted sidebar width lands (not an
        // immediate read — that would still be the default 240 right after mount).
        await expect
          .poll(async () => (await page.evaluate(() => window.__E2E__!.getLayoutSizes())).sidebar, {
            timeout: 15_000,
          })
          .toBe(SAVED_SIDEBAR_PX)

        // ── DOM level ──────────────────────────────────────────────────────────
        // Allotment's distributeEmptySpace greedily fills the first pane to its
        // maxSize on initial layout. WorkbenchLayout corrects this via
        // allotmentRef.resize() inside a setTimeout(0) fired from useEffect.
        // We poll until the sidebar settles at the saved width.
        await expect
          .poll(
            async () => {
              const w = await page.evaluate(() => {
                const el = document.querySelector('[data-testid="part-sidebar"]')
                return el ? Math.round(el.getBoundingClientRect().width) : null
              })
              return w
            },
            { timeout: 15_000 },
          )
          .toBeGreaterThan(SAVED_SIDEBAR_PX - 20)

        const sidebarWidth = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="part-sidebar"]')
          return el ? Math.round(el.getBoundingClientRect().width) : null
        })
        expect(sidebarWidth).toBeLessThan(SAVED_SIDEBAR_PX + 20)
        await expectNoLeaks(page)
      } finally {
        await closeApp(app)
      }
    } finally {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
})
