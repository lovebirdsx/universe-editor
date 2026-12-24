/*---------------------------------------------------------------------------------------------
 *  Shared helper for specs that assert the hover link-details card.
 *
 *  The card dwells 350ms on a pointermove and any window blur or scroll that
 *  moves the anchor cancels it. Parallel workers open and close their own
 *  Electron windows, which can steal focus mid-dwell, so re-pin focus and
 *  re-enter the link until the card for the target anchor is showing. Callers
 *  keep their own content assertions.
 *--------------------------------------------------------------------------------------------*/

import { expect, type Locator, type Page } from '@playwright/test'

export const LINK_DETAILS_CARD = '[data-link-details-card]'

export async function hoverLinkDetails(
  page: Page,
  link: Locator,
  targetText: string,
): Promise<Locator> {
  const card = page.locator(LINK_DETAILS_CARD)
  await expect(async () => {
    await page.bringToFront()
    await page.mouse.move(4, 4)
    await link.hover()
    await expect(card).toContainText(targetText, { timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  return card
}
