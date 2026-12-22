import type { IDisposable } from '@universe-editor/platform'
import { isElementLike } from '@universe-editor/workbench-ui'

export type EditorNavigationDirection = 'previous' | 'next'

const installedRoots = new WeakSet<Element>()

function owningRoot(event: MouseEvent): Element | undefined {
  for (const node of event.composedPath()) {
    if (typeof node === 'object' && node !== null && installedRoots.has(node as Element)) {
      return node as Element
    }
  }
  return undefined
}

function nearestMonacoEditor(event: MouseEvent): Element | undefined {
  for (const node of event.composedPath()) {
    if (isElementLike(node) && node.classList.contains('monaco-editor')) return node
  }
  return undefined
}

export function attachEditorMouseNavigation(
  root: HTMLElement,
  onNavigate: (direction: EditorNavigationDirection) => void,
  getEditorNodes?: () => readonly (Element | null | undefined)[],
): IDisposable {
  let claimedButton: number | undefined

  const onMouseDown = (event: MouseEvent): void => {
    claimedButton = undefined
    if (!event.altKey || (event.button !== 3 && event.button !== 4)) return
    if (owningRoot(event) !== root) return
    if (getEditorNodes) {
      const editorNode = nearestMonacoEditor(event)
      if (!editorNode || !getEditorNodes().includes(editorNode)) return
    }

    claimedButton = event.button
    event.preventDefault()
    event.stopPropagation()
    // 与浏览器“后退/前进”习惯相反：后退侧键落下一处更改，前进侧键落上一处更改
    onNavigate(event.button === 3 ? 'next' : 'previous')
  }

  // The browser can perform side-button history navigation on release. Follow
  // the claim made on press, even if Alt was released (or the pointer moved)
  // before the button came up.
  const onMouseUp = (event: MouseEvent): void => {
    if (claimedButton === undefined || event.button !== claimedButton) return
    claimedButton = undefined
    event.preventDefault()
    event.stopPropagation()
  }

  const clearClaimOutsideRoot = (event: MouseEvent): void => {
    if (event.button === claimedButton) claimedButton = undefined
  }
  const view = root.ownerDocument.defaultView

  installedRoots.add(root)
  root.addEventListener('mousedown', onMouseDown, { capture: true, passive: false })
  root.addEventListener('mouseup', onMouseUp, { capture: true, passive: false })
  view?.addEventListener('mouseup', clearClaimOutsideRoot)

  return {
    dispose: () => {
      installedRoots.delete(root)
      root.removeEventListener('mousedown', onMouseDown, { capture: true })
      root.removeEventListener('mouseup', onMouseUp, { capture: true })
      view?.removeEventListener('mouseup', clearClaimOutsideRoot)
    },
  }
}
