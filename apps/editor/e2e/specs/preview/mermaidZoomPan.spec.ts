/*---------------------------------------------------------------------------------------------
 *  Mermaid diagram interaction (@p1): inline wheel zoom / drag pan / reset, the
 *  expanded overlay (Escape, backdrop, double-click reset), and the
 *  markdown.mermaid.maxHeight setting. Runs against real Electron geometry.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

function writeMermaidMarkdown(): string {
  const dir = mkTempDir('universe-editor-e2e-mermaid-zoom-')
  const file = join(dir, 'zoom.md')
  const wide = [
    '```mermaid',
    'graph LR',
    '  A[Start] --> B[Collect] --> C[Validate] --> D[Transform] --> E[Persist] --> F[Notify]',
    '  B --> G[Retry] --> C',
    '  D --> H[Audit] --> F',
    '```',
  ].join('\n')
  const tall = [
    '```mermaid',
    'graph TD',
    '  A[Start] --> B[Step 1] --> C[Step 2] --> D[Step 3] --> E[Step 4]',
    '  A --> F[Branch 1] --> G[Step 5] --> H[Step 6] --> I[Step 7]',
    '  A --> J[Branch 2] --> K[Step 8] --> L[Step 9] --> M[Step 10]',
    '```',
  ].join('\n')
  writeFileSync(file, `# Mermaid zoom\n\n${wide}\n\n${tall}\n`)
  return file.replace(/\\/g, '/')
}

const DIAGRAM = '[data-testid="mermaid-diagram"]'
const VIEWPORT = '[data-testid="mermaid-viewport"]'
const CONTENT = '[data-testid="mermaid-content"]'
const OVERLAY = '[data-testid="mermaid-overlay"]'
const OVERLAY_STAGE = '[data-testid="mermaid-overlay-stage"]'
const OVERLAY_CONTENT = '[data-testid="mermaid-overlay-content"]'
const BACKDROP = '[data-testid="mermaid-overlay-backdrop"]'
const MAX_HEIGHT_KEY = 'markdown.mermaid.maxHeight'

async function readTransform(
  page: Page,
  selector: string,
): Promise<{ x: number; y: number; scale: number }> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null
    const transform = el?.style.transform ?? ''
    const translate = /translate\(([^)]+)\)/.exec(transform)
    const scale = /scale\(([^)]+)\)/.exec(transform)
    const [x = 0, y = 0] = translate?.[1]?.split(',').map((v) => Number.parseFloat(v.trim())) ?? []
    return { x, y, scale: scale === null ? 1 : Number.parseFloat(scale[1] ?? '1') }
  }, selector)
}

async function readPaintHints(
  page: Page,
  selector: string,
): Promise<{ willChange: string; is3dTransform: boolean } | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null
    if (el === null) return null
    const style = getComputedStyle(el)
    return {
      willChange: style.willChange,
      is3dTransform: style.transform.startsWith('matrix3d('),
    }
  }, selector)
}

async function dispatchWheel(
  page: Page,
  selector: string,
  init: { deltaY: number; ctrlKey?: boolean },
): Promise<boolean> {
  return page.evaluate(
    ({ sel, wheelInit }) => {
      const el = document.querySelector(sel) as HTMLElement | null
      if (el === null) return false
      const rect = el.getBoundingClientRect()
      const event = new WheelEvent('wheel', {
        ...wheelInit,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        bubbles: true,
        cancelable: true,
      })
      el.dispatchEvent(event)
      return event.defaultPrevented
    },
    { sel: selector, wheelInit: init },
  )
}

test.describe('mermaid diagram zoom/pan', () => {
  test('inline zoom, pan, reset, expanded overlay and maxHeight @p1', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()

    const mdFsPath = writeMermaidMarkdown()
    await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), mdFsPath)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .toBe('markdown')

    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
      .toBe('markdown.preview')

    const rendered = async (): Promise<boolean> => {
      return page.evaluate(
        ({ contentSel }) =>
          Array.from(document.querySelectorAll(`${contentSel} svg`)).length === 2 &&
          Array.from(document.querySelectorAll(`${contentSel} svg`)).every((svg) => {
            const rect = svg.getBoundingClientRect()
            return rect.width > 0 && rect.height > 0
          }),
        { contentSel: CONTENT },
      )
    }
    await expect.poll(rendered, { timeout: 12000 }).toBe(true)

    // Initial layout is unchanged: the SVG fits inside the viewport.
    const fit = await page.evaluate(
      ({ viewportSel, contentSel }) => {
        const viewport = document.querySelector(viewportSel) as HTMLElement
        const svg = document.querySelector(`${contentSel} svg`) as SVGGraphicsElement
        return {
          viewport: viewport.getBoundingClientRect().width,
          svg: svg.getBoundingClientRect().width,
        }
      },
      { viewportSel: VIEWPORT, contentSel: CONTENT },
    )
    expect(fit.svg).toBeLessThanOrEqual(fit.viewport + 2)

    // Ctrl+wheel zooms and claims the gesture.
    expect(await dispatchWheel(page, VIEWPORT, { deltaY: -120, ctrlKey: true })).toBe(true)
    const zoomed = await readTransform(page, CONTENT)
    expect(zoomed.scale).toBeGreaterThan(1)

    // A promoted (will-change/3D) content box pins the SVG raster scale, so
    // zoom magnifies a bitmap and vectors go soft. Pixel sharpness is checked
    // by hand; this guards the compositing cause.
    expect(await readPaintHints(page, CONTENT)).toEqual({
      willChange: 'auto',
      is3dTransform: false,
    })

    // A plain wheel is left to the preview scroller and does not change the zoom.
    expect(await dispatchWheel(page, VIEWPORT, { deltaY: -120 })).toBe(false)
    expect(await readTransform(page, CONTENT)).toEqual(zoomed)

    // Drag-to-pan moves the content.
    const viewportBox = await page.locator(VIEWPORT).first().boundingBox()
    expect(viewportBox).not.toBeNull()
    if (viewportBox === null) return
    const cx = viewportBox.x + viewportBox.width / 2
    const cy = viewportBox.y + viewportBox.height / 2
    await page.mouse.move(cx, cy)
    await page.mouse.down()
    await page.mouse.move(cx + 48, cy + 36, { steps: 6 })
    await page.mouse.up()
    const panned = await readTransform(page, CONTENT)
    expect(panned.x).not.toBe(zoomed.x)
    expect(panned.y).not.toBe(zoomed.y)

    // Reset restores fit-width.
    await page.locator(DIAGRAM).first().hover()
    await page.locator('[data-testid="mermaid-reset-inline"]').first().click()
    expect(await readTransform(page, CONTENT)).toEqual({ x: 0, y: 0, scale: 1 })

    // Expand: overlay fits the stage, Escape closes it.
    await page.locator(DIAGRAM).first().hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    const overlayFits = await page.evaluate(
      ({ stageSel, contentSel }) => {
        const stage = document.querySelector(stageSel) as HTMLElement
        const svg = document.querySelector(`${contentSel} svg`) as SVGGraphicsElement
        const stageRect = stage.getBoundingClientRect()
        const svgRect = svg.getBoundingClientRect()
        return (
          svgRect.width <= stageRect.width + 2 &&
          svgRect.height <= stageRect.height + 2 &&
          svgRect.width > 0 &&
          svgRect.height > 0
        )
      },
      { stageSel: OVERLAY_STAGE, contentSel: OVERLAY_CONTENT },
    )
    expect(overlayFits).toBe(true)
    await page.keyboard.press('Escape')
    await expect(page.locator(OVERLAY)).toHaveCount(0)

    // Reopen: zoom, double-click resets, backdrop click closes.
    await page.locator(DIAGRAM).first().hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    // The expanded viewer owns the wheel: a plain wheel zooms without a modifier.
    expect(await dispatchWheel(page, OVERLAY_STAGE, { deltaY: -120 })).toBe(true)
    expect((await readTransform(page, OVERLAY_CONTENT)).scale).toBeGreaterThan(1)
    expect(await readPaintHints(page, OVERLAY_CONTENT)).toEqual({
      willChange: 'auto',
      is3dTransform: false,
    })
    await page.locator(OVERLAY_STAGE).dblclick()
    expect(await readTransform(page, OVERLAY_CONTENT)).toEqual({ x: 0, y: 0, scale: 1 })

    // Overlay controls are portaled outside .mermaidBlock, so the inline hover
    // rule never matches; they must stay visible and clickable.
    await expect(page.locator('[data-testid="mermaid-controls-overlay"]')).toHaveCSS('opacity', '1')
    await page.locator('[data-testid="mermaid-zoom-in-overlay"]').click()
    expect((await readTransform(page, OVERLAY_CONTENT)).scale).toBeGreaterThan(1)

    // Right-click anywhere on the viewer closes it.
    await page.locator(OVERLAY_STAGE).click({ button: 'right' })
    await expect(page.locator(OVERLAY)).toHaveCount(0)

    // Reopen: backdrop click closes.
    await page.locator(DIAGRAM).first().hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    await page.evaluate((sel) => {
      const backdrop = document.querySelector(sel) as HTMLElement
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    }, BACKDROP)
    await expect(page.locator(OVERLAY)).toHaveCount(0)

    // maxHeight caps the inline viewport and crops the taller diagram.
    await page.evaluate(() => window.__E2E__!.whenUserSettingsInitialized())
    try {
      await page.evaluate((key) => window.__E2E__!.updateConfigValue(key, '240px'), MAX_HEIGHT_KEY)
      await expect
        .poll(
          () =>
            page.evaluate((sel) => {
              const viewports = Array.from(document.querySelectorAll(sel)) as HTMLElement[]
              const heights = viewports.map((viewport) => viewport.getBoundingClientRect().height)
              return heights.length === 2 && heights.every((height) => height > 0 && height <= 260)
            }, VIEWPORT),
          { timeout: 5000 },
        )
        .toBe(true)

      const cropped = await page.evaluate((sel) => {
        const viewports = Array.from(document.querySelectorAll(sel)) as HTMLElement[]
        const tall = viewports[1]
        const content = tall?.querySelector('[data-testid="mermaid-content"]') as HTMLElement | null
        return {
          viewport: tall?.getBoundingClientRect().height ?? 0,
          content: content?.getBoundingClientRect().height ?? 0,
        }
      }, VIEWPORT)
      expect(cropped.content).toBeGreaterThan(cropped.viewport)
    } finally {
      await page.evaluate((key) => window.__E2E__!.updateConfigValue(key, ''), MAX_HEIGHT_KEY)
    }
  })

  test('keyboard hints and fullscreen vim keys @p1', async ({ page, workbench }) => {
    await workbench.waitForRestored()

    const mdFsPath = writeMermaidMarkdown()
    await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), mdFsPath)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .toBe('markdown')

    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
      .toBe('markdown.preview')

    const rendered = async (): Promise<boolean> => {
      return page.evaluate(
        ({ contentSel }) => Array.from(document.querySelectorAll(`${contentSel} svg`)).length === 2,
        { contentSel: CONTENT },
      )
    }
    await expect.poll(rendered, { timeout: 12000 }).toBe(true)

    // Focus the first diagram so only its fixed keys are hinted (the two
    // diagrams share i/o/r/e; the focused group wins).
    await page.locator(VIEWPORT).first().click()
    await page.keyboard.press('f')
    await expect(page.locator('[data-testid="md-link-hint"]')).toHaveCount(4)
    await expect(page.locator('[data-testid="md-link-hint"][data-link-label="i"]')).toBeVisible()
    // The toolbar is revealed while its keys are on show.
    await expect(page.locator('[data-testid="mermaid-controls-inline"]').first()).toHaveCSS(
      'opacity',
      '1',
    )

    await page.keyboard.press('i')
    expect((await readTransform(page, CONTENT)).scale).toBeGreaterThan(1)

    // Re-enter hint mode: reset, then expand.
    await page.keyboard.press('f')
    await page.keyboard.press('r')
    expect(await readTransform(page, CONTENT)).toEqual({ x: 0, y: 0, scale: 1 })

    await page.keyboard.press('f')
    await page.keyboard.press('e')
    await expect(page.locator(OVERLAY)).toBeVisible()
    // Move focus into the dialog (the stage click also exercises the modal's
    // focus retention before the keyboard listener sees a key).
    await page.locator(OVERLAY_STAGE).click()

    // Fullscreen keys: zoom, reset, pan, count-prefix and close.
    await page.keyboard.press('i')
    expect((await readTransform(page, OVERLAY_CONTENT)).scale).toBeGreaterThan(1)
    await page.keyboard.press('r')
    expect(await readTransform(page, OVERLAY_CONTENT)).toEqual({ x: 0, y: 0, scale: 1 })

    await page.keyboard.press('j')
    expect((await readTransform(page, OVERLAY_CONTENT)).y).toBe(-40)
    await page.keyboard.press('3')
    await page.keyboard.press('j')
    expect((await readTransform(page, OVERLAY_CONTENT)).y).toBe(-160)

    await page.keyboard.press('q')
    await expect(page.locator(OVERLAY)).toHaveCount(0)
  })
})
