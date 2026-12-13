import type { ILayoutService, IViewsService } from '@universe-editor/platform'

export const OUTPUT_VIEW_ID = 'workbench.view.output.main'

// Reveal the part hosting the Output view and hand keyboard focus to the view
// itself — the view's registered focusable is the Monaco textarea, so this lands
// cursor / selection keys in the log editor without a click (VSCode's
// toggleOutput focuses the Output editor the same way). focusView resolves the
// runtime view→container mapping and makes the hosting part visible, so the
// Output view stays reachable after being dragged into another part.
export function revealOutputPanel(
  layoutService: ILayoutService,
  viewsService: IViewsService,
  // Only user-invoked reveals may pull the main window to the front. Extension
  // calls and automatic error reveals must not steal native focus from another
  // application/window.
  source: 'command' | 'restore' = 'command',
): void {
  viewsService.openViewContainerForView(OUTPUT_VIEW_ID)
  void layoutService.focusView(OUTPUT_VIEW_ID, { source })
}
