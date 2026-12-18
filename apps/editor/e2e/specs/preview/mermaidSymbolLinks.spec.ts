/*---------------------------------------------------------------------------------------------
 *  Mermaid symbol references (@p1): a whole-label backtick name becomes an anchor
 *  that resolves through the real TypeScript workspace-symbol provider. Cold
 *  launch + seeded workspace because the provider needs tsconfig + tsserver; the
 *  file-path half lives in mermaidRefLinks.spec.ts and runs on the core fixture.
 *--------------------------------------------------------------------------------------------*/

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'

const SYMBOL_LINK = '[data-testid="mermaid-symbol-link"]'
const DIAGRAM = '[data-testid="mermaid-diagram"]'
const OVERLAY = '[data-testid="mermaid-overlay"]'
const OVERLAY_CONTENT = '[data-testid="mermaid-overlay-content"]'
const SYMBOL_URI = '/src/editorService.ts'

test.use({
  workspaceSeeder: {
    seed(dir) {
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
            },
            include: ['src/**/*.ts'],
          },
          null,
          2,
        ),
      )
      writeFileSync(
        join(dir, 'src', 'editorService.ts'),
        [
          'export class EditorService {',
          '  run(): void {}',
          '  openDialog(): void {}',
          '}',
          'export function clientChannelServices(): void {}',
          'export class EditorServiceRegistration {}',
          '',
        ].join('\n'),
      )
      writeFileSync(
        join(dir, 'diagram.md'),
        [
          '# Mermaid symbol',
          '',
          '```mermaid',
          'graph TD',
          '  A["`EditorService`"]',
          '```',
          '',
        ].join('\n'),
      )
      writeFileSync(
        join(dir, 'composite.md'),
        [
          '# Mermaid composite symbol',
          '',
          '```mermaid',
          'flowchart TD',
          '  EREG["`EditorService`<br/>收集 `clientChannelServices`"] -->|"调用 `openDialog()` 完成"| TARGET["见 src/editorService.ts:3 与 `src/editorService.ts:4` 和 `run`"]',
          '  NOTE["`npm install` 描述 `run`"]',
          '  subgraph S["`EditorServiceRegistration` 组"]',
          '    TARGET',
          '  end',
          '```',
          '',
        ].join('\n'),
      )
      writeFileSync(
        join(dir, 'sequence.md'),
        [
          '# Mermaid sequence symbol',
          '',
          '```mermaid',
          'sequenceDiagram',
          '  participant P as `EditorService`',
          '  P->>P: 调用 `openDialog()` 完成',
          '  Note over P: 执行 `run` 结束',
          '```',
          '',
        ].join('\n'),
      )
    },
  },
})

async function openPreview(
  page: Page,
  workbench: WorkbenchPO,
  diagramPath: string,
  expectedSymbolLinks = 1,
): Promise<void> {
  await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), diagramPath)
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 10_000 })
    .toBe('markdown')
  await workbench.runCommand('workbench.action.markdown.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('markdown.preview')
  await expect(page.locator(SYMBOL_LINK)).toHaveCount(expectedSymbolLinks, { timeout: 12_000 })
}

async function waitForSymbolProvider(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.hasSymbolLocationProviders('typescript')), {
      timeout: 30_000,
    })
    .toBe(true)
  await expect
    .poll(
      () => page.evaluate(() => window.__E2E__!.queryMarkdownWorkspaceSymbols('EditorService')),
      { timeout: 30_000 },
    )
    .toContain('EditorService')
}

test.describe('mermaid symbol links', () => {
  test('opens the unique workspace symbol, including from the expanded overlay @p1', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    // Activate the TypeScript extension on a real file before previewing the diagram.
    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('src/editorService.ts'),
    )
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 30_000 })
      .toBe('typescript')
    await waitForSymbolProvider(page)

    const diagram = launchWorkspace.file('diagram.md')
    await openPreview(page, workbench, diagram)
    await page.locator(SYMBOL_LINK).click()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
      .toContain(SYMBOL_URI)
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber),
        { timeout: 10_000 },
      )
      .toBe(1)

    // The expanded overlay carries the same anchors and closes on activation.
    await openPreview(page, workbench, diagram)
    await page.locator(DIAGRAM).first().hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    await expect(page.locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}`)).toHaveCount(1)
    await page.locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}`).click()
    await expect(page.locator(OVERLAY)).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
      .toContain(SYMBOL_URI)
  })

  test('links composite labels in nodes, edges and subgraph titles @p1', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('src/editorService.ts'),
    )
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 30_000 })
      .toBe('typescript')
    await waitForSymbolProvider(page)

    const diagramPath = launchWorkspace.file('composite.md')
    const fileLink = '[data-testid="mermaid-filepath-link"]'
    const openComposite = async () => {
      await openPreview(page, workbench, diagramPath, 6)
      const diagram = page.locator(DIAGRAM).first()
      await expect(diagram.locator('[data-testid="mermaid-content"] svg')).toBeVisible()
      await expect(diagram.locator(SYMBOL_LINK)).toHaveCount(6)
      await expect(diagram.locator(fileLink)).toHaveCount(2)
      const text = (await diagram.textContent()) ?? ''
      expect(text).toContain('`npm install` 描述 run')
      expect(text.match(/`/g)).toHaveLength(2)
      return diagram
    }
    const expectOpenedAtLine = async (line: number) => {
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
        .toContain(SYMBOL_URI)
      await expect
        .poll(
          () => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber),
          { timeout: 10_000 },
        )
        .toBe(line)
    }

    let diagram = await openComposite()
    await diagram.locator(`${SYMBOL_LINK}[data-symbol="EditorService"]`).click()
    await expectOpenedAtLine(1)

    diagram = await openComposite()
    await diagram.locator(`${SYMBOL_LINK}[data-symbol="openDialog"]`).click()
    await expectOpenedAtLine(3)

    diagram = await openComposite()
    await diagram.locator(`${SYMBOL_LINK}[data-symbol="EditorServiceRegistration"]`).click()
    await expectOpenedAtLine(6)

    diagram = await openComposite()
    await diagram.locator(`${fileLink}[data-line="4"]`).click()
    await expectOpenedAtLine(4)

    diagram = await openComposite()
    await diagram.hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    await expect(page.locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}`)).toHaveCount(6)
    await expect(page.locator(`${OVERLAY_CONTENT} ${fileLink}`)).toHaveCount(2)
    await page
      .locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}[data-symbol="clientChannelServices"]`)
      .click()
    await expect(page.locator(OVERLAY)).toHaveCount(0)
    await expectOpenedAtLine(5)
  })

  test('links inline symbols in sequence labels without breaking layout @p1', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('src/editorService.ts'),
    )
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 30_000 })
      .toBe('typescript')
    await waitForSymbolProvider(page)

    const diagramPath = launchWorkspace.file('sequence.md')
    // Mermaid mirrors the participant box at the bottom, so the alias yields two anchors.
    await openPreview(page, workbench, diagramPath, 4)
    const diagram = page.locator(DIAGRAM).first()
    await expect(diagram.locator(SYMBOL_LINK)).toHaveCount(4)
    expect(await diagram.textContent()).toContain('调用 openDialog() 完成')
    expect(await diagram.textContent()).not.toContain('`')

    const layout = await diagram.evaluate((root) => {
      const message = Array.from(root.querySelectorAll('text')).find(
        (el) =>
          el.querySelector('a[data-mermaid-link="symbol"]') !== null &&
          el.textContent?.includes('调用') === true,
      )
      const anchor = message?.querySelector('a[data-mermaid-link="symbol"]') ?? null
      if (message === null || message === undefined || anchor === null) return null
      const bounds = (node: Node) => {
        const range = document.createRange()
        range.selectNodeContents(node)
        const rect = range.getBoundingClientRect()
        return { left: rect.left, right: rect.right, width: rect.width }
      }
      const children = Array.from(message.childNodes)
      const anchorIndex = children.findIndex((child) => child === anchor)
      const before = children
        .slice(0, anchorIndex)
        .filter((child) => (child.textContent ?? '').length > 0)
      const after = children
        .slice(anchorIndex + 1)
        .filter((child) => (child.textContent ?? '').length > 0)
      const anchorSpan = anchor.querySelector('tspan')
      const anchorStyle = anchorSpan === null ? null : getComputedStyle(anchorSpan)
      const messageStyle = getComputedStyle(message)
      return {
        anchor: bounds(anchor),
        before: before.length === 0 ? null : bounds(before[before.length - 1]!),
        after: after.length === 0 ? null : bounds(after[0]!),
        positionedTspan:
          anchorSpan !== null &&
          ['x', 'y', 'dx', 'dy'].some((name) => anchorSpan.hasAttribute(name)),
        sameFontSize: anchorStyle?.fontSize === messageStyle.fontSize,
        sameFontFamily: anchorStyle?.fontFamily === messageStyle.fontFamily,
        fill: anchorStyle?.fill ?? '',
      }
    })
    expect(layout).not.toBeNull()
    expect(layout!.positionedTspan).toBe(false)
    expect(layout!.sameFontSize).toBe(true)
    expect(layout!.sameFontFamily).toBe(true)
    expect(layout!.fill.length).toBeGreaterThan(0)
    expect(layout!.before).not.toBeNull()
    expect(layout!.after).not.toBeNull()
    expect(layout!.before!.right).toBeLessThanOrEqual(layout!.anchor.left + 1)
    expect(layout!.anchor.right).toBeLessThanOrEqual(layout!.after!.left + 1)
    expect(layout!.anchor.width).toBeGreaterThan(0)

    await diagram.locator(SYMBOL_LINK).filter({ hasText: 'EditorService' }).first().click()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
      .toContain(SYMBOL_URI)
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber),
        { timeout: 10_000 },
      )
      .toBe(1)

    await openPreview(page, workbench, diagramPath, 4)
    await page.locator(DIAGRAM).first().hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    await expect(page.locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}`)).toHaveCount(4)
    await page
      .locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}`)
      .filter({ hasText: 'EditorService' })
      .first()
      .click()
    await expect(page.locator(OVERLAY)).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
      .toContain(SYMBOL_URI)
  })
})
