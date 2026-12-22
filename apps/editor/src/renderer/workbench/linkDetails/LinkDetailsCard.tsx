import { localize } from '@universe-editor/platform'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import styles from './linkDetails.module.css'
import {
  placeLinkCard,
  type LinkAnchorRect,
  type LinkCardPosition,
} from './linkDetailsPlacement.js'
import type { LinkDetailKind, LinkDetails, LinkDetailStatus } from './types.js'

function KindIcon({ kind }: { readonly kind: LinkDetailKind }): ReactNode {
  switch (kind) {
    case 'web':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" />
          <path
            d="M2.5 8h11M8 2.5c2 1.7 2 9.3 0 11M8 2.5c-2 1.7-2 9.3 0 11"
            fill="none"
            stroke="currentColor"
          />
        </svg>
      )
    case 'file':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 2.5h5l3 3v8H4z" fill="none" stroke="currentColor" strokeLinejoin="round" />
          <path d="M9 2.5v3h3" fill="none" stroke="currentColor" />
        </svg>
      )
    case 'heading':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 3l-1.5 10M11.5 3L10 13M3.5 6h9M3 10h9" fill="none" stroke="currentColor" />
        </svg>
      )
    case 'symbol':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 3H4.5v10H6M10 3h1.5v10H10" fill="none" stroke="currentColor" />
        </svg>
      )
    case 'commit':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="2.5" fill="none" stroke="currentColor" />
          <path d="M2 8h3.5M10.5 8H14" fill="none" stroke="currentColor" />
        </svg>
      )
    case 'doc':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3 3h4v10H3zM9 3h4v10H9zM5 5h0M11 5h0" fill="none" stroke="currentColor" />
        </svg>
      )
    case 'action':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3 8h9M9 4.5L12.5 8 9 11.5" fill="none" stroke="currentColor" />
        </svg>
      )
    default:
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M6.5 9.5l3-3M7 5l1-1a2.8 2.8 0 014 4l-1 1M9 11l-1 1a2.8 2.8 0 01-4-4l1-1"
            fill="none"
            stroke="currentColor"
          />
        </svg>
      )
  }
}

function StatusIcon({ severity }: { readonly severity: LinkDetailStatus['severity'] }): ReactNode {
  if (severity === 'warning') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2l6 11H2z" fill="none" stroke="currentColor" strokeLinejoin="round" />
        <path d="M8 6v4M8 11.2v.3" stroke="currentColor" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" />
      <path d="M8 7v4M8 5v.3" stroke="currentColor" />
    </svg>
  )
}

export interface LinkDetailsCardContentProps {
  readonly id: string
  readonly details: LinkDetails
  readonly resolving: boolean
}

export interface LinkDetailsCardProps extends LinkDetailsCardContentProps {
  readonly anchorRect: LinkAnchorRect
  readonly onEnter: () => void
  readonly onLeave: () => void
}

export function LinkDetailsCardContent({
  id,
  details,
  resolving,
}: LinkDetailsCardContentProps): ReactNode {
  return (
    <div className={styles['content']} id={id} role="tooltip" data-link-details-card="">
      <div className={styles['header']}>
        <span className={styles['kindIcon']}>
          <KindIcon kind={details.kind} />
        </span>
        <span className={styles['title']}>{details.title}</span>
      </div>
      {details.location !== undefined && (
        <div className={styles['location']}>{details.location}</div>
      )}
      {details.description !== undefined && (
        <div className={styles['description']}>{details.description}</div>
      )}
      {resolving && (
        <div className={styles['status']} data-severity="info">
          <span className={styles['statusIcon']}>
            <StatusIcon severity="info" />
          </span>
          <span>{localize('linkDetails.resolving', 'Resolving target…')}</span>
        </div>
      )}
      {!resolving && details.status !== undefined && (
        <div className={styles['status']} data-severity={details.status.severity}>
          <span className={styles['statusIcon']}>
            <StatusIcon severity={details.status.severity} />
          </span>
          <span>{details.status.text}</span>
        </div>
      )}
    </div>
  )
}

export function LinkDetailsCard({
  id,
  details,
  anchorRect,
  resolving,
  onEnter,
  onLeave,
}: LinkDetailsCardProps): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<LinkCardPosition | undefined>(undefined)

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const win = element.ownerDocument.defaultView
    const cardRect = element.getBoundingClientRect()
    setPosition(
      placeLinkCard({
        anchor: anchorRect,
        card: { width: cardRect.width, height: cardRect.height },
        viewport: {
          width: win?.innerWidth ?? element.ownerDocument.documentElement.clientWidth,
          height: win?.innerHeight ?? element.ownerDocument.documentElement.clientHeight,
        },
      }),
    )
  }, [anchorRect, details, resolving])

  return (
    <div
      ref={ref}
      className={styles['card']}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      style={{
        visibility: position ? 'visible' : 'hidden',
        ...(position ? { left: `${position.left}px`, top: `${position.top}px` } : {}),
      }}
      data-placement={position?.placement}
    >
      <LinkDetailsCardContent id={id} details={details} resolving={resolving} />
    </div>
  )
}
