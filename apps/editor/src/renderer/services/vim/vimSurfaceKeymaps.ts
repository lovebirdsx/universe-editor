/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Keys that only one view understands, declared next to the view through
 *  `useVimSurfaceKeymap(vimSurfaceKeyFor('list', '<id>'), …)` instead of a
 *  `when: "vimSurfaceId == …"` string in the global table. Kept in one module
 *  so the service can list their ids as known built-ins when it validates
 *  `vim.keymap` (an override of `list.focusSettingsSearch` is legitimate).
 *--------------------------------------------------------------------------------------------*/

import type { IVimKeymapEntry } from '@universe-editor/workbench-ui'

/** Settings rows and TOC: `/` hands focus to the settings search box. */
export const SETTINGS_SURFACE_KEYMAP: readonly IVimKeymapEntry[] = [
  {
    id: 'list.focusSettingsSearch',
    keys: ['/'],
    command: 'workbench.action.focusSettingsSearch',
  },
]

export const KEYBINDINGS_SURFACE_KEYMAP: readonly IVimKeymapEntry[] = [
  {
    id: 'list.focusKeybindingsSearch',
    keys: ['/'],
    command: 'keybindings.editor.searchKeybindings',
  },
]

export const PERFORCE_GRAPH_SURFACE_KEYMAP: readonly IVimKeymapEntry[] = [
  {
    id: 'list.focusPerforceGraphSearch',
    keys: ['/'],
    command: 'perforce-graph.focusSearch',
  },
]

export const GIT_GRAPH_SURFACE_KEYMAP: readonly IVimKeymapEntry[] = [
  {
    id: 'list.focusGitGraphSearch',
    keys: ['/'],
    command: 'git-graph.focusSearch',
  },
]

/** Chat timeline list surface: `n` / `s` / `v` / `V` enter single-card Vim mode on the focused card. */
export const CHAT_CARD_VIM_SURFACE_KEYMAP: readonly IVimKeymapEntry[] = [
  {
    id: 'list.chatCardNormal',
    keys: ['n'],
    command: 'workbench.action.agent.cardVimNormal',
    surfaces: ['list'],
  },
  {
    id: 'list.chatCardJump',
    keys: ['s'],
    command: 'workbench.action.agent.cardVimJump',
    surfaces: ['list'],
  },
  {
    id: 'list.chatCardVisual',
    keys: ['v'],
    command: 'workbench.action.agent.cardVimVisual',
    surfaces: ['list'],
  },
  {
    id: 'list.chatCardVisualLine',
    keys: ['V'],
    command: 'workbench.action.agent.cardVimVisualLine',
    surfaces: ['list'],
  },
]

/**
 * Quick Pick panel (`kind: 'quickPick'`). Normal mode is "browse" over the
 * filtered rows; the dispatcher keeps this kind isolated from the generic list
 * and app tables, so only these keys are claimed and everything else (Space,
 * Tab, Alt+X, Delete, Ctrl+J/K, arrows…) reaches the panel. `i` / `a` / `/`
 * hand focus back to the filter input, `q` / Esc close the picker.
 */
export const quickPickVimKeymap: readonly IVimKeymapEntry[] = [
  {
    id: 'quickPick.focusDown',
    keys: ['j'],
    command: 'list.focusDown',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.focusUp',
    keys: ['k'],
    command: 'list.focusUp',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.first',
    keys: ['g', 'g'],
    command: 'list.focusFirst',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.last',
    keys: ['G'],
    command: 'list.focusLast',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.pageDown',
    keys: ['ctrl+d'],
    command: 'list.pageDown',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.pageUp',
    keys: ['ctrl+u'],
    command: 'list.pageUp',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.activate',
    keys: ['enter'],
    command: 'list.activate',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.find.i',
    keys: ['i'],
    command: 'list.find',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.find.a',
    keys: ['a'],
    command: 'list.find',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.find.slash',
    keys: ['/'],
    command: 'list.find',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.close.q',
    keys: ['q'],
    command: 'workbench.action.closeQuickInput',
    surfaces: ['quickPick'],
  },
  {
    id: 'quickPick.close.escape',
    keys: ['escape'],
    command: 'workbench.action.closeQuickInput',
    surfaces: ['quickPick'],
  },
]

export const VIM_SURFACE_KEYMAPS: readonly IVimKeymapEntry[] = [
  ...SETTINGS_SURFACE_KEYMAP,
  ...KEYBINDINGS_SURFACE_KEYMAP,
  ...PERFORCE_GRAPH_SURFACE_KEYMAP,
  ...GIT_GRAPH_SURFACE_KEYMAP,
  ...CHAT_CARD_VIM_SURFACE_KEYMAP,
  ...quickPickVimKeymap,
]
