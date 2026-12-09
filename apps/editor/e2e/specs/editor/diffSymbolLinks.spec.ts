import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import type { E2EFixtures } from '@universe-editor/e2e-harness'
import { getResourceComparisonKey, normalizePlatform, URI } from '@universe-editor/platform'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'
import { setVimEnabled } from '../../pages/vimHelpers.js'
import { activateMainWindow, waitForAuxWindow } from '../../pages/auxiliaryWindow.js'

const SOURCE = [
  'export function helper() {',
  '  return 1',
  '}',
  '',
  'export const local = helper()',
  '',
  'export interface Shape { draw(): number }',
  'export class Square implements Shape {',
  '  draw() { return 2 }',
  '}',
  'export const paint = (s: Shape) => s.draw()',
  '',
  'import { remote } from "./remote"',
  'export const result = remote()',
  '',
].join('\n')
const BASELINE = SOURCE.replace('return 1', 'return 0')
const UNSAVED = `// Unsaved comment\n\n${SOURCE}`
const CONSUMER = [
  'import { helper } from "./lib"',
  '',
  'export const first = helper()',
  'export const second = helper()',
  '',
].join('\n')
const GUTTER_BASELINE = 'export const first = 1\nexport const deleted = 2\nexport const last = 3\n'
const GUTTER_MODIFIED = GUTTER_BASELINE.replace('export const deleted = 2\n', '')

async function clickSymbol(
  page: Page,
  side: 'original' | 'modified',
  lineNumber: number,
  column: number,
  gesture: 'link' | 'click' | 'contextmenu' = 'link',
): Promise<void> {
  const point = await page.waitForFunction(
    ({ side, lineNumber, column }) =>
      window.__E2E__!.getActiveDiffTextPoint(side, lineNumber, column),
    { side, lineNumber, column },
    { timeout: 10_000 },
  )
  const { x, y } = (await point.jsonValue())!
  await point.dispose()
  if (gesture !== 'link') {
    await page.mouse.click(x, y, { button: gesture === 'contextmenu' ? 'right' : 'left' })
    return
  }
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.down(modifier)
  try {
    await page.mouse.click(x, y)
  } finally {
    await page.keyboard.up(modifier)
  }
}

async function waitForTypescript(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.hasSymbolLocationProviders('typescript')), {
      timeout: 20_000,
    })
    .toBe(true)
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          window.__E2E__!.getStatusBarEntries().some(({ text }) => text === '$(bracket)'),
        ),
      { timeout: 30_000 },
    )
    .toBe(true)
}

function clickMenuItem(item: Locator): Promise<void> {
  // Monaco arms mouseup 100 ms after rendering a menu row to ignore the opening click.
  return item.click({ delay: 120 })
}

test.use({
  workspaceSeeder: {
    seed(dir) {
      writeFileSync(join(dir, 'lib.ts'), SOURCE)
      writeFileSync(join(dir, 'main.ts'), CONSUMER)
      writeFileSync(join(dir, 'gutter.ts'), GUTTER_MODIFIED)
      writeFileSync(join(dir, 'remote.ts'), 'export function remote() { return 1 }\n')
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }))
    },
  },
})

async function openUnsavedDiff({
  page,
  workbench,
  launchWorkspace,
}: Pick<E2EFixtures, 'page' | 'workbench' | 'launchWorkspace'>) {
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  await workbench.waitForRestored()
  await workbench.waitForBootstrapFocusSettled()
  const sourceUri = URI.file(launchWorkspace.file('lib.ts')).toString()
  await workbench.runCommand('_workbench.openDiff', {
    title: 'lib.ts',
    originalUri: sourceUri,
    original: BASELINE,
    modified: SOURCE,
    openableUri: sourceUri,
    liveModified: true,
    pinned: true,
  })
  await waitForTypescript(page)
  await expect
    .poll(() => page.evaluate((text) => window.__E2E__!.setActiveDiffModifiedText(text), UNSAVED))
    .toBe(true)
  const diffUri = await workbench.getActiveEditorUri()
  expect(diffUri).toMatch(/^diff:/)
  return diffUri
}

test('Ctrl/Cmd+click navigates in a working-tree diff and peeks references @p1', async ({
  page,
  workbench,
  launchWorkspace,
}) => {
  test.slow()
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  await workbench.waitForRestored()

  // Leave enough room for the baseline pane instead of Monaco's narrow inline diff.
  if (await workbench.getContextKey<boolean>('sideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSidebarVisibility')
  }
  if (await workbench.getContextKey<boolean>('secondarySideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSecondarySidebarVisibility')
  }
  const sourcePath = launchWorkspace.file('lib.ts')
  const sourceResource = URI.file(sourcePath)
  const sourceUri = sourceResource.toString()
  const platform = normalizePlatform(process.platform)
  const sourceKey = getResourceComparisonKey(sourceResource, platform)
  const consumerKey = getResourceComparisonKey(URI.file(launchWorkspace.file('main.ts')), platform)
  const resourceKey = (uri: string | undefined) =>
    uri === undefined ? undefined : getResourceComparisonKey(URI.parse(uri), platform)
  await workbench.runCommand('_workbench.openDiff', {
    title: 'lib.ts',
    originalUri: sourceUri,
    original: BASELINE,
    modified: SOURCE,
    openableUri: sourceUri,
    liveModified: true,
    pinned: true,
  })

  await waitForTypescript(page)

  const diffUri = await workbench.getActiveEditorUri()
  expect(diffUri).toMatch(/^diff:/)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()?.modified))
    .toBe(SOURCE)
  expect(
    await page.evaluate((text) => window.__E2E__!.setActiveDiffModifiedText(text), UNSAVED),
  ).toBe(true)

  // Both positions have moved by two lines, so disk text cannot answer the click.
  await clickSymbol(page, 'modified', 7, 24)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified')), {
      timeout: 15_000,
    })
    .toEqual({ lineNumber: 3, column: 17 })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  expect(readFileSync(sourcePath, 'utf8')).toBe(SOURCE)

  await clickSymbol(page, 'original', 5, 24)
  expect(await page.evaluate(() => window.__E2E__!.getActiveDiffCursor('original'))).toEqual({
    lineNumber: 5,
    column: 24,
  })
  expect(await page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified'))).toEqual({
    lineNumber: 3,
    column: 17,
  })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)

  // Wait for tsserver to index the consumer before opening the one-shot references result.
  await expect
    .poll(
      async () => {
        const refs = await page.evaluate(
          (uri) => window.__E2E__!.getReferences(uri, 3, 19),
          sourceUri,
        )
        return refs.map(resourceKey)
      },
      { timeout: 20_000 },
    )
    .toContain(consumerKey)
  await clickSymbol(page, 'modified', 3, 19)
  const peekState = async () => {
    const state = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    if (!state) return state
    const { focusedUri, previewUri, ...position } = state
    return { ...position, focusedKey: resourceKey(focusedUri), previewKey: resourceKey(previewUri) }
  }
  await expect
    .poll(peekState, { timeout: 15_000 })
    .toMatchObject({ focusedKey: sourceKey, previewKey: sourceKey })
  const references = page.getByRole('tree', { name: 'References', exact: true })
  await references.getByRole('treeitem', { name: /symbols? in main\.ts,/ }).click()
  await references.getByRole('treeitem', { name: /in main\.ts on line 3 at column 22$/ }).click()
  await expect.poll(peekState, { timeout: 10_000 }).toMatchObject({
    focusedKey: consumerKey,
    focusedLine: 3,
    previewKey: consumerKey,
    previewLine: 3,
  })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  expect(await page.evaluate(() => window.__E2E__!.isReferencePeekFocused())).toBe(true)

  await page.keyboard.press('Enter')
  await expect
    .poll(async () => resourceKey(await workbench.getActiveEditorUri()), { timeout: 10_000 })
    .toBe(consumerKey)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()))
    .toMatchObject({ startLineNumber: 3, startColumn: 22 })
})

test('F12 navigates and Back and Forward restore both sides of a definition jump in the same diff @regression', async ({
  page,
  workbench,
  launchWorkspace,
}) => {
  test.slow()
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  await workbench.waitForRestored()

  const previousUri = URI.file(launchWorkspace.file('main.ts')).toString()
  await workbench.runCommand('_workbench.openDiff', {
    title: 'main.ts',
    originalUri: previousUri,
    original: '',
    modified: CONSUMER,
    pinned: true,
  })
  const previousDiff = await workbench.getActiveEditorUri()
  expect(previousDiff).toMatch(/^diff:/)

  const sourceUri = URI.file(launchWorkspace.file('lib.ts')).toString()
  await workbench.runCommand('_workbench.openDiff', {
    title: 'lib.ts',
    originalUri: sourceUri,
    original: BASELINE,
    modified: SOURCE,
    openableUri: sourceUri,
    liveModified: true,
    pinned: true,
  })
  const diffUri = await workbench.getActiveEditorUri()
  expect(diffUri).toMatch(/^diff:/)
  expect(diffUri).not.toBe(previousDiff)

  await waitForTypescript(page)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()?.modified))
    .toBe(SOURCE)
  expect(
    await page.evaluate((text) => window.__E2E__!.setActiveDiffModifiedText(text), UNSAVED),
  ).toBe(true)

  const cursor = () => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified'))
  const origin = { lineNumber: 7, column: 24 }
  const definition = { lineNumber: 3, column: 17 }
  expect(await cursor()).not.toEqual(origin)
  await clickSymbol(page, 'modified', origin.lineNumber, origin.column, 'click')
  await page.keyboard.press('F12')
  await expect.poll(cursor, { timeout: 15_000 }).toEqual(definition)

  await workbench.runCommand('workbench.action.goBack')
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  await expect.poll(cursor).toEqual(origin)

  await page.keyboard.press('Alt+F12')
  await expect(page.getByRole('tree', { name: 'References' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tree', { name: 'References' })).toHaveCount(0)
  expect(await workbench.getContextKey('canGoForward')).toBe(true)
  await workbench.runCommand('workbench.action.goForward')
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  await expect.poll(cursor).toEqual(definition)

  // Leave the live Diff, then replay into its remounted modified pane.
  await workbench.runCommand('workbench.action.goBack')
  await workbench.runCommand('workbench.action.goBack')
  expect(await workbench.getActiveEditorUri()).toBe(previousDiff)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()?.modified))
    .toBe(CONSUMER)
  await workbench.runCommand('workbench.action.goForward')
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  await expect.poll(cursor).toEqual(origin)
})

test('Diff keyboard actions peek definitions and references, navigate to an implementation and open to the side @p1', async ({
  page,
  workbench,
  launchWorkspace,
}) => {
  test.slow()
  const diffUri = await openUnsavedDiff({ page, workbench, launchWorkspace })
  const position = () => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified'))
  const peek = () => page.evaluate(() => window.__E2E__!.getReferencePeekState())

  expect(await workbench.getContextKey('canGoBack')).toBe(false)
  await clickSymbol(page, 'modified', 1, 6, 'click')
  await page.keyboard.press('F12')
  await expect(page.getByText(/No definition found/i).first()).toBeVisible({ timeout: 15_000 })
  expect(await position()).toEqual({ lineNumber: 1, column: 6 })
  expect(await workbench.getContextKey('canGoBack')).toBe(false)

  await clickSymbol(page, 'modified', 7, 24, 'click')
  await page.keyboard.press('Alt+F12')
  await expect.poll(peek, { timeout: 15_000 }).toMatchObject({ previewLine: 3 })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tree', { name: 'References' })).toHaveCount(0)

  await clickSymbol(page, 'modified', 7, 24, 'click')
  await page.keyboard.press('Shift+F12')
  await expect(page.getByRole('tree', { name: 'References' })).toBeVisible({ timeout: 15_000 })
  await expect.poll(peek).toMatchObject({ previewLine: 7 })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tree', { name: 'References' })).toHaveCount(0)
  expect(await workbench.getContextKey('canGoBack')).toBe(false)

  // s.draw() has a single implementation on the unsaved line 11.
  await clickSymbol(page, 'modified', 13, 40, 'click')
  await page.keyboard.press('Control+F12')
  await expect.poll(position, { timeout: 15_000 }).toEqual({ lineNumber: 11, column: 3 })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)

  const sourceGroup = await workbench.getActiveGroupId()
  if (!sourceGroup) throw new Error('Expected the source diff group')
  for (const jump of [
    { originLine: 7, originColumn: 24, targetUri: /\/lib\.ts$/, targetLine: 3 },
    { originLine: 16, originColumn: 25, targetUri: /\/remote\.ts$/, targetLine: 1 },
  ]) {
    await clickSymbol(page, 'modified', jump.originLine, jump.originColumn, 'click')
    await page.keyboard.press('Control+k')
    await page.keyboard.press('F12')
    await expect.poll(() => workbench.getEditorGroupCount()).toBe(2)
    await expect.poll(() => workbench.getActiveEditorUri()).toMatch(jump.targetUri)
    const destGroup = await workbench.getActiveGroupId()
    expect(destGroup).not.toBe(sourceGroup)
    const atTarget = async () => {
      await expect.poll(() => workbench.getActiveEditorUri()).toMatch(jump.targetUri)
      await expect.poll(() => workbench.getActiveGroupId()).toBe(destGroup)
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()))
        .toMatchObject({ startLineNumber: jump.targetLine, startColumn: 17 })
    }
    const backToSource = async () => {
      await workbench.runCommand('workbench.action.goBack')
      await expect.poll(() => workbench.getActiveEditorUri()).toBe(diffUri)
      await expect.poll(() => workbench.getActiveGroupId()).toBe(sourceGroup)
      await expect
        .poll(position)
        .toEqual({ lineNumber: jump.originLine, column: jump.originColumn })
    }
    await atTarget()
    await backToSource()
    await workbench.runCommand('workbench.action.goForward')
    await atTarget()
    await backToSource()
  }
})

test('Diff menu targets the right-clicked symbol and reflects a user shortcut; F1 and Vim use the same navigation @regression', async ({
  page,
  workbench,
  launchWorkspace,
  electronApp,
}) => {
  test.slow()
  const diffUri = await openUnsavedDiff({ page, workbench, launchWorkspace })
  const position = () => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified'))
  const cmd = 'editor.action.revealDefinition'
  const userDataDir = await electronApp.evaluate(({ app }) => app.getPath('userData'))
  const bindingsPath = join(userDataDir, 'keybindings.json')
  writeFileSync(
    bindingsPath,
    JSON.stringify([
      { key: 'f12', command: `-${cmd}` },
      { key: 'ctrl+alt+g', command: cmd, when: 'editorTextFocus && editorHasDefinitionProvider' },
    ]),
  )
  await clickSymbol(page, 'modified', 7, 24, 'click')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.traceKeybinding('ctrl+alt+g').command))
    .toBe(cmd)
  await page.keyboard.press('Control+Alt+g')
  await expect.poll(position, { timeout: 15_000 }).toEqual({ lineNumber: 3, column: 17 })

  // The caret is on helper. Right-click Shape directly, without first moving it there.
  await clickSymbol(page, 'modified', 10, 34, 'contextmenu')
  const goTo = page.getByRole('menuitem', { name: /Go to Definition/i })
  await expect(goTo).toContainText('Ctrl+Alt+G')
  await clickMenuItem(goTo)
  await expect.poll(position).toEqual({ lineNumber: 9, column: 18 })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)

  await clickSymbol(page, 'modified', 7, 24, 'click')
  const origin = await position()
  await page.keyboard.press('F12')
  // Wait for the same language host to answer without issuing another UI navigation.
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  const sourceUri = URI.file(launchWorkspace.file('lib.ts')).toString()
  const definitions = await page.evaluate(
    (uri) => window.__E2E__!.getDefinition(uri, 7, 24),
    sourceUri,
  )
  expect(definitions.some((location) => location.endsWith('/lib.ts'))).toBe(true)
  expect(await position()).toEqual(origin)

  writeFileSync(bindingsPath, JSON.stringify([{ key: 'f12', command: `-${cmd}` }]))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getKeybindingCommandsForKey('ctrl+alt+g')))
    .not.toContain(cmd)
  await clickSymbol(page, 'modified', 7, 24, 'contextmenu')
  await expect(goTo).toHaveText(/^Go to Definition$/i)
  await page.keyboard.press('Escape')

  await clickSymbol(page, 'modified', 7, 24, 'click')
  await page.keyboard.press('F1')
  await workbench.quickInput.waitForVisible()
  await page.keyboard.type('editor.action.revealDefinition')
  await workbench.quickInput.dialog
    .getByRole('option', { name: /Go to Definition/i })
    .first()
    .hover()
  await page.keyboard.press('Enter')
  await workbench.quickInput.waitForHidden()
  await expect.poll(position).toEqual({ lineNumber: 3, column: 17 })

  await setVimEnabled(page, true)
  await clickSymbol(page, 'modified', 7, 24, 'click')
  await expect.poll(() => workbench.getContextKey('vimSurface')).toBe('editor')
  await expect.poll(() => workbench.getContextKey('vimNormalMode')).toBe(true)
  await expect.poll(() => workbench.getContextKey('editorTextFocus')).toBe(true)
  await page.keyboard.press('g')
  await page.keyboard.press('d')
  await expect.poll(position).toEqual({ lineNumber: 3, column: 17 })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
})

test('Diff menus preserve the selection, discover independent declaration providers and omit symbol actions on snapshots @regression', async ({
  page,
  workbench,
  launchWorkspace,
}) => {
  test.slow()
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  if (await workbench.getContextKey<boolean>('sideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSidebarVisibility')
  }
  if (await workbench.getContextKey<boolean>('secondarySideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSecondarySidebarVisibility')
  }
  await openUnsavedDiff({ page, workbench, launchWorkspace })
  const declaration = page.getByRole('menuitem', { name: /^Go to Declaration/i })
  const definition = page.getByRole('menuitem', { name: /^Go to Definition/i })
  const modifiedCursor = () => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified'))

  await clickSymbol(page, 'modified', 16, 24, 'click')
  await page.keyboard.press('Shift+F10')
  await expect(definition).toBeVisible()
  await expect(declaration).toHaveCount(0)
  await page.keyboard.press('Escape')

  // The TS extension supplies definitions. This separate provider resolves the import declaration.
  expect(
    await page.evaluate(() => window.__E2E__!.installDiffDeclarationProvider('remote', 15)),
  ).toBe(true)
  await page.keyboard.press('Shift+F10')
  const families = ['Definition', 'Declaration', 'Type Definition', 'Implementations', 'References']
  for (const family of families) {
    await expect(
      page.getByRole('menuitem', { name: new RegExp(`^Go to ${family}\\b`, 'i') }),
    ).toBeVisible()
  }
  await expect(page.getByRole('menuitem', { name: /Open Definition to the Side/i })).toHaveCount(0)
  await clickMenuItem(declaration)
  await expect.poll(modifiedCursor).toEqual({ lineNumber: 15, column: 10 })

  await clickSymbol(page, 'modified', 16, 24, 'contextmenu')
  await page.getByRole('menuitem', { name: /^Peek$/i }).hover()
  for (const family of families) {
    await expect(
      page.getByRole('menuitem', { name: new RegExp(`^Peek ${family}\\b`, 'i') }),
    ).toBeVisible()
  }
  await clickMenuItem(page.getByRole('menuitem', { name: /^Peek Declaration/i }))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getReferencePeekState()))
    .toMatchObject({ previewLine: 15 })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tree', { name: 'References' })).toHaveCount(0)

  await clickSymbol(page, 'modified', 7, 22, 'click')
  for (let i = 0; i < 'helper'.length; i++) await page.keyboard.press('Shift+ArrowRight')
  const selectedEnd = await modifiedCursor()
  await clickSymbol(page, 'modified', 7, 24, 'contextmenu')
  await expect(definition).toBeVisible()
  expect(await modifiedCursor()).toEqual(selectedEnd)
  await page.keyboard.press('Escape')

  const copy = page.getByRole('menuitem', { name: /^Copy\b/i }).first()
  await clickSymbol(page, 'original', 5, 24, 'click')
  await page.keyboard.press('F12')
  await page.keyboard.press('Shift+F10')
  await expect(copy).toBeVisible()
  await expect(definition).toHaveCount(0)
  await expect(declaration).toHaveCount(0)
  expect(await modifiedCursor()).toEqual(selectedEnd)
  await page.keyboard.press('Escape')

  await workbench.runCommand('_workbench.updateConfiguration', 'diffEditor.layout', 'inline')
  const gutterUri = URI.file(launchWorkspace.file('gutter.ts')).toString()
  await workbench.runCommand('_workbench.openDiff', {
    title: 'gutter.ts',
    originalUri: gutterUri,
    original: GUTTER_BASELINE,
    modified: GUTTER_MODIFIED,
    openableUri: gutterUri,
    liveModified: true,
    pinned: true,
  })
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffViewState()?.lineChanges))
    .toBe(1)
  // The native inline-deletion gutter has no accessible button; use it to open its real menu.
  const margin = page.getByTestId('diff-editor').locator('.inline-deleted-margin-view-zone')
  await margin.hover()
  await margin.locator('.lightbulb-glyph').click()
  await clickMenuItem(page.getByRole('menuitem', { name: 'Revert this change', exact: true }))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()?.modified))
    .toBe(GUTTER_BASELINE)

  await workbench.runCommand('_workbench.openDiff', {
    title: 'Frozen main.ts',
    originalUri: URI.file(launchWorkspace.file('main.ts')).toString(),
    original: CONSUMER.replace('second', 'oldName'),
    modified: CONSUMER,
    pinned: true,
  })
  await clickSymbol(page, 'modified', 3, 24, 'contextmenu')
  await expect(copy).toBeVisible()
  await expect(definition).toHaveCount(0)
  await expect(declaration).toHaveCount(0)
  await page.keyboard.press('Escape')
})

test('a copied Diff opens its symbol menu and navigates inside its own window @regression', async ({
  page,
  workbench,
  launchWorkspace,
  electronApp,
}) => {
  test.slow()
  await openUnsavedDiff({ page, workbench, launchWorkspace })
  await clickSymbol(page, 'modified', 7, 24, 'click')
  const mainGroup = await workbench.getActiveGroupId()
  const child = await waitForAuxWindow(
    electronApp,
    workbench,
    'workbench.action.copyEditorToNewWindow',
  )
  await child.getByTestId('diff-editor').click()
  await expect.poll(() => workbench.getActiveGroupId()).not.toBe(mainGroup)
  const point = await page.waitForFunction(() =>
    window.__E2E__!.getActiveDiffTextPoint('modified', 7, 24),
  )
  const { x, y } = (await point.jsonValue())!
  await point.dispose()
  await child.mouse.click(x, y, { button: 'right' })
  const item = { name: /^Go to Definition/i }
  await expect(child.getByRole('menuitem', item)).toBeVisible()
  await expect(page.getByRole('menuitem', item)).toHaveCount(0)
  // Native Copy resolves its own focused editor before issuing a DOM copy. Observe
  // that document without touching the OS clipboard shared with other workers.
  await child.evaluate(() => {
    document.addEventListener(
      'copy',
      (event) => {
        event.preventDefault()
        event.stopImmediatePropagation()
        document.documentElement.dataset.diffCopy = 'received'
      },
      { capture: true, once: true },
    )
  })
  await clickMenuItem(child.getByRole('menuitem', { name: /^Copy$/i }))
  await expect(child.locator('html')).toHaveAttribute('data-diff-copy', 'received')
  await child.mouse.click(x, y, { button: 'right' })
  await clickMenuItem(child.getByRole('menuitem', item))
  const position = () => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified'))
  await expect.poll(position).toEqual({ lineNumber: 3, column: 17 })
  await activateMainWindow(page)
  await expect.poll(() => workbench.getActiveGroupId()).toBe(mainGroup)
  await expect.poll(position).toEqual({ lineNumber: 7, column: 24 })
})
