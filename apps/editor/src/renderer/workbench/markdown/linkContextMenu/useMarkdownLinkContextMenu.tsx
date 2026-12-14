import type { URI } from '@universe-editor/platform'
import { isKeyupContextMenuSupplement } from '@universe-editor/workbench-ui'
import { useCallback, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { MarkdownLinkContextMenu } from './MarkdownLinkContextMenu.js'
import {
  findMarkdownLinkAnchor,
  readMarkdownLinkContextTarget,
  type MarkdownLinkContextTarget,
} from './markdownLinkContext.js'

interface MarkdownLinkMenuState {
  readonly x: number
  readonly y: number
  readonly linkElement: HTMLAnchorElement
  readonly target: MarkdownLinkContextTarget
}

export interface MarkdownLinkContextMenuHost {
  readonly onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
  readonly menu: ReactNode
}

/**
 * Right-click handling for rendered Markdown links. Only a real link target is
 * intercepted: non-link right-clicks return without preventing the event, so the
 * host surface (e.g. the ACP chat card menu) keeps its own behavior.
 */
export function useMarkdownLinkContextMenu(options: {
  readonly baseUri: URI | undefined
}): MarkdownLinkContextMenuHost {
  const { baseUri } = options
  const [state, setState] = useState<MarkdownLinkMenuState | undefined>(undefined)

  const onContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>): void => {
    if (isKeyupContextMenuSupplement(event)) return
    const linkElement = findMarkdownLinkAnchor(event.target)
    if (!linkElement) return
    const target = readMarkdownLinkContextTarget(linkElement)
    if (!target) return
    event.preventDefault()
    event.stopPropagation()
    setState({ x: event.clientX, y: event.clientY, linkElement, target })
  }, [])

  const close = useCallback((): void => setState(undefined), [])

  return {
    onContextMenu,
    menu: state ? (
      <MarkdownLinkContextMenu
        x={state.x}
        y={state.y}
        linkElement={state.linkElement}
        target={state.target}
        baseUri={baseUri}
        onClose={close}
      />
    ) : null,
  }
}
