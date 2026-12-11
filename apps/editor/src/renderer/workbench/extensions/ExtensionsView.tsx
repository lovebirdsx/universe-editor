/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ExtensionsView — the Extensions viewlet. The INSTALLED group lists user-
 *  installed extensions only (VSCode parity: built-ins stay out of the default
 *  list); typing `@builtin` in the search box lists the built-in extensions
 *  instead (plain text filters the local list by id/name/description). When a
 *  marketplace is configured (GALLERY_URL set) the "Market Extensions" group
 *  lists installable extensions (most-installed by default, search results
 *  while typing) — marketplace search is skipped for local queries. Dropping
 *  a `.vsix` file onto the view installs/updates it. Focusing the view
 *  (Ctrl+Shift+X) puts the caret in the search box. Clicking a row opens its
 *  detail editor. All state is read through IExtensionsWorkbenchService.
 *
 *  The sections are flattened into one row list so the arrow keys cross section
 *  boundaries in a single index space (`useFlatListNavigation`, the same
 *  keyboard model the trees get from `Tree`). That is also why section collapse
 *  state lives here rather than inside `Section` — the flattening has to know
 *  which bodies are folded away.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, ShieldCheck, Settings } from 'lucide-react'
import { IEditorService, INotificationService, Severity, localize } from '@universe-editor/platform'
import {
  Button,
  IconButton,
  Input,
  Spinner,
  cx,
  dragContainsResources,
  isKeyboardContextMenu,
  reconcileFocusedKeyIndex,
  useFlatListNavigation,
  useScrollRestore,
  type IFlatListNavigation,
  type IFlatListRowProps,
} from '@universe-editor/workbench-ui'
import { useEventValue, useObservable, useService } from '../useService.js'
import { useViewFocusable } from '../useViewFocusable.js'
import {
  recallViewRow,
  recallViewSurface,
  rememberViewRow,
  rememberViewSurface,
} from '../viewFocusMemory.js'
import { readDroppedResources } from '../../services/dnd/resourceDropTransfer.js'
import {
  IExtensionsWorkbenchService,
  EnablementState,
  type IExtensionEntry,
} from '../../services/extensionsWorkbench/ExtensionsWorkbenchService.js'
import {
  filterExtensionEntries,
  parseExtensionListQuery,
} from '../../services/extensionsWorkbench/extensionListQuery.js'
import { ExtensionEditorInput } from '../../services/editor/ExtensionEditorInput.js'
import { EXTENSIONS_VIEW_ID } from '../../services/extensionsWorkbench/extensionsViewIds.js'
import { ExtensionIcon } from './ExtensionIcon.js'
import { InstallInRemoteButton } from './InstallInRemoteButton.js'
import { ExtensionsViewNotification } from './ExtensionsViewNotification.js'
import { ExtensionActionsMenu, type ExtensionActionsMenuState } from './ExtensionActionsMenu.js'
import { extensionsViewState } from './extensionsViewState.js'
import styles from './ExtensionsView.module.css'

const SEARCH_DEBOUNCE_MS = 300

/** The view id — registered in ExtensionsViewContribution, also used by the badge. */
const VIEW_ID = EXTENSIONS_VIEW_ID

interface ExtensionsSection {
  readonly id: string
  readonly title: string
  readonly loading?: boolean
  readonly entries: readonly IExtensionEntry[]
  /** Shown in place of the entries when there are none. */
  readonly emptyMessage: string
}

type ExtensionsRow =
  | { readonly kind: 'header'; readonly key: string; readonly section: ExtensionsSection }
  | {
      readonly kind: 'entry'
      readonly key: string
      readonly entry: IExtensionEntry
    }
  | { readonly kind: 'empty'; readonly key: string; readonly message: string }

/** A navigable row: everything except the "nothing here" placeholders. */
type ExtensionsNavRow = Exclude<ExtensionsRow, { kind: 'empty' }>

interface FlattenedRows {
  /** Render order, placeholders included. */
  readonly rows: readonly ExtensionsRow[]
  /**
   * The arrow-key index space. Placeholder rows are excluded: they carry no
   * action, so stopping on one would show the user a cursor that does nothing.
   * `rows[i].navIndex` is therefore not `i` — use `navIndexOf`.
   */
  readonly navigable: readonly ExtensionsNavRow[]
  /** Render index → navigation index, or -1 for a placeholder. */
  readonly navIndexOf: readonly number[]
  /** Navigation index → its section header's navigation index. */
  readonly headerNavIndexOf: readonly number[]
}

function flattenSections(
  sections: readonly ExtensionsSection[],
  collapsed: ReadonlySet<string>,
): FlattenedRows {
  const rows: ExtensionsRow[] = []
  const navigable: ExtensionsNavRow[] = []
  const navIndexOf: number[] = []
  const headerNavIndexOf: number[] = []
  let currentHeaderNavIndex = -1

  const push = (row: ExtensionsRow) => {
    rows.push(row)
    if (row.kind === 'empty') {
      navIndexOf.push(-1)
      return
    }
    navIndexOf.push(navigable.length)
    if (row.kind === 'header') currentHeaderNavIndex = navigable.length
    headerNavIndexOf.push(currentHeaderNavIndex)
    navigable.push(row)
  }

  for (const section of sections) {
    push({ kind: 'header', key: `header:${section.id}`, section })
    if (collapsed.has(section.id)) continue
    for (const entry of section.entries) {
      // Namespaced: the same extension can appear under both INSTALLED and
      // MARKETPLACE, and a duplicated row key would collapse them into one.
      push({ kind: 'entry', key: `${section.id}:${entry.id}`, entry })
    }
    if (section.entries.length === 0 && section.loading !== true) {
      push({ kind: 'empty', key: `empty:${section.id}`, message: section.emptyMessage })
    }
  }
  return { rows, navigable, navIndexOf, headerNavIndexOf }
}

export function ExtensionsView() {
  const service = useService(IExtensionsWorkbenchService)
  const editorService = useService(IEditorService)
  const notificationService = useService(INotificationService)

  // Re-read the facade's live snapshot whenever it fires onDidChange.
  const { installed, searching, results, remoteLabel, notification } = useEventValue(
    service.onDidChange,
    useCallback(
      () => ({
        installed: service.getInstalled(),
        searching: service.searching,
        results: service.getSearchResults(),
        remoteLabel: service.remoteLabel,
        notification: service.getExtensionsNotification(),
      }),
      [service],
    ),
  )

  const [marketplaceEnabled, setMarketplaceEnabled] = useState(false)
  const query = useObservable(extensionsViewState.query)
  const listQuery = parseExtensionListQuery(query)
  const [dropActive, setDropActive] = useState(false)
  const [menu, setMenu] = useState<ExtensionActionsMenuState | undefined>(undefined)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const [focusedKey, setFocusedKey] = useState<string | undefined>(undefined)
  const [focusSurface, setFocusSurface] = useState<'input' | 'list'>(() =>
    recallViewSurface(VIEW_ID) === 'list' ? 'list' : 'input',
  )
  const inputRef = useRef<HTMLInputElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const getContainer = useCallback(() => scrollRef.current, [])

  useScrollRestore('extensions', getContainer)

  // Return to the surface the user left from: the list when they were on a row,
  // otherwise the query input.
  useViewFocusable(
    VIEW_ID,
    useCallback(
      () => (focusSurface === 'list' ? (scrollRef.current ?? inputRef.current) : inputRef.current),
      [focusSurface],
    ),
  )
  const focusInput = useCallback(() => {
    setFocusSurface('input')
    rememberViewSurface(VIEW_ID, 'input')
  }, [])
  const focusList = useCallback(() => {
    setFocusSurface('list')
    rememberViewSurface(VIEW_ID, 'list')
  }, [])

  useEffect(() => {
    void service.isMarketplaceEnabled().then((enabled) => {
      setMarketplaceEnabled(enabled)
      if (enabled) void service.loadFeatured()
    })
    void service.refreshInstalled()
  }, [service])

  const onQueryChange = useCallback((value: string) => {
    extensionsViewState.setQuery(value)
  }, [])

  // The title-bar menu writes the same store, so both entry points share one
  // debounce/marketplace path. The ref skips the initial run: mounting already
  // loads the featured list.
  const previousQueryRef = useRef(query)
  useEffect(() => {
    if (previousQueryRef.current === query) return
    previousQueryRef.current = query
    const timer = setTimeout(() => {
      // Local-only queries (@builtin / @updates) never hit the marketplace.
      const local = parseExtensionListQuery(query)
      if (local.builtin || local.outdated) return
      if (query.trim()) void service.search(query)
      else void service.loadFeatured()
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query, service])

  // Preserve component-state semantics: a rebuilt view starts with an empty
  // search box (and this also keeps tests isolated from the module-level store).
  useEffect(() => () => extensionsViewState.reset(), [])

  const openDetail = useCallback(
    (entry: IExtensionEntry) => {
      void editorService.openEditor(new ExtensionEditorInput(entry.id))
    },
    [editorService],
  )

  const openMenu = useCallback((entry: IExtensionEntry, x: number, y: number, keyboard = false) => {
    setMenu({ entry, x, y, keyboard })
  }, [])

  const toggleSection = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])

  const setSectionCollapsed = useCallback((id: string, value: boolean) => {
    setCollapsed((prev) => {
      if (prev.has(id) === value) return prev
      const next = new Set(prev)
      if (value) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const noResults = localize('extensions.noResults', 'No extensions found')
  // The entry filtering lives inside the memo rather than above it: every step
  // allocates a fresh array, so hoisting it would give `sections` a new input
  // identity on every render and defeat both this memo and `rows` below.
  const sections = useMemo<readonly ExtensionsSection[]>(() => {
    const visibleEntries = filterExtensionEntries(installed, listQuery)
    // In a remote workspace the INSTALLED group splits into the effective remote
    // side and the local side (built-ins are only listed under @builtin, which
    // keeps the single-section rendering below).
    const splitRemote = remoteLabel !== undefined && !listQuery.builtin

    const list: ExtensionsSection[] = []
    if (splitRemote) {
      list.push({
        id: 'remote',
        title: remoteLabel,
        entries: visibleEntries.filter((e) => e.remote === true),
        emptyMessage: listQuery.text
          ? noResults
          : localize('extensions.noneInstalled', 'No extensions installed'),
      })
      list.push({
        id: 'local',
        title: localize('extensions.group.local', 'Local'),
        entries: visibleEntries.filter((e) => e.remote !== true),
        emptyMessage: localize('extensions.noneInstalled.local', 'No local extensions installed'),
      })
    } else {
      list.push({
        id: 'installed',
        title: listQuery.builtin
          ? localize('extensions.group.builtin', 'Built-in')
          : localize('extensions.group.installed', 'Installed'),
        entries: visibleEntries,
        emptyMessage:
          listQuery.text || listQuery.builtin
            ? noResults
            : localize('extensions.noneInstalled', 'No extensions installed'),
      })
    }
    if (marketplaceEnabled && !listQuery.builtin && !listQuery.outdated) {
      list.push({
        id: 'marketplace',
        title: localize('extensions.group.marketplace', 'Market Extensions'),
        loading: searching,
        entries: results,
        emptyMessage: noResults,
      })
    }
    return list
  }, [
    installed,
    remoteLabel,
    listQuery.builtin,
    listQuery.outdated,
    listQuery.text,
    marketplaceEnabled,
    searching,
    results,
    noResults,
  ])

  const { rows, navigable, navIndexOf, headerNavIndexOf } = useMemo(
    () => flattenSections(sections, collapsed),
    [sections, collapsed],
  )

  // Keyed, not indexed: searching, collapsing a section, an install finishing or
  // an uninstall all shorten the list, and an index would silently hand the
  // cursor to a different extension.
  const focusedIndex = useMemo(
    () => (focusedKey === undefined ? -1 : navigable.findIndex((row) => row.key === focusedKey)),
    [focusedKey, navigable],
  )

  // A data refresh (uninstall, install completing) can remove the row under the
  // cursor. Searching/collapsing are the user's own layout changes and keep the
  // old behaviour — the cursor is simply gone — but an unrelated refresh must
  // hand it to whatever slid into the removed row's seat instead of leaving it
  // dangling, where the next arrow key jumps to the top of the list.
  const layoutKey = `${query}\0${[...collapsed].sort().join('\0')}`
  const previousRowsRef = useRef<{
    query: string
    layoutKey: string
    rows: readonly ExtensionsNavRow[]
  }>({ query, layoutKey, rows: [] })
  const suppressRecoveryRef = useRef(false)
  useLayoutEffect(() => {
    const previous = previousRowsRef.current
    const keys = navigable.map((row) => row.key)
    previousRowsRef.current = { query, layoutKey, rows: navigable }
    if (previous.layoutKey !== layoutKey) {
      // Marketplace results land after the query render (and the old rows stay
      // listed while the search runs), so a query change arms the suppression
      // even when the old focused row is still visible. It stays armed until
      // the user moves the cursor — only a fresh cursor may be recovered.
      if (previous.query !== query) suppressRecoveryRef.current = true
      else if (focusedKey !== undefined && !keys.includes(focusedKey))
        suppressRecoveryRef.current = true
    }
    if (focusedKey !== undefined && !keys.includes(focusedKey)) {
      // A layout change drops the cursor rather than handing it to a neighbour.
      if (previous.layoutKey !== layoutKey || suppressRecoveryRef.current) {
        setFocusedKey(undefined)
        suppressRecoveryRef.current = false
        return
      }
      // A finished install moves the row from Marketplace to Installed, so the
      // same extension carries a new key — follow the entry before the seat.
      const previousRow = previous.rows.find((row) => row.key === focusedKey)
      const entryId = previousRow?.kind === 'entry' ? previousRow.entry.id : undefined
      const moved =
        entryId === undefined
          ? undefined
          : navigable.find((row) => row.kind === 'entry' && row.entry.id === entryId)
      const index = reconcileFocusedKeyIndex(
        previous.rows.map((row) => row.key),
        keys,
        focusedKey,
      )
      setFocusedKey((moved ?? (index >= 0 ? navigable[index] : undefined))?.key)
    }
  }, [navigable, focusedKey, layoutKey, query])

  // ArrowLeft/ArrowRight need to move the cursor, but the mover comes out of the
  // very hook this handler is passed to — read it through a ref rather than
  // closing over a value that does not exist yet.
  const navRef = useRef<IFlatListNavigation | undefined>(undefined)

  // Tree parity for the section headers: Left folds an expanded section (or
  // jumps an entry back to its header), Right expands a folded one (or steps
  // into its first entry). Shared by the bare arrows and Ctrl+H/Ctrl+L.
  const moveHorizontal = useCallback(
    (direction: 'left' | 'right', index: number) => {
      const row = navigable[index]
      if (!row) return
      if (row.kind === 'entry') {
        const headerIndex = headerNavIndexOf[index] ?? -1
        if (direction === 'left' && headerIndex >= 0) navRef.current?.focusRow(headerIndex)
        return
      }
      const isCollapsed = collapsed.has(row.section.id)
      if (direction === 'left') {
        setSectionCollapsed(row.section.id, true)
      } else if (isCollapsed) {
        setSectionCollapsed(row.section.id, false)
      } else if (row.section.entries.length > 0) {
        navRef.current?.focusRow(index + 1)
      }
    },
    [navigable, headerNavIndexOf, collapsed, setSectionCollapsed],
  )

  const rememberedRowKey = recallViewRow(VIEW_ID)
  const landingIndex =
    rememberedRowKey === undefined ? -1 : navigable.findIndex((row) => row.key === rememberedRowKey)

  const nav = useFlatListNavigation({
    count: navigable.length,
    focusedIndex,
    onFocusChange: useCallback(
      (index: number) => {
        // The user picked a row; a suppression armed by an earlier query no
        // longer applies to this cursor.
        suppressRecoveryRef.current = false
        const key = navigable[index]?.key
        setFocusedKey(key)
        if (key !== undefined) rememberViewRow(VIEW_ID, key)
      },
      [navigable],
    ),
    getItemKey: useCallback((index: number) => navigable[index]?.key ?? '', [navigable]),
    getContainer,
    ...(landingIndex >= 0 ? { landingIndex } : {}),
    ariaLabel: localize('extensions.list', 'Extensions'),
    vimSurfaceId: 'extensions',
    onActivate: useCallback(
      (index: number) => {
        const row = navigable[index]
        if (row?.kind === 'header') toggleSection(row.section.id)
        else if (row?.kind === 'entry') openDetail(row.entry)
      },
      [navigable, toggleSection, openDetail],
    ),
    onRowKeyDown: useCallback(
      (e: React.KeyboardEvent, index: number) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        e.stopPropagation()
        moveHorizontal(e.key === 'ArrowLeft' ? 'left' : 'right', index)
      },
      [moveHorizontal],
    ),
    onMoveHorizontal: moveHorizontal,
    onShiftTab: useCallback(() => inputRef.current?.focus(), []),
  })
  navRef.current = nav

  const onDragOver = useCallback((e: React.DragEvent) => {
    if (!dragContainsResources(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'
    setDropActive(true)
  }, [])

  const onDragLeave = useCallback((e: React.DragEvent) => {
    // Only clear when the pointer actually leaves the view, not on child enter.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setDropActive(false)
  }, [])

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      if (!dragContainsResources(e.dataTransfer)) return
      e.preventDefault()
      e.stopPropagation()
      setDropActive(false)
      const resources = readDroppedResources(e)
      if (resources.length === 0) return
      // 本机路径，不随远端工作区变化：拖入的 .vsix 均来自 OS 本机拖放。
      const nonVsix = resources.filter((uri) => !/\.vsix$/i.test(uri.fsPath))
      if (nonVsix.length > 0) {
        notificationService.notify({
          severity: Severity.Error,
          message: localize(
            'extensions.drop.notVsix',
            'Only .vsix packages can be installed by dropping them here.',
          ),
        })
        return
      }
      for (const uri of resources) void service.installVSIX(uri.fsPath)
    },
    [service, notificationService],
  )

  return (
    <div
      className={cx(styles.container, dropActive && styles.dropActive)}
      data-testid="extensions-view"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className={styles.searchRow}>
        <Input
          ref={inputRef}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onFocus={focusInput}
          placeholder={localize(
            'extensions.search.placeholder',
            'Search Extensions (@builtin for built-ins, @updates for outdated)',
          )}
          aria-label={localize('extensions.search.label', 'Search Extensions')}
        />
      </div>

      {notification && (
        <ExtensionsViewNotification
          notification={notification}
          onDismiss={() => service.dismissExtensionsNotification()}
        />
      )}

      <div
        {...nav.containerProps}
        onFocus={() => {
          nav.containerProps.onFocus()
          focusList()
        }}
        className={styles.scroll}
        ref={scrollRef}
      >
        {rows.map((row, index) => {
          if (row.kind === 'empty') {
            return (
              <div key={row.key} className={styles.empty} role="presentation">
                {row.message}
              </div>
            )
          }
          // Render order != navigation order: placeholders are skipped, so the
          // cursor index has to come from the flattener's mapping.
          const rowProps = nav.getRowProps(navIndexOf[index]!)
          if (row.kind === 'header') {
            return (
              <SectionHeader
                key={row.key}
                section={row.section}
                collapsed={collapsed.has(row.section.id)}
                onToggle={() => toggleSection(row.section.id)}
                rowProps={rowProps}
              />
            )
          }
          return (
            <ExtensionRow
              key={row.key}
              entry={row.entry}
              onOpen={openDetail}
              onInstall={() => void service.install(row.entry)}
              onUpdate={() => void service.update(row.entry.id)}
              onOpenMenu={openMenu}
              rowProps={rowProps}
            />
          )
        })}
      </div>

      {menu && (
        <ExtensionActionsMenu
          state={menu}
          handlers={{
            hasWorkspace: service.hasWorkspace(),
            onOpen: openDetail,
            onUninstall: (entry) => void service.uninstall(entry),
            onSetEnablement: (entry, state) => void service.setEnablement(entry, state),
            onInstallInRemote: (entry) => void service.installInRemote(entry),
            onSetAutoUpdate: (entry, enabled) =>
              void service.setAutoUpdateEnabled(entry.id, enabled),
          }}
          onClose={() => setMenu(undefined)}
        />
      )}
    </div>
  )
}

function SectionHeader({
  section,
  collapsed,
  onToggle,
  rowProps,
}: {
  section: ExtensionsSection
  collapsed: boolean
  onToggle: () => void
  rowProps: IFlatListRowProps
}) {
  return (
    <div
      {...rowProps}
      className={styles.sectionHeader}
      aria-expanded={!collapsed}
      data-testid="extension-section-header"
      onClick={(e) => {
        rowProps.onClick(e)
        onToggle()
      }}
    >
      {collapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
      <span className={styles.sectionTitle}>{section.title}</span>
      {section.loading === true && <Spinner size={12} />}
    </div>
  )
}

function ExtensionRow({
  entry,
  onOpen,
  onInstall,
  onUpdate,
  onOpenMenu,
  rowProps,
}: {
  entry: IExtensionEntry
  onOpen: (entry: IExtensionEntry) => void
  onInstall: () => void
  onUpdate: () => void
  onOpenMenu: (entry: IExtensionEntry, x: number, y: number, keyboard?: boolean) => void
  rowProps: IFlatListRowProps
}) {
  const userDisabled = entry.installed && !entry.enabled
  const versionIncompatible = entry.isVersionIncompatible
  const rowDisabled = userDisabled || versionIncompatible
  const workspaceScoped =
    entry.enablementState === EnablementState.DisabledWorkspace ||
    entry.enablementState === EnablementState.EnabledWorkspace
  const onContextMenu = (e: React.MouseEvent) => {
    if (!entry.installed) return
    e.preventDefault()
    e.stopPropagation()
    onOpenMenu(entry, e.clientX, e.clientY, isKeyboardContextMenu(e))
  }
  return (
    <div
      {...rowProps}
      className={cx(styles.row, rowDisabled && styles.disabledRow)}
      onClick={(e) => {
        rowProps.onClick(e)
        onOpen(entry)
      }}
      onContextMenu={onContextMenu}
      data-testid="extension-row"
    >
      <div className={styles.icon}>
        <ExtensionIcon entry={entry} size={42} />
      </div>
      <div className={styles.body}>
        <div className={styles.title}>
          <span className={styles.name}>{entry.displayName}</span>
          {entry.isUnderDevelopment && (
            <span
              className={styles.badge}
              data-tooltip={entry.local?.location}
              data-testid="extension-dev-badge"
            >
              {localize('extensions.development', 'Development')}
            </span>
          )}
          {userDisabled && (
            <span className={cx(styles.badge, styles.disabledBadge)}>
              {workspaceScoped
                ? localize('extensions.disabledWorkspace', 'Disabled (Workspace)')
                : localize('extensions.disabled', 'Disabled')}
            </span>
          )}
          {versionIncompatible && (
            <span
              className={cx(styles.badge, styles.disabledBadge)}
              data-tooltip={entry.validationMessage}
              data-testid="extension-version-incompatible"
            >
              {localize('extensions.versionIncompatible', 'Disabled (requires universe {reason})', {
                reason: entry.validationMessage ?? '',
              })}
            </span>
          )}
          {!entry.installed && entry.installIncompatible && (
            <span
              className={cx(styles.badge, styles.disabledBadge)}
              data-testid="extension-install-incompatible"
            >
              {localize('extensions.installIncompatible', 'Incompatible with current version')}
            </span>
          )}
          {!entry.installed && entry.installCompatibleVersion !== undefined && (
            <span className={styles.badge} data-testid="extension-install-compatible-version">
              {localize('extensions.installCompatibleVersion', 'Will install version {version}', {
                version: entry.installCompatibleVersion,
              })}
            </span>
          )}
          {entry.activationError && (
            <span
              className={cx(styles.badge, styles.errorBadge)}
              data-tooltip={entry.activationError.stack ?? entry.activationError.message}
              data-testid="extension-activation-error"
            >
              {localize('extensions.activationFailed', 'Activation Failed')}
            </span>
          )}
        </div>
        <div className={styles.description}>{entry.description}</div>
        <div className={styles.footer}>
          <span className={styles.publisher}>
            {entry.publisherDisplayName ?? (entry.publisher || (entry.isBuiltin ? 'universe' : ''))}
          </span>
          <div className={styles.actions} onClick={(e) => e.stopPropagation()}>
            {entry.isBuiltin && (
              <span
                className={styles.builtinIcon}
                data-tooltip={localize('extensions.builtin', 'Built-in')}
                aria-label={localize('extensions.builtin', 'Built-in')}
              >
                <ShieldCheck size={15} />
              </span>
            )}
            {entry.installing ? (
              <Spinner size={14} />
            ) : (
              <>
                {/* Sits beside the gear rather than replacing it: the user can
                    still inspect or uninstall instead of updating. */}
                {entry.updateVersion !== undefined && (
                  <Button onClick={onUpdate} data-testid="extension-update">
                    {localize('extensions.updateTo', 'Update to v{version}', {
                      version: entry.updateVersion,
                    })}
                  </Button>
                )}
                {entry.installableInRemote ? (
                  <InstallInRemoteButton
                    entry={entry}
                    label={localize('extensions.installInRemote', 'Install in Remote')}
                    badgeClassName={styles.badge}
                  />
                ) : entry.installed ? (
                  <IconButton
                    label={localize('extensions.manage', 'Manage')}
                    onClick={(e) =>
                      onOpenMenu(
                        entry,
                        e.currentTarget.getBoundingClientRect().left,
                        e.currentTarget.getBoundingClientRect().bottom,
                      )
                    }
                    data-testid="extension-manage"
                  >
                    <Settings size={16} />
                  </IconButton>
                ) : (
                  <Button onClick={onInstall} disabled={entry.installIncompatible}>
                    {localize('extensions.install', 'Install')}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
