import { useOwnerDocument } from '@universe-editor/workbench-ui'
import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { LinkDetailsCard } from './LinkDetailsCard.js'
import { LinkDetailsController } from './LinkDetailsController.js'

/**
 * Mounted once per window. Surfaces only register their reading roots; this host
 * owns pointer/focus delegation and the single card, so two reading panes never
 * produce two cards at once.
 */
export function LinkDetailsHost(): ReactNode {
  const doc = useOwnerDocument() ?? document
  const controller = useMemo(() => new LinkDetailsController(doc), [doc])
  useEffect(() => {
    controller.start()
    return () => controller.dispose()
  }, [controller])
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )
  if (!state) return null
  return createPortal(
    <LinkDetailsCard
      id={`link-details-${state.id}`}
      details={state.details}
      anchorRect={state.anchorRect}
      resolving={state.resolving}
      onEnter={controller.onCardEnter}
      onLeave={controller.onCardLeave}
    />,
    doc.body ?? doc.documentElement,
  )
}
