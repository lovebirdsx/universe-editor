/*---------------------------------------------------------------------------------------------
 *  Image preview interaction (@p1): plain-wheel zoom, drag pan, double-click
 *  refit, the shared Vim-style keys, the floating toolbar, natural-pixel status
 *  percentages, tab-switch restore and coexistence with global Vim mode.
 *  Runs against real Electron geometry.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { feedbackText, setVimEnabled } from '../../pages/vimHelpers.js'

const ROOT = '[data-testid="image-editor"]'
const VIEWPORT = '[data-testid="image-viewport"]'
const CONTENT = '[data-testid="image-content"]'

function writeImage(name: string, width: number, height: number): string {
  const dir = mkTempDir('universe-editor-e2e-image-zoom-')
  const file = join(dir, name)
  writeFileSync(
    file,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<rect width="100%" height="100%" fill="#336699"/>` +
      `<circle cx="50%" cy="50%" r="25%" fill="#ffcc00"/>` +
      `</svg>\n`,
  )
  return file.replace(/\\/g, '/')
}

async function readTransform(page: Page): Promise<{ x: number; y: number; scale: number }> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null
    const transform = el?.style.transform ?? ''
    const translate = /translate\(([^)]+)\)/.exec(transform)
    const scale = /scale\(([^)]+)\)/.exec(transform)
    const [x = 0, y = 0] = translate?.[1]?.split(',').map((v) => Number.parseFloat(v.trim())) ?? []
    return { x, y, scale: scale === null ? 1 : Number.parseFloat(scale[1] ?? '1') }
  }, CONTENT)
}

async function readGeometry(page: Page) {
  return page.evaluate(
    ({ viewportSel, contentSel }) => {
      const viewport = document.querySelector(viewportSel) as HTMLElement
      const content = document.querySelector(contentSel) as HTMLElement
      const v = viewport.getBoundingClientRect()
      const c = content.getBoundingClientRect()
      return { vw: v.width, vh: v.height, iw: c.width, ih: c.height }
    },
    { viewportSel: VIEWPORT, contentSel: CONTENT },
  )
}

async function dispatchWheel(page: Page, deltaY: number): Promise<boolean> {
  return page.evaluate(
    ({ sel, delta }) => {
      const el = document.querySelector(sel) as HTMLElement | null
      if (el === null) return false
      const rect = el.getBoundingClientRect()
      const event = new WheelEvent('wheel', {
        deltaY: delta,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        bubbles: true,
        cancelable: true,
      })
      el.dispatchEvent(event)
      return event.defaultPrevented
    },
    { sel: VIEWPORT, delta: deltaY },
  )
}

async function waitForNaturalSize(page: Page, width: number, height: number): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate((sel) => {
        const img = document.querySelector(sel) as HTMLImageElement | null
        return img === null ? '' : `${img.naturalWidth}x${img.naturalHeight}`
      }, CONTENT),
    )
    .toBe(`${width}x${height}`)
}

async function waitForImageEditor(page: Page, uri: string): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('image')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 5000 })
    .toContain(uri)
}

test.describe('image editor zoom/pan', () => {
  test('wheel, keys, toolbar, status and vim coexistence @p1', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    const bigFsPath = writeImage('big.svg', 1600, 1200)
    const smallFsPath = writeImage('small.svg', 800, 600)

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), bigFsPath)
    await waitForImageEditor(page, 'big.svg')
    await waitForNaturalSize(page, 1600, 1200)
    // Fresh activation moves keyboard focus into the preview.
    await expect
      .poll(() =>
        page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid),
      )
      .toBe('image-editor')

    // Initial layout never upscales: it fills the limiting padded axis.
    const fit = await readGeometry(page)
    const availableW = fit.vw - 32
    const availableH = fit.vh - 32
    expect(fit.iw).toBeLessThanOrEqual(availableW + 1)
    expect(fit.ih).toBeLessThanOrEqual(availableH + 1)
    expect(Math.max(fit.iw / availableW, fit.ih / availableH)).toBeGreaterThan(0.97)

    // Status entries expose stable ids and the natural-pixel state.
    await expect(workbench.statusBar.entry('image.status.dimensions')).toHaveText('1600x1200')
    await expect(workbench.statusBar.entry('image.status.zoom')).toHaveText('Fit')
    expect(await workbench.statusBar.entry('image.status.size').textContent()).toMatch(/\d/)

    // Plain wheel zooms (no Ctrl), is claimed, and is anchored at the cursor.
    expect(await dispatchWheel(page, -120)).toBe(true)
    const wheeled = await readTransform(page)
    expect(wheeled.scale).toBeGreaterThan(1)
    await expect(workbench.statusBar.entry('image.status.zoom')).not.toHaveText('Fit')
    // No compositing promotion: zooming must magnify the vector, not a raster.
    const paintHints = await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement
      const style = getComputedStyle(el)
      return { willChange: style.willChange, is3d: style.transform.startsWith('matrix3d(') }
    }, CONTENT)
    expect(paintHints).toEqual({ willChange: 'auto', is3d: false })

    // Drag pans.
    const viewportBox = await page.locator(VIEWPORT).boundingBox()
    expect(viewportBox).not.toBeNull()
    if (viewportBox !== null) {
      const cx = viewportBox.x + viewportBox.width / 2
      const cy = viewportBox.y + viewportBox.height / 2
      await page.mouse.move(cx, cy)
      await page.mouse.down()
      await page.mouse.move(cx + 48, cy + 36, { steps: 6 })
      await page.mouse.up()
    }
    const panned = await readTransform(page)
    expect(panned.x).not.toBe(wheeled.x)
    expect(panned.y).not.toBe(wheeled.y)

    // Double-click refits.
    await page.locator(VIEWPORT).dblclick({ position: { x: 10, y: 10 } })
    expect(await readTransform(page)).toEqual({ x: 0, y: 0, scale: 1 })

    // Floating toolbar: zoom, actual size (natural pixels), fit.
    await page.locator(ROOT).hover()
    await expect(page.getByTestId('image-zoom-controls')).toHaveCSS('opacity', '1')
    await page.getByTestId('image-zoom-in').click()
    expect((await readTransform(page)).scale).toBeCloseTo(1.25, 3)

    await page.getByTestId('image-actual-size').click()
    const actual = await readGeometry(page)
    expect(Math.abs(actual.iw - 1600)).toBeLessThanOrEqual(2)
    expect(Math.abs(actual.ih - 1200)).toBeLessThanOrEqual(2)
    await expect(workbench.statusBar.entry('image.status.zoom')).toHaveText('100%')

    await page.getByTestId('image-fit').click()
    const refit = await readGeometry(page)
    expect(Math.abs(refit.iw - fit.iw)).toBeLessThanOrEqual(2)
    expect(Math.abs(refit.ih - fit.ih)).toBeLessThanOrEqual(2)
    await expect(workbench.statusBar.entry('image.status.zoom')).toHaveText('Fit')

    // Shared Vim-style keys while the preview has focus.
    await page.locator(ROOT).click({ position: { x: 10, y: 10 } })
    await page.keyboard.press('i')
    expect((await readTransform(page)).scale).toBeCloseTo(1.25, 3)
    await page.keyboard.press('r')
    expect(await readTransform(page)).toEqual({ x: 0, y: 0, scale: 1 })

    await page.keyboard.press('3')
    await page.keyboard.press('i')
    expect((await readTransform(page)).scale).toBeCloseTo(1.25 ** 3, 3)
    await page.keyboard.press('o')
    expect((await readTransform(page)).scale).toBeCloseTo(1.25 ** 2, 3)
    await page.keyboard.press('r')

    await page.keyboard.press('j')
    let transform = await readTransform(page)
    expect(transform.y).toBeCloseTo(-40, 0)
    await page.keyboard.press('d')
    transform = await readTransform(page)
    expect(transform.y).toBeLessThan(-100)
    await page.keyboard.press('u')
    expect((await readTransform(page)).y).toBeCloseTo(-40, 0)
    await page.keyboard.press('k')
    expect((await readTransform(page)).y).toBeCloseTo(0, 0)
    await page.keyboard.press('h')
    expect((await readTransform(page)).x).toBeCloseTo(40, 0)
    await page.keyboard.press('l')
    expect((await readTransform(page)).x).toBeCloseTo(0, 0)

    await page.keyboard.press('1')
    const actualViaKey = await readGeometry(page)
    expect(Math.abs(actualViaKey.iw - 1600)).toBeLessThanOrEqual(2)
    await page.keyboard.press('r')

    // A newly opened image starts fitted; re-activating a tab restores the
    // zoom/pan it had when it was switched away from.
    await page.locator(ROOT).click({ position: { x: 10, y: 10 } })
    await page.keyboard.press('2')
    await page.keyboard.press('i')
    await page.keyboard.press('j')
    const saved = await readTransform(page)
    expect(saved.scale).toBeCloseTo(1.5625, 3)
    expect(saved.y).toBeCloseTo(-40, 0)

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), smallFsPath)
    await waitForImageEditor(page, 'small.svg')
    await waitForNaturalSize(page, 800, 600)
    expect(await readTransform(page)).toEqual({ x: 0, y: 0, scale: 1 })

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), bigFsPath)
    await waitForImageEditor(page, 'big.svg')
    await waitForNaturalSize(page, 1600, 1200)
    const restored = await readTransform(page)
    expect(restored.scale).toBeCloseTo(1.5625, 3)
    expect(restored.y).toBeCloseTo(-40, 0)

    // With global Vim on, the preview still owns its local keys: no active Vim
    // surface, so the dispatcher yields and no "Unsupported" feedback appears.
    // Re-activating the tab restored the saved y=-40, so j/k pan from there.
    await setVimEnabled(page, true)
    await page.locator(ROOT).click({ position: { x: 10, y: 10 } })
    await page.keyboard.press('j')
    expect((await readTransform(page)).y).toBeCloseTo(-80, 0)
    expect(await feedbackText(page)).toBeUndefined()
    await page.keyboard.press('k')
    expect((await readTransform(page)).y).toBeCloseTo(-40, 0)
  })
})
