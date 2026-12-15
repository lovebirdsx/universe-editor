/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Maps a session display-status id to a lucide status icon, mirroring the
 *  resolver pattern of `agentIcon.tsx`. Kept distinct from the agent-logo
 *  resolver so quick pick rows can carry both an agent and a status glyph.
 *--------------------------------------------------------------------------------------------*/

import {
  Circle,
  CircleDashed,
  CircleX,
  Hourglass,
  Loader2,
  MessageCircleQuestion,
  Moon,
  type LucideIcon,
} from 'lucide-react'
import type { JSX } from 'react'
import { localize } from '@universe-editor/platform'
import type { AcpSessionDisplayStatus } from '../../services/acp/session/acpSessionStatus.js'
import styles from './sessionStatusIcon.module.css'

export interface SessionStatusIconProps {
  readonly size?: number | undefined
  readonly className?: string | undefined
}

type SessionStatusIconComponent = (props: SessionStatusIconProps) => JSX.Element

function spinning(Icon: LucideIcon): SessionStatusIconComponent {
  return ({ size = 14, className }) => (
    <Icon size={size} className={`${className ?? ''} ${styles['spin']}`} aria-hidden />
  )
}

function plain(Icon: LucideIcon): SessionStatusIconComponent {
  return ({ size = 14, className }) => <Icon size={size} className={className} aria-hidden />
}

const ICON_MAP: Record<string, SessionStatusIconComponent> = {
  running: spinning(Loader2),
  connecting: spinning(Loader2),
  idle: plain(Circle),
  errored: plain(CircleX),
  ask: plain(MessageCircleQuestion),
  background: plain(Hourglass),
  dormant: plain(Moon),
  closed: plain(CircleDashed),
}

/** Resolve a display-status id (`'running'` / `'ask'` / …) to a status icon. */
export function resolveSessionStatusIcon(statusId: string): SessionStatusIconComponent {
  return ICON_MAP[statusId] ?? plain(Circle)
}

export function sessionStatusLabel(status: AcpSessionDisplayStatus): string {
  switch (status) {
    case 'running':
      return localize('acp.sessions.running', 'Agent is working')
    case 'connecting':
      return localize('acp.sessions.connecting', 'Connecting…')
    case 'ask':
      return localize('acp.sessions.waiting', 'Waiting for your response')
    case 'background':
      return localize('acp.sessions.background', 'Background tasks still running')
    case 'errored':
      return localize('acp.sessions.startFailed', 'Failed to start')
    case 'dormant':
      return localize(
        'acp.sessions.dormant',
        'Session asleep to save memory — wakes when you use it',
      )
    case 'idle':
      return localize('acp.sessions.idle', 'Idle')
    case 'closed':
      return localize('acp.sessions.closed', 'Session closed')
  }
}

export interface SessionStatusGlyphProps {
  readonly status: string
  readonly label: string
  readonly size?: number
  readonly className?: string | undefined
}

/**
 * Status icon for ordinary list rows. Quick pick's render callback supplies only
 * id, size and class, so it keeps calling the resolver directly.
 */
export function SessionStatusGlyph({
  status,
  label,
  size = 13,
  className,
}: SessionStatusGlyphProps): JSX.Element {
  const Icon = resolveSessionStatusIcon(status)
  return (
    <span
      role="img"
      aria-label={label}
      data-status={status}
      className={className ? `${styles['root']} ${className}` : styles['root']}
    >
      <Icon size={size} />
    </span>
  )
}
