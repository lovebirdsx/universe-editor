import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, expect } from '../../fixtures/electronApp.js'

const fileName = 'layout.txt'

test.use({
  workspaceSeeder: {
    seed(dir) {
      writeFileSync(join(dir, fileName), 'after\n')
    },
  },
})

test('switches text diff layouts and remembers the selection on reopen @p1', async ({
  electronApp,
  launchWorkspace,
  page,
  workbench,
}) => {
  if (!launchWorkspace) throw new Error('workspace seeder did not run')
  const path = launchWorkspace.file(fileName)
  await workbench.waitForRestored()
  const userDataDir = await electronApp.evaluate(({ app, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.setContentSize(1280, 740)
    return app.getPath('userData')
  })
  if (await workbench.getContextKey<boolean>('sideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSidebarVisibility')
  }
  if (await workbench.getContextKey<boolean>('secondarySideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSecondarySidebarVisibility')
  }

  const openDiff = () =>
    workbench.runCommand('_workbench.openDiff', {
      title: fileName,
      originalUri: pathToFileURL(path).toString(),
      original: 'before\n',
      modified: 'after\n',
      pinned: true,
    })
  const trigger = page
    .locator('[data-group-active="true"]')
    .getByRole('button', { name: 'Diff View Layout' })
  const menu = page.getByRole('menu', { name: 'Diff View Layout' })
  const option = (name: string) => menu.getByRole('menuitemradio', { name, exact: true })

  await openDiff()
  await trigger.click()
  await expect(option('Automatic (Currently Side by Side)')).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  await workbench.runCommand('workbench.action.splitEditorRight')
  await expect.poll(() => workbench.getEditorGroupCount()).toBe(2)
  await trigger.click()
  await expect(option('Automatic (Currently Inline)')).toBeChecked()
  await option('Side by Side').click()

  await trigger.click()
  await expect(option('Side by Side')).toBeChecked()
  await expect(menu).toHaveAttribute('data-effective-layout', 'sideBySide')
  await option('Automatic').click()
  await trigger.click()
  await expect(option('Automatic (Currently Inline)')).toBeChecked()
  await option('Inline').click()

  await expect
    .poll(() => readFileSync(join(userDataDir, 'settings.json'), 'utf8'))
    .toMatch(/"diffEditor\.layout"\s*:\s*"inline"/)
  await workbench.runCommand('workbench.action.closeAllEditors')
  await expect(page.getByRole('button', { name: 'Diff View Layout' })).toHaveCount(0)
  await openDiff()
  await trigger.click()
  await expect(option('Inline')).toBeChecked()
  await expect(menu).toHaveAttribute('data-effective-layout', 'inline')
  await page.keyboard.press('Escape')

  await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), path)
  await expect.poll(() => workbench.getActiveEditorUri()).toMatch(/^file:/)
  await expect(trigger).toHaveCount(0)
})
