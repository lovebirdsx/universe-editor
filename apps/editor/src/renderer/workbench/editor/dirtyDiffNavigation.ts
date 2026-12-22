import type { DirtyDiffRegion } from '../../contributions/dirtyDiff.js'
import { findAdjacentChange } from '../../services/scm/DirtyDiffNavigationService.js'
import type { monaco } from './monaco/MonacoLoader.js'

export function jumpToDirtyDiffChange(
  editor: monaco.editor.ICodeEditor,
  regions: readonly DirtyDiffRegion[],
  direction: 'next' | 'previous',
): boolean {
  const line = editor.getPosition()?.lineNumber ?? 1
  const target = findAdjacentChange(regions, line, direction)
  if (!target) return false
  editor.setPosition({ lineNumber: target.startLine, column: 1 })
  editor.revealLineInCenterIfOutsideViewport(target.startLine)
  return true
}
