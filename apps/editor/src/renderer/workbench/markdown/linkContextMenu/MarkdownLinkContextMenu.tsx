import { ListMenu, copyText, type ListMenuEntry } from '@universe-editor/workbench-ui'
import { localize, type URI } from '@universe-editor/platform'
import { useMemo } from 'react'
import { renderMenuIcon } from '../../icons/menuIcon.js'
import { useMarkdownRevealFileLink } from '../useMarkdownRevealFileLink.js'
import type { MarkdownLinkContextTarget } from './markdownLinkContext.js'

export interface MarkdownLinkContextMenuProps {
  readonly x: number
  readonly y: number
  readonly linkElement: HTMLAnchorElement
  readonly target: MarkdownLinkContextTarget
  readonly baseUri: URI | undefined
  readonly onClose: () => void
}

export function MarkdownLinkContextMenu({
  x,
  y,
  linkElement,
  target,
  baseUri,
  onClose,
}: MarkdownLinkContextMenuProps) {
  const revealFileLink = useMarkdownRevealFileLink(baseUri)

  const items = useMemo((): readonly ListMenuEntry[] => {
    const entries: ListMenuEntry[] = [
      {
        kind: 'item',
        id: 'open',
        label: localize('markdown.linkContextMenu.open', 'Open'),
        icon: target.kind === 'external' ? 'link-external' : 'go-to-file',
        run: () => openLink(linkElement, target),
      },
      {
        kind: 'item',
        id: 'copy',
        label: localize('markdown.linkContextMenu.copy', 'Copy'),
        icon: 'copy',
        run: () => copyText(target.href, linkElement.ownerDocument),
      },
    ]
    if (target.kind === 'file' && target.path !== undefined && target.path.length > 0) {
      const path = target.path
      entries.push({
        kind: 'item',
        id: 'reveal',
        label: localize('action.openContainingFolder.title', 'Open Containing Folder'),
        icon: 'reveal',
        run: () => revealFileLink(path),
      })
    }
    return entries
  }, [linkElement, target, revealFileLink])

  return (
    <ListMenu
      items={items}
      anchor={{ x, y }}
      renderIcon={renderMenuIcon}
      targetDocument={linkElement.ownerDocument}
      onClose={onClose}
    />
  )
}

function openLink(linkElement: HTMLAnchorElement, target: MarkdownLinkContextTarget): void {
  // External URLs bypass the anchor so the open uses the link's own window (an
  // auxiliary editor window, not the main one); the main process routes http(s)
  // to the OS browser.
  if (target.kind === 'external') {
    linkElement.ownerDocument.defaultView?.open(target.href, '_blank', 'noopener,noreferrer')
    return
  }
  // Everything else reuses the link's own activation — file resolution, markdown
  // preview routing, anchor scrolling and symbol lookup stay in one place.
  linkElement.click()
}
