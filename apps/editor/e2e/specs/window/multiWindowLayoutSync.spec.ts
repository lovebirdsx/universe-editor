/*---------------------------------------------------------------------------------------------
 *  Multi-window GLOBAL layout sync smoke test (@p1).
 *
 *  两个窗口共享同一个 state.json（GLOBAL scope）：
 *   - workbench.layoutSizes（侧栏/底栏尺寸）
 *   - workbench.viewCustomizations（视图归属 / 生成容器）
 *
 *  验证一个窗口的修改会实时广播到另一个窗口，并且两个窗口对同一 key 的
 *  并发修改通过原子 merge 合并而不是用各自启动快照整包互相覆盖；落盘后重载
 *  窗口仍恢复两边的修改。
 *--------------------------------------------------------------------------------------------*/

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../../fixtures/electronApp.js'
import { waitForProbeServiceable } from '../../pages/WorkbenchPO.js'
import type { Page } from '@playwright/test'

const TREE_VIEW = 'workbench.view.explorer.tree'
const TIMELINE_VIEW = 'workbench.view.timeline.main'
const DEFAULT_TREE_CONTAINER = 'workbench.view.explorer'

async function waitForWindowReady(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
  )
  await page.evaluate(() => window.__E2E__!.whenRestored())
  await page.evaluate(() => window.__E2E__!.whenBootstrapFocusSettled())
  await waitForProbeServiceable(page)
}

test.describe('@p1 multi-window GLOBAL layout sync', () => {
  test.use({
    workspaceSeeder: {
      seed() {
        // The primary window only needs a folder; both windows share GLOBAL state.
      },
    },
  })

  test('layout sizes and view customizations sync live and merge across two windows', async ({
    electronApp,
    workbench,
    page,
    scratchDir,
  }) => {
    test.setTimeout(120_000)
    await waitForWindowReady(page)

    const secondFolder = scratchDir('universe-editor-e2e-multiwindow-b-').replace(/\\/g, '/')
    const newWindow = electronApp.waitForEvent('window')
    await workbench.openFolderInNewWindow(secondFolder)
    const pageB = await newWindow
    await pageB.waitForLoadState('domcontentloaded')
    await waitForWindowReady(pageB)
    await expect
      .poll(() => pageB.evaluate(() => window.__E2E__!.getCurrentWorkspacePath()), {
        timeout: 8_000,
      })
      .toBe(secondFolder)

    // Each window edits a different size field; both edits must survive and
    // reach the other window without reload.
    await page.evaluate(() => window.__E2E__!.setLayoutSize('sidebar', 333))
    await expect
      .poll(() => pageB.evaluate(() => window.__E2E__!.getLayoutSizes().sidebar), {
        timeout: 5_000,
      })
      .toBe(333)

    await pageB.evaluate(() => window.__E2E__!.setLayoutSize('panel', 255))
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getLayoutSizes().panel), {
        timeout: 5_000,
      })
      .toBe(255)
    await expect
      .poll(() => pageB.evaluate(() => window.__E2E__!.getLayoutSizes().sidebar))
      .toBe(333)

    // Each window moves a different view to an empty location, generating its
    // own container; the two generated ids must stay distinct.
    await page.evaluate((viewId) => window.__E2E__!.moveViewToLocation(viewId, 1), TREE_VIEW)
    const treeContainer = await page.evaluate(async (viewId) => {
      for (let i = 0; i < 100; i++) {
        const id = window.__E2E__!.getViewContainerByViewId(viewId)
        if (id && id !== 'workbench.view.explorer') return id
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return window.__E2E__!.getViewContainerByViewId(viewId)
    }, TREE_VIEW)
    expect(treeContainer).toBeDefined()
    expect(treeContainer).not.toBe(DEFAULT_TREE_CONTAINER)
    if (!treeContainer) throw new Error('tree view did not move to a generated container')

    await pageB.evaluate((viewId) => window.__E2E__!.moveViewToLocation(viewId, 2), TIMELINE_VIEW)
    const timelineContainer = await pageB.evaluate(async (viewId) => {
      for (let i = 0; i < 100; i++) {
        const id = window.__E2E__!.getViewContainerByViewId(viewId)
        if (id && id !== 'workbench.view.explorer') return id
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return window.__E2E__!.getViewContainerByViewId(viewId)
    }, TIMELINE_VIEW)
    expect(timelineContainer).toBeDefined()
    expect(timelineContainer).not.toBe(DEFAULT_TREE_CONTAINER)
    expect(timelineContainer).not.toBe(treeContainer)
    if (!timelineContainer) throw new Error('timeline view did not move to a generated container')

    // Live propagation in both directions.
    await expect
      .poll(
        () =>
          pageB.evaluate((viewId) => window.__E2E__!.getViewContainerByViewId(viewId), TREE_VIEW),
        {
          timeout: 5_000,
        },
      )
      .toBe(treeContainer)
    await expect
      .poll(
        () =>
          page.evaluate(
            (viewId) => window.__E2E__!.getViewContainerByViewId(viewId),
            TIMELINE_VIEW,
          ),
        { timeout: 5_000 },
      )
      .toBe(timelineContainer)

    await page.evaluate(() => window.__E2E__!.flushViewCustomizationsSave())
    await pageB.evaluate(() => window.__E2E__!.flushViewCustomizationsSave())
    await page.evaluate(() => window.__E2E__!.flushLayoutSave())
    await pageB.evaluate(() => window.__E2E__!.flushLayoutSave())

    const userDataDir = await electronApp.evaluate(({ app }) => app.getPath('userData'))
    const statePath = join(userDataDir, 'state.json')
    await expect
      .poll(() => {
        try {
          const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
            'workbench.layoutSizes'?: { sizes?: { sidebar?: number; panel?: number } }
            'workbench.viewCustomizations'?: {
              viewLocations?: Record<string, string>
              generatedContainers?: Record<string, unknown>
            }
          }
          return {
            sidebar: state['workbench.layoutSizes']?.sizes?.sidebar,
            panel: state['workbench.layoutSizes']?.sizes?.panel,
            tree: state['workbench.viewCustomizations']?.viewLocations?.[TREE_VIEW],
            timeline: state['workbench.viewCustomizations']?.viewLocations?.[TIMELINE_VIEW],
            generated: Object.keys(state['workbench.viewCustomizations']?.generatedContainers ?? {})
              .length,
          }
        } catch {
          return undefined
        }
      })
      .toEqual({
        sidebar: 333,
        panel: 255,
        tree: treeContainer,
        timeline: timelineContainer,
        generated: 2,
      })

    // Reload the second window: both windows' changes must be restored from disk.
    const loaded = pageB.waitForEvent('load')
    void pageB
      .evaluate(() => void window.__E2E__!.runCommand('workbench.action.reloadWindow'))
      .catch(() => {})
    await loaded
    await waitForWindowReady(pageB)

    await expect
      .poll(() => pageB.evaluate(() => window.__E2E__!.getLayoutSizes()))
      .toEqual({ sidebar: 333, secondarySidebar: 300, panel: 255 })
    await expect
      .poll(() =>
        pageB.evaluate((viewId) => window.__E2E__!.getViewContainerByViewId(viewId), TREE_VIEW),
      )
      .toBe(treeContainer)
    await expect
      .poll(() =>
        pageB.evaluate((viewId) => window.__E2E__!.getViewContainerByViewId(viewId), TIMELINE_VIEW),
      )
      .toBe(timelineContainer)

    expect(
      await pageB.evaluate(
        (id) => window.__E2E__!.getViewContainerIdsByLocation(1).includes(id),
        treeContainer,
      ),
    ).toBe(true)
    expect(
      await pageB.evaluate(
        (id) => window.__E2E__!.getViewContainerIdsByLocation(2).includes(id),
        timelineContainer,
      ),
    ).toBe(true)
  })
})
