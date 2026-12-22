/*---------------------------------------------------------------------------------------------
 *  Git graph row highlight must not paint over the swimlane column (@regression).
 *
 *  `.graphSvg` is a positioned sibling *before* `.rows` (both `z-index: auto`), so
 *  it always paints under the rows: a full-width row background hid that row's own
 *  lane lines and node dot. The fill is now a gradient hard-stopped at
 *  `--graph-width`; this spec pins the resulting invariant in pixels, which is the
 *  only place it is visible (the DOM and the row box are identical either way):
 *
 *    - hovering or selecting a row changes no pixel inside the lane column, and
 *    - the description area to its right does change (the fill still paints), and
 *    - losing the list's focus repaints that fill to the inactive tint — still without
 *      touching the lane column.
 *
 *  Not a @visual baseline on purpose: the invariant is structural, needs no
 *  cross-OS baseline image, and holds on every theme.
 *--------------------------------------------------------------------------------------------*/

import { test, expect, type Page } from '@playwright/test'
import { PNG } from 'pngjs'
import pixelmatch from 'pixelmatch'
import { writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { seedBaselineUserData, mkTempDir, INITIAL_SETTINGS } from '@universe-editor/e2e-harness'
import { closeApp, launchCoreGitApp } from '../../fixtures/coreGitApp.js'
import { evaluateWhenRestored } from '../../pages/WorkbenchPO.js'

// Forgiving threshold for the lane column: "unchanged" tolerates rasterizer noise.
const LANE_THRESHOLD = 0.1
// Any difference at all for the description area — the default theme's hover fill
// (#2f2f35 over #1a1a1c) sits below LANE_THRESHOLD, so a strict threshold is what
// makes "did the fill paint at all?" an answerable question.
const FILL_THRESHOLD = 0

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim()
}

function makeUserDataDir(): string {
  const userDataDir = mkTempDir('universe-editor-e2e-ggrh-')
  seedBaselineUserData(userDataDir)
  // Opening the graph focuses the commit list, and the focus pulse paints the
  // editor-group border for 350 ms — its glow reaches into the lane strip this
  // spec compares in pixels. Pin the animation off instead of racing it.
  writeFileSync(
    join(userDataDir, 'settings.json'),
    JSON.stringify({ ...JSON.parse(INITIAL_SETTINGS), 'workbench.focusPulse.enabled': false }),
    'utf8',
  )
  return userDataDir
}

/** Two commits touching a.ts: `first` (older) and `second` (HEAD). */
function makeRepo(): { repoDir: string; firstHash: string; secondHash: string } {
  // realpath.native: `git rev-parse --show-toplevel` returns the long canonical
  // path; the raw mkdtemp path on CI Windows is an 8.3 short path.
  const repoDir = realpathSync.native(mkTempDir('universe-editor-e2e-ggrh-repo-'))
  git(repoDir, 'init')
  git(repoDir, 'config', 'user.email', 'e2e@example.com')
  git(repoDir, 'config', 'user.name', 'E2E')
  writeFileSync(join(repoDir, 'a.ts'), 'const a = 1\n', 'utf8')
  git(repoDir, 'add', '-A')
  git(repoDir, 'commit', '-m', 'first')
  const firstHash = git(repoDir, 'rev-parse', 'HEAD')
  writeFileSync(join(repoDir, 'a.ts'), 'const a = 2\n', 'utf8')
  git(repoDir, 'add', '-A')
  git(repoDir, 'commit', '-m', 'second')
  const secondHash = git(repoDir, 'rev-parse', 'HEAD')
  return { repoDir, firstHash, secondHash }
}

interface Strip {
  x: number
  y: number
  width: number
  height: number
}

async function shoot(page: Page, strip: Strip, dpr: number): Promise<PNG> {
  // Full-page shot + crop, deliberately not `page.screenshot({ clip })`: under
  // this Electron setup the clipped capture hands back a stale surface — a strip
  // kept matching its own baseline while a full shot taken in the same state
  // showed the hover fill — which would make every comparison below vacuously
  // pass. Cropping is also where the bounds check lives.
  // Strips are described in CSS px (boundingBox / mouse coordinates), the shot is
  // in device px: scale before cropping, or a DPR ≠ 1 shifts every strip into a
  // different, static region (at 1.25 both strips landed in the sidebar, so a
  // hovering row changed 0 pixels and the poll below timed out).
  const x = Math.round(strip.x * dpr)
  const y = Math.round(strip.y * dpr)
  const width = Math.round(strip.width * dpr)
  const height = Math.round(strip.height * dpr)
  const shot = PNG.sync.read(await page.screenshot())
  if (x + width > shot.width || y + height > shot.height) {
    throw new Error(
      `strip ${JSON.stringify(strip)} → ${width}×${height} at ${x},${y} (dpr=${dpr}) ` +
        `falls outside the ${shot.width}×${shot.height} page`,
    )
  }
  const out = new PNG({ width, height })
  PNG.bitblt(shot, out, x, y, width, height, 0, 0)
  return out
}

function changedPixels(before: PNG, after: PNG, threshold: number): number {
  if (before.width !== after.width || before.height !== after.height) {
    throw new Error(
      `strip size changed between shots: ${before.width}×${before.height} → ` +
        `${after.width}×${after.height}`,
    )
  }
  return pixelmatch(before.data, after.data, null, before.width, before.height, { threshold })
}

function distinctColours(png: PNG): number {
  const seen = new Set<number>()
  for (let i = 0; i < png.data.length; i += 4) {
    seen.add(
      (png.data[i]! << 24) | (png.data[i + 1]! << 16) | (png.data[i + 2]! << 8) | png.data[i + 3]!,
    )
  }
  return seen.size
}

test.describe('git graph row highlight', () => {
  test('hovering or selecting a row never paints over the swimlane column @regression', async () => {
    // Cold boot + git extension activation in a real repo is heavy on Windows CI.
    test.setTimeout(120_000)

    const userDataDir = makeUserDataDir()
    const { repoDir, firstHash, secondHash } = makeRepo()

    // Launch with the repo pinned as the workspace (positional arg → openWindowForFolder):
    // a post-boot openWorkspace would re-pin the workspace + flip trust, restarting the
    // extension host twice and re-activating git — pure startup waste.
    const app = await launchCoreGitApp({ userDataDir, extraArgs: [repoDir] })

    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.waitForFunction(() =>
        Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
      )
      await evaluateWhenRestored(page)
      // The geometry below is read in CSS px, the shots come back in device px.
      const dpr = await page.evaluate(() => window.devicePixelRatio)

      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getScmSourceControlCount()), {
          timeout: 60_000,
          message: 'git extension should register a source control',
        })
        .toBeGreaterThan(0)

      // Open the full graph first: revealing the older commit before any page is
      // loaded scopes the history to that commit and would hide the newer row.
      // Once focused on the list, ArrowDown moves the default HEAD selection off
      // the row under experiment so the hover and click below are real state
      // changes.
      await page.evaluate(() => window.__E2E__!.runCommand('git-graph.view'))

      const editor = page.locator('[data-testid="gitGraph-editor"]')
      await expect(editor).toBeVisible()
      await expect(editor.locator('[data-testid="gitGraph-scrollBody"]')).toBeFocused({
        timeout: 30_000,
      })
      const row = editor.locator(`[data-hash="${secondHash}"]`)
      await expect(row).toBeVisible({ timeout: 30_000 })
      await expect(row).toHaveClass(/rowSelected/, { timeout: 30_000 })

      await page.keyboard.press('ArrowDown')
      await expect(editor.locator(`[data-hash="${firstHash}"]`)).toHaveClass(/rowSelected/)

      const graphWidth = await row.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el.parentElement!).getPropertyValue('--graph-width')),
      )
      expect(graphWidth).toBeGreaterThan(0)

      // The header is sticky and overlaps the scrollport once scrolled; a strip
      // that landed on it would compare two identical shots of the header forever.
      const header = await editor.locator('[data-testid="gitGraph-header"]').boundingBox()
      if (!header) throw new Error('git graph header has no bounding box')

      /** Fresh geometry every time: hovering and selecting can reflow the editor
       *  area, so a strip captured once and reused would silently drift. */
      const geometry = async () => {
        const box = await row.boundingBox()
        if (!box) throw new Error('commit row has no bounding box')
        expect(
          box.y,
          'the row must sit clear of the sticky header — otherwise this lane strip ' +
            'would be a slice of the header, which nothing here can change',
        ).toBeGreaterThanOrEqual(header.y + header.height)
        const x = Math.round(box.x)
        const y = Math.round(box.y)
        const height = Math.round(box.height)
        return {
          // 1px left / 2px right / 3px top and bottom keep the row borders, the
          // column's hard colour stop and the lane lines' row-to-row caps out of
          // the comparison.
          lane: { x: x + 1, y: y + 3, width: Math.round(graphWidth) - 3, height: height - 6 },
          text: { x: x + Math.round(graphWidth) + 4, y: y + 3, width: 160, height: height - 6 },
          // Centre of the lane column. Deliberately not `row.hover()` /
          // `row.click()`: those land on the row's centre, i.e. on the message
          // span, whose `onMouseEnter` fetches the full commit message.
          pointer: { x: x + graphWidth / 2, y: y + height / 2 },
        }
      }

      // Baseline: pointer parked outside the commit list.
      await page.mouse.move(0, 0)
      const baseline = await geometry()
      const laneBaseline = await shoot(page, baseline.lane, dpr)
      const textBaseline = await shoot(page, baseline.text, dpr)

      // Anti-vacuity: with no swimlanes drawn (wrong column width, empty graph)
      // both comparisons below would pass on a flat rectangle of background.
      expect(distinctColours(laneBaseline)).toBeGreaterThanOrEqual(2)

      // -- hover ------------------------------------------------------------
      const hover = await geometry()
      await page.mouse.move(hover.pointer.x, hover.pointer.y)
      // Polling the description area doubles as the repaint barrier: the lane
      // shot below only means something once the hover fill has actually landed
      // (a shot taken before the paint would trivially match the baseline).
      await expect
        .poll(
          async () =>
            changedPixels(
              textBaseline,
              await shoot(page, (await geometry()).text, dpr),
              FILL_THRESHOLD,
            ),
          { timeout: 10_000, message: 'hovering a row should repaint its description area' },
        )
        .toBeGreaterThan(0)
      expect(
        changedPixels(
          laneBaseline,
          await shoot(page, (await geometry()).lane, dpr),
          LANE_THRESHOLD,
        ),
        {
          message: 'hovering a row must leave its swimlane column untouched',
        },
      ).toBe(0)

      // -- selection --------------------------------------------------------
      await page.mouse.click(hover.pointer.x, hover.pointer.y)
      await expect(row).toHaveClass(/rowSelected/)
      await expect
        .poll(
          async () =>
            changedPixels(
              textBaseline,
              await shoot(page, (await geometry()).text, dpr),
              FILL_THRESHOLD,
            ),
          { timeout: 10_000, message: 'selecting a row should repaint its description area' },
        )
        .toBeGreaterThan(0)
      // Geometry is re-read above (per shot) and the sizes are compared, so a
      // reflow reads as a size failure rather than as changed pixels.
      expect(
        changedPixels(
          laneBaseline,
          await shoot(page, (await geometry()).lane, dpr),
          LANE_THRESHOLD,
        ),
        {
          message: 'selecting a row must leave its swimlane column untouched',
        },
      ).toBe(0)

      // -- focus out (active → inactive) ------------------------------------
      // The selection colour follows the *list's* focus, like the Explorer: while the
      // listbox holds focus the row is the active fill (what the shots above pinned);
      // once focus sits elsewhere — here the toolbar's own search box — the same row
      // repaints to the inactive tint, and stays clipped at --graph-width just the same.
      // This is also what pins "clicking a row focuses the list" (onRowClick): drop that
      // focus() and the row would already be inactive when we get here.
      //
      // The repaint is read off `--row-background` — the custom property `.row`'s
      // gradient consumes, i.e. the very value that paints (same read as `--graph-width`
      // above). A pixel strip cannot answer this one: the description area also carries
      // text, whose foreground flips with the focus state, so the strip would report a
      // change even when the fill itself never moved (verified by falsifying the rule).
      const body = editor.locator('[data-testid="gitGraph-scrollBody"]')
      await expect(body).toHaveAttribute('data-focused', 'true')

      const fill = () =>
        row.evaluate((el) => getComputedStyle(el).getPropertyValue('--row-background').trim())
      const activeFill = await fill()
      expect(activeFill, 'the selected row must paint an active fill').not.toBe('')

      await editor.getByRole('searchbox', { name: 'Search commits' }).focus()
      await expect(body).toHaveAttribute('data-focused', 'false')
      await expect
        .poll(fill, {
          timeout: 10_000,
          message: 'losing list focus should repaint the selected row (active → inactive)',
        })
        .not.toBe(activeFill)

      // The inactive fill is a row fill all the same: it must stay clipped at --graph-width.
      expect(
        changedPixels(
          laneBaseline,
          await shoot(page, (await geometry()).lane, dpr),
          LANE_THRESHOLD,
        ),
        {
          message: 'the inactive fill must stay out of the swimlane column too',
        },
      ).toBe(0)
    } finally {
      await closeApp(app)
    }
  })
})
