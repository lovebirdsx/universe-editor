/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Shared SCM building blocks reused by ScmView (body) and ScmViewToolbar
 *  (title bar): menu resolution, the icon ActionButton, and the title overflow
 *  menu. Kept here so the toolbar — which renders in the view's title bar, a
 *  separate React subtree from the body — doesn't duplicate them.
 *--------------------------------------------------------------------------------------------*/

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { ChevronRight, Loader2 } from 'lucide-react'
import { createPortal } from 'react-dom'
import {
  computePointAnchoredPosition,
  computeSubmenuPosition,
  useTransformFreePlacement,
  type IAnchorRect,
  type IViewportSize,
  type SubmenuDirection,
} from '@universe-editor/workbench-ui'
import {
  CommandsRegistry,
  ContextKeyExpr,
  isSubmenuEntry,
  markAsSingleton,
  MenuId,
  MenuRegistry,
  runWithInvocationModifiers,
  type ContextKeyExpression,
  type IContext,
} from '@universe-editor/platform'
import { resolveIcon } from '../icons/icon-map.js'
import { SCM_HOVER_LEADING_COMMANDS } from '../../services/scm/scmRowCommands.js'
import styles from './ScmView.module.css'

export type ViewMode = 'list' | 'tree'

/** The repo's folder name (main → project dir, submodule → submodule dir). */
export function repoShortName(sc: { label: string; rootUri: string | undefined }): string {
  const p = (sc.rootUri ?? sc.label).replace(/[\\/]+$/, '')
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i === -1 ? p : p.slice(i + 1)
}

export interface ActionItem {
  readonly id: string
  readonly title: string
  readonly command: string
  readonly icon?: string | undefined
  readonly group?: string | undefined
}

export function evalWhen(
  when: string | ContextKeyExpression | undefined,
  scope: Record<string, unknown>,
): boolean {
  if (!when) return true
  const expr = typeof when === 'string' ? ContextKeyExpr.deserialize(when) : when
  if (!expr) return true
  return expr.evaluate({ getValue: (key: string) => scope[key] } as IContext)
}

/** Re-render trigger that fires whenever any menu or command contribution changes. */
export function useMenuRevision(): number {
  const [rev, setRev] = useState(0)
  useLayoutEffect(() => {
    // markAsSingleton: a page-reload unmount (beforeunload) snapshots leaks
    // before this effect's cleanup flushes, which would otherwise report the
    // subscription. A normal unmount still disposes it. Mirrors useTitleBarMenus.
    const menuSub = markAsSingleton(MenuRegistry.onDidChangeMenu(() => setRev((v) => v + 1)))
    const cmdSub = markAsSingleton(CommandsRegistry.onDidChangeCommands(() => setRev((v) => v + 1)))
    return () => {
      menuSub.dispose()
      cmdSub.dispose()
    }
  }, [])
  return rev
}

/** Menu items for a location filtered by `when`, resolved to ActionItems. */
export function menuActions(
  menuId: MenuId,
  scope: Record<string, unknown>,
  group?: string,
): ActionItem[] {
  const out: ActionItem[] = []
  for (const entry of MenuRegistry.getMenuItems(menuId)) {
    if (isSubmenuEntry(entry)) continue
    if (group !== undefined && entry.group !== group) continue
    if (!evalWhen(entry.when, scope)) continue
    const cmd = CommandsRegistry.getCommand(entry.command)
    out.push({
      id: entry.command,
      title: entry.title ?? cmd?.metadata?.description ?? entry.command,
      command: entry.command,
      icon: entry.icon,
      group: entry.group,
    })
  }
  return out
}

/**
 * The actions a row's hover strip renders, picked out of the full menu for the
 * location: the `inline` group, led by the host-owned open commands. Those are
 * contributed to the right-click menu's `1_open` group (VSCode orders "open"
 * first) rather than to `inline`, so the strip has to name them — see
 * SCM_HOVER_LEADING_COMMANDS. Selecting by command id keeps a single menu
 * contribution behind both surfaces instead of the two definitions that used to
 * drift apart.
 *
 * `all` arrives sorted for the menu, where the group's own `order` decides; the
 * leading pair is ordered by the constant instead, so the strip does not depend
 * on a menu ordering it isn't rendered in.
 */
export function hoverRowActions(all: readonly ActionItem[]): ActionItem[] {
  const byCommand = new Map(all.map((a) => [a.command, a]))
  const leading = SCM_HOVER_LEADING_COMMANDS.map((id) => byCommand.get(id)).filter(
    (a): a is ActionItem => a !== undefined,
  )
  return [...leading, ...all.filter((a) => a.group === 'inline')]
}

/** Icon button that falls back to its title text when no icon is mapped. While
 * `busy`, the button is disabled and its own icon spins (the git syncing idiom)
 * so a long-running command (e.g. SCM refresh) can't be re-triggered mid-flight
 * and the progress hint sits right where the user clicked. A command without an
 * icon falls back to a generic spinner so some feedback remains. */
export function ActionButton({
  action,
  busy,
  onRun,
}: {
  action: ActionItem
  busy?: boolean
  onRun: (e: ReactMouseEvent) => void
}) {
  const Icon = resolveIcon(action.icon)
  const Glyph = busy === true ? (Icon ?? Loader2) : Icon
  return (
    <button
      type="button"
      className={styles['actionButton']}
      data-tooltip={action.title}
      data-tooltip-command={action.command}
      aria-label={action.title}
      disabled={busy === true}
      onClick={(e) => runWithInvocationModifiers(e, () => onRun(e))}
      data-testid={`scm-title-action-${action.command}`}
    >
      {Glyph ? (
        <Glyph
          size={16}
          strokeWidth={1.6}
          {...(busy === true
            ? {
                className: styles['actionButtonSpin'],
                'data-testid': 'scm-title-action-spin',
              }
            : {})}
        />
      ) : (
        <span>{action.title}</span>
      )}
    </button>
  )
}

export type OverflowRow =
  | { kind: 'separator'; id: string; label?: string }
  | { kind: 'item'; id: string; label?: string; icon?: string | undefined; run?: () => void }
  | {
      kind: 'submenu'
      id: string
      label?: string
      icon?: string | undefined
      children: OverflowRow[]
    }

/**
 * Resolve a MenuId into renderable overflow rows, recursing into submenu
 * contributions. `navigation` items are skipped (they live inline in the
 * toolbar). Group changes insert a separator so VSCode-style sections stay
 * visually distinct.
 */
export function menuToRows(
  menuId: MenuId,
  scope: Record<string, unknown>,
  runCommand: (command: string) => void,
): OverflowRow[] {
  const rows: OverflowRow[] = []
  let prevGroup: string | undefined
  let started = false
  for (const entry of MenuRegistry.getMenuItems(menuId)) {
    if (entry.group === 'navigation') continue
    if (!evalWhen(entry.when, scope)) continue
    if (started && entry.group !== prevGroup) {
      rows.push({ kind: 'separator', id: `sep-${prevGroup ?? ''}-${entry.group ?? ''}` })
    }
    prevGroup = entry.group
    started = true
    if (isSubmenuEntry(entry)) {
      rows.push({
        kind: 'submenu',
        id: entry.submenu,
        label: entry.title,
        icon: entry.icon,
        children: menuToRows(entry.submenu, scope, runCommand),
      })
    } else {
      const cmd = CommandsRegistry.getCommand(entry.command)
      rows.push({
        kind: 'item',
        id: entry.command,
        label: entry.title ?? cmd?.metadata?.description ?? entry.command,
        icon: entry.icon,
        run: () => runCommand(entry.command),
      })
    }
  }
  return rows
}

export function TitleOverflowMenu({
  anchor,
  rows,
  onClose,
  parentRow,
  direction = 'right',
}: {
  anchor: { x: number; y: number }
  rows: OverflowRow[]
  onClose: () => void
  /**
   * The row this level hangs off, when it is a submenu rather than the top
   * level; `anchor` is then unused. Held as the element, not a measured rect, so
   * the panel keeps up when the parent menu scrolls.
   */
  parentRow?: HTMLElement
  direction?: SubmenuDirection
}) {
  const ref = useRef<HTMLUListElement>(null)
  const [openSub, setOpenSub] = useState<{
    id: string
    row: HTMLElement
    rows: OverflowRow[]
  } | null>(null)

  // Read off the props so `compute` does not change identity on every render
  // (the object literal callers pass as `anchor` would).
  const { x: anchorX, y: anchorY } = anchor

  const compute = useCallback(
    (panel: IViewportSize, viewport: IViewportSize) => {
      if (!parentRow) {
        return {
          ...computePointAnchoredPosition(viewport, panel, { x: anchorX, y: anchorY }),
          direction,
        }
      }
      const r = parentRow.getBoundingClientRect()
      const rect: IAnchorRect = { top: r.top, left: r.left, width: r.width, height: r.height }
      return computeSubmenuPosition(viewport, panel, rect, direction)
    },
    [anchorX, anchorY, parentRow, direction],
  )

  const { placement, style } = useTransformFreePlacement(ref, compute)

  useEffect(() => {
    const onDocClick = (e: MouseEvent): void => {
      // Ignore clicks inside any level of the (portalled) menu stack.
      if ((e.target as Element | null)?.closest('[data-overflow-menu]')) return
      onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return createPortal(
    <>
      <ul
        ref={ref}
        role="menu"
        data-overflow-menu=""
        className={styles['overflowMenu']}
        style={style}
      >
        {rows.map((row) => {
          if (row.kind === 'separator') {
            return row.label ? (
              <li key={row.id} className={styles['overflowSeparatorLabel']}>
                {row.label}
              </li>
            ) : (
              <li key={row.id} role="separator" className={styles['overflowSeparator']} />
            )
          }
          const Icon = resolveIcon(row.icon)
          const iconEl = Icon ? (
            <Icon size={16} strokeWidth={1.6} />
          ) : (
            <span className={styles['overflowIconGap']} />
          )
          if (row.kind === 'submenu') {
            return (
              <li
                key={row.id}
                role="menuitem"
                className={styles['overflowItem']}
                tabIndex={-1}
                onMouseEnter={(e) => {
                  setOpenSub({ id: row.id, row: e.currentTarget, rows: row.children })
                }}
              >
                {iconEl}
                <span className={styles['overflowItemLabel']}>{row.label}</span>
                <ChevronRight
                  size={12}
                  strokeWidth={1.75}
                  className={styles['overflowSubmenuArrow']}
                  aria-hidden="true"
                />
              </li>
            )
          }
          return (
            <li
              key={row.id}
              role="menuitem"
              className={styles['overflowItem']}
              tabIndex={-1}
              onMouseEnter={() => setOpenSub(null)}
              onClick={(e) => {
                onClose()
                runWithInvocationModifiers(e, () => row.run?.())
              }}
            >
              {iconEl}
              <span className={styles['overflowItemLabel']}>{row.label}</span>
            </li>
          )
        })}
      </ul>
      {openSub && (
        <TitleOverflowMenu
          key={openSub.id}
          anchor={anchor}
          rows={openSub.rows}
          parentRow={openSub.row}
          direction={placement?.direction ?? direction}
          onClose={onClose}
        />
      )}
    </>,
    document.body,
  )
}
