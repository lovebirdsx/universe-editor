/*---------------------------------------------------------------------------------------------
 *  View drag/move + persistence smoke test (@p0).
 *
 *  验证 VSCode 范式的 view↔container 重映射：
 *   1. 通过 IViewDescriptorService 把一个 view 移动到另一个 container，查询立即反映新归属。
 *   2. 重载窗口后（全局布局持久化，跨工作区共享），view 仍然停留在被移动到的 container。
 *
 *  通过 window.__E2E__ 探针直接驱动服务，绕开 DnD 的鼠标几何，专注验证
 *  数据模型 + 持久化这条主链路。
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '@playwright/test'
import { rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ENABLED_EXTENSIONS_ENV,
  INITIAL_SETTINGS,
  INITIAL_STATE,
  launchElectron,
  mkTempDir,
} from '@universe-editor/e2e-harness'
import { MAIN_ENTRY, APP_ROOT, closeApp } from '../../fixtures/electronApp.js'
import { expectNoLeaks, evaluateWhenRestored } from '../../pages/WorkbenchPO.js'

const SEARCH_VIEW = 'workbench.view.search.results'
const EXPLORER_CONTAINER = 'workbench.view.explorer'
const SEARCH_CONTAINER = 'workbench.view.search'

function seedUserSettings(userDataDir: string): void {
  writeFileSync(join(userDataDir, 'settings.json'), INITIAL_SETTINGS, 'utf8')
}

function fsPathToUriComponents(fsPath: string) {
  const forwardSlash = fsPath.replace(/\\/g, '/')
  const path = forwardSlash.startsWith('/') ? forwardSlash : '/' + forwardSlash
  return { scheme: 'file', authority: '', path, query: '', fragment: '' }
}

/** Seed state.json so the app restores a single window into `folder`. */
function seedGlobalState(userDataDir: string, folder: string): void {
  const folderComponents = fsPathToUriComponents(folder)
  const name = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder
  writeFileSync(
    join(userDataDir, 'state.json'),
    JSON.stringify(
      {
        ...(JSON.parse(INITIAL_STATE) as Record<string, unknown>),
        'workbench.windowsState': [
          { workspace: { folder: folderComponents, name }, uiState: null, devToolsOpen: false },
        ],
      },
      null,
      2,
    ),
  )
}

async function waitForRestored(page: import('@playwright/test').Page): Promise<void> {
  await page.waitForFunction(() =>
    Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
  )
  await evaluateWhenRestored(page)
}

async function launchWithState(userDataDir: string) {
  seedUserSettings(userDataDir)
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
    await page.waitForLoadState('domcontentloaded')
    await waitForRestored(page)
    return { app, page }
  } catch (err) {
    await closeApp(app)
    throw err
  }
}

test.describe('@p0 view move persistence', () => {
  test('a moved view stays in its new container after a window reload', async () => {
    // Self-launched cold boot: leave room for the graceful-close + force-kill
    // teardown under full-suite parallel load (see workbench/viewSizes).
    test.setTimeout(120_000)
    const userDataDir = mkTempDir('universe-editor-viewmove-')
    const workspaceFolder = mkTempDir('universe-editor-ws-viewmove-')
    try {
      seedGlobalState(userDataDir, workspaceFolder)
      const { app, page } = await launchWithState(userDataDir)
      try {
        // Default home: search view lives in the search container.
        const before = await page.evaluate(
          (id) => window.__E2E__!.getViewContainerByViewId(id),
          SEARCH_VIEW,
        )
        expect(before).toBe(SEARCH_CONTAINER)

        // Move it into the Explorer container and persist.
        await page.evaluate(
          ({ view, container }) => window.__E2E__!.moveViewsToContainer([view], container),
          { view: SEARCH_VIEW, container: EXPLORER_CONTAINER },
        )
        const afterMove = await page.evaluate(
          (id) => window.__E2E__!.getViewContainerByViewId(id),
          SEARCH_VIEW,
        )
        expect(afterMove).toBe(EXPLORER_CONTAINER)

        const explorerViews = await page.evaluate(
          (id) => window.__E2E__!.getViewIdsByContainer(id),
          EXPLORER_CONTAINER,
        )
        expect(explorerViews).toContain(SEARCH_VIEW)

        await page.evaluate(() => window.__E2E__!.flushViewCustomizationsSave())

        // Layout customizations are profile-global (VSCode views.customizations
        // parity), so the save must land in state.json — not the workspace bucket.
        const globalState = JSON.parse(
          readFileSync(join(userDataDir, 'state.json'), 'utf8'),
        ) as Record<string, unknown>
        expect(globalState['workbench.viewCustomizations']).toMatchObject({
          viewLocations: { [SEARCH_VIEW]: EXPLORER_CONTAINER },
        })

        // Reload the window; restore should re-home the view in Explorer.
        const loaded = page.waitForEvent('load')
        void page
          .evaluate(() => void window.__E2E__!.runCommand('workbench.action.reloadWindow'))
          .catch(() => {})
        await loaded
        await waitForRestored(page)

        await expect
          .poll(
            () => page.evaluate((id) => window.__E2E__!.getViewContainerByViewId(id), SEARCH_VIEW),
            { timeout: 5000 },
          )
          .toBe(EXPLORER_CONTAINER)
        await expectNoLeaks(page)
      } finally {
        await closeApp(app)
      }
    } finally {
      for (const dir of [workspaceFolder, userDataDir]) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
        } catch {
          /* best-effort */
        }
      }
    }
  })

  test('moving a view to a location generates a recyclable container', async () => {
    test.setTimeout(120_000)
    const userDataDir = mkTempDir('universe-editor-viewgen-')
    const workspaceFolder = mkTempDir('universe-editor-ws-viewgen-')
    try {
      seedGlobalState(userDataDir, workspaceFolder)
      const { app, page } = await launchWithState(userDataDir)
      try {
        // ViewContainerLocation.SecondarySideBar === 1.
        const secondaryBefore = await page.evaluate(() =>
          window.__E2E__!.getViewContainerIdsByLocation(1),
        )

        await page.evaluate((id) => window.__E2E__!.moveViewToLocation(id, 1), SEARCH_VIEW)

        const secondaryAfter = await page.evaluate(() =>
          window.__E2E__!.getViewContainerIdsByLocation(1),
        )
        expect(secondaryAfter.length).toBe(secondaryBefore.length + 1)

        const host = await page.evaluate(
          (id) => window.__E2E__!.getViewContainerByViewId(id),
          SEARCH_VIEW,
        )
        expect(secondaryAfter).toContain(host)

        // Move the view back to its default home → generated container recycles.
        await page.evaluate(
          ({ view, container }) => window.__E2E__!.moveViewsToContainer([view], container),
          { view: SEARCH_VIEW, container: SEARCH_CONTAINER },
        )
        const secondaryEnd = await page.evaluate(() =>
          window.__E2E__!.getViewContainerIdsByLocation(1),
        )
        expect(secondaryEnd.length).toBe(secondaryBefore.length)
        await expectNoLeaks(page)
      } finally {
        await closeApp(app)
      }
    } finally {
      for (const dir of [workspaceFolder, userDataDir]) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
        } catch {
          /* best-effort */
        }
      }
    }
  })

  test('clicking the Activity Bar icon opens the generated container @regression', async () => {
    test.setTimeout(120_000)
    const userDataDir = mkTempDir('universe-editor-viewclick-')
    const workspaceFolder = mkTempDir('universe-editor-ws-viewclick-')
    try {
      seedGlobalState(userDataDir, workspaceFolder)
      const { app, page } = await launchWithState(userDataDir)
      try {
        // SideBar location (0) → a generated container holding only this view.
        await page.evaluate((id) => window.__E2E__!.moveViewToLocation(id, 0), SEARCH_VIEW)
        const host = await page.evaluate(
          (id) => window.__E2E__!.getViewContainerByViewId(id),
          SEARCH_VIEW,
        )
        expect(host).toBeDefined()
        expect(host).not.toBe(SEARCH_CONTAINER)

        // The default active container is still Explorer. Before the fix the
        // click reopened the view's static home (Search), leaving the generated
        // container — and therefore the clicked icon — without visible effect.
        await page.getByTestId(`activitybar-item-${host}`).click()

        await expect
          .poll(() => page.evaluate(() => window.__E2E__!.getActiveViewContainerId(0)), {
            timeout: 5000,
          })
          .toBe(host)
        await expectNoLeaks(page)
      } finally {
        await closeApp(app)
      }
    } finally {
      for (const dir of [workspaceFolder, userDataDir]) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
        } catch {
          /* best-effort */
        }
      }
    }
  })

  test('merging a view container folds all its views into the target and persists', async () => {
    test.setTimeout(120_000)
    const userDataDir = mkTempDir('universe-editor-viewmerge-')
    const workspaceFolder = mkTempDir('universe-editor-ws-viewmerge-')
    try {
      seedGlobalState(userDataDir, workspaceFolder)
      const { app, page } = await launchWithState(userDataDir)
      try {
        // Default home: each container owns exactly its own view.
        const explorerBefore = await page.evaluate(
          (id) => window.__E2E__!.getViewIdsByContainer(id),
          EXPLORER_CONTAINER,
        )
        const searchBefore = await page.evaluate(
          (id) => window.__E2E__!.getViewIdsByContainer(id),
          SEARCH_CONTAINER,
        )
        expect(searchBefore).toContain(SEARCH_VIEW)

        // Merge the Search container into the Explorer container (drag-to-centre).
        await page.evaluate(
          ({ source, target }) => window.__E2E__!.mergeViewContainerInto(source, target),
          { source: SEARCH_CONTAINER, target: EXPLORER_CONTAINER },
        )

        // Explorer now holds both containers' views; Search is left empty.
        const explorerAfter = await page.evaluate(
          (id) => window.__E2E__!.getViewIdsByContainer(id),
          EXPLORER_CONTAINER,
        )
        expect(explorerAfter).toEqual([...explorerBefore, ...searchBefore])
        const searchAfter = await page.evaluate(
          (id) => window.__E2E__!.getViewIdsByContainer(id),
          SEARCH_CONTAINER,
        )
        expect(searchAfter).toEqual([])

        await page.evaluate(() => window.__E2E__!.flushViewCustomizationsSave())

        // Reload; the merged layout must survive (global layout persistence).
        const loaded = page.waitForEvent('load')
        void page
          .evaluate(() => void window.__E2E__!.runCommand('workbench.action.reloadWindow'))
          .catch(() => {})
        await loaded
        await waitForRestored(page)

        await expect
          .poll(
            () =>
              page.evaluate((id) => window.__E2E__!.getViewIdsByContainer(id), EXPLORER_CONTAINER),
            { timeout: 5000 },
          )
          .toEqual([...explorerBefore, ...searchBefore])
        await expectNoLeaks(page)
      } finally {
        await closeApp(app)
      }
    } finally {
      for (const dir of [workspaceFolder, userDataDir]) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
        } catch {
          /* best-effort */
        }
      }
    }
  })
})
