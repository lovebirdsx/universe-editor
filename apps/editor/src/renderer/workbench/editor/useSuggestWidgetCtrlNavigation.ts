/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  useSuggestWidgetCtrlNavigation — Ctrl+J/K step Monaco's completion list.
 *
 *  Monaco only binds ArrowUp/ArrowDown. Ctrl+J would toggle the panel and
 *  Ctrl+K start a chord: the workbench dispatcher resolves both on document
 *  capture, before Monaco's own keybinding service (bubble) can see them, so an
 *  editor keybinding cannot win. An overlay layer in ctrlNavigationRegistry
 *  claims the stroke on window capture, exactly like the menu / ACP-popover
 *  aliases, and leaves the keys global whenever the widget is closed.
 *
 *  Visibility is read per stroke instead of kept in state: the widget opens and
 *  closes without a React render, and a null getElement simply deactivates the
 *  layer for that stroke.
 *--------------------------------------------------------------------------------------------*/

import { useCtrlNavigationLayer } from '@universe-editor/workbench-ui'
import { isSuggestWidgetVisible } from '../../services/editor/editorFocus.js'
import type { monaco } from './monaco/MonacoLoader.js'

export function useSuggestWidgetCtrlNavigation(editorRef: {
  readonly current: monaco.editor.IStandaloneCodeEditor | null
}): void {
  useCtrlNavigationLayer({
    kind: 'overlay',
    focus: 'within',
    // Monaco's focus lives in an editable textarea / edit-context host.
    allowEditableFocus: true,
    // Ctrl+H/L keep Replace / expand-line-selection.
    directions: ['up', 'down'],
    getElement: () => {
      const editor = editorRef.current
      if (editor === null || !isSuggestWidgetVisible(editor)) return null
      return editor.getContainerDomNode()
    },
    onMove: (direction) => {
      editorRef.current?.trigger(
        'keyboard',
        direction === 'down' ? 'selectNextSuggestion' : 'selectPrevSuggestion',
        null,
      )
    },
  })
}
