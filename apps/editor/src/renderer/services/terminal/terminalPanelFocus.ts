import type { ILayoutService } from '@universe-editor/platform'

export const TERMINAL_VIEW_ID = 'workbench.view.terminal.main'

/**
 * Focus the panel's active terminal through the layout service. Direct
 * `TerminalManagerService.focus()` only moves DOM focus; when the command comes
 * from an auxiliary window the keyboard stays there. `source: 'command'` makes
 * focusView request native focus for the main window first.
 */
export function focusTerminalPanel(layout: ILayoutService): void {
  void layout.focusView(TERMINAL_VIEW_ID, { source: 'command' })
}
