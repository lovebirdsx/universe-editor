/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Form-driven settings editor, VSCode style: left TOC + virtualized flat list
 *  of group headers and setting rows. Search supports `@modified`, `@id:` and
 *  tiered relevance ranking. Query and scroll position persist across tab
 *  switches and reloads (GLOBAL storage); the target tab rides the input's
 *  own serialization.
 *--------------------------------------------------------------------------------------------*/

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  ConfigurationRegistry,
  ConfigurationTarget,
  IConfigurationService,
  IContextKeyService,
  INotificationService,
  IStorageService,
  IWorkspaceService,
  Severity,
  localize,
  type IEditorInput,
} from '@universe-editor/platform'
import {
  VirtualList,
  useFlatListNavigation,
  useOwnerDocument,
  useScrollRestore,
  type VirtualListHandle,
  useVimSurfaceKeymap,
  vimSurfaceKeyFor,
} from '@universe-editor/workbench-ui'
import { SETTINGS_SURFACE_KEYMAP } from '../../services/vim/vimSurfaceKeymaps.js'
import { useOptionalService, useService } from '../useService.js'
import { useEditorGroup } from '../editor/EditorGroupContext.js'
import { isEditorActivationPreservingFocus } from '../editor/editorTabsFocus.js'
import {
  SETTINGS_EDITOR_FOCUS_LIST_EVENT,
  SETTINGS_EDITOR_FOCUS_SEARCH_EVENT,
  SETTINGS_EDITOR_SWITCH_TARGET_EVENT,
} from './preferencesFocus.js'
import { SettingsEditorInput } from '../../services/editor/SettingsEditorInput.js'
import {
  buildFlatModel,
  buildTocEntries,
  estimateFlatItemSize,
  type SettingsFlatItem,
  type SettingsTocEntry,
} from '../../services/preferences/settingsFlatModel.js'
import {
  filterAndRankSettings,
  parseQuery,
  type SettingSearchEntry,
} from '../../services/preferences/settingsSearchModel.js'
import { SettingsScrollPersister } from '../../services/preferences/settingsScrollPersister.js'
import { SettingsRow } from './SettingsRow.js'
import { SettingsToc } from './SettingsToc.js'
import { useSettingsQueryState } from './useSettingsQueryState.js'
import styles from './SettingsEditor.module.css'

type EditableTarget = ConfigurationTarget.User | ConfigurationTarget.Project

/** Rough row size for Ctrl+d/u and PageDown when the scroller has no layout. */
const SETTINGS_ROW_ESTIMATE = 60

function scrollStorageKey(target: EditableTarget): string {
  return target === ConfigurationTarget.Project
    ? 'settingsEditor.scroll.project'
    : 'settingsEditor.scroll.user'
}

function flatItemKey(item: SettingsFlatItem): string {
  return item.kind === 'header' ? `h:${item.id}` : `r:${item.key}`
}

/** Row elements are identified by `data-key` (already on SettingsRow). */
function findSettingsRow(container: HTMLElement, key: string): HTMLElement | null {
  for (const element of Array.from(container.querySelectorAll<HTMLElement>('[data-key]'))) {
    if (element.dataset['key'] === key) return element
  }
  return null
}

/**
 * Enter lands on the row's first control, in document order. The gear action
 * comes last in the row, so it is only reached for settings with no form
 * control (the read-only fallback).
 */
function focusFirstRowControl(row: HTMLElement): void {
  const target = row.querySelector<HTMLElement>(
    'input:not([type="hidden"]), select, textarea, [role="combobox"], button, [tabindex]:not([tabindex="-1"])',
  )
  target?.focus()
}

export function SettingsEditor({ input }: { input: IEditorInput }) {
  const config = useService(IConfigurationService)
  const workspace = useService(IWorkspaceService)
  const notifications = useService(INotificationService)
  const storage = useService(IStorageService)
  const contextKeyService = useOptionalService(IContextKeyService)

  const [activeTarget, setActiveTarget] = useState<EditableTarget>(
    () => (input as SettingsEditorInput).target ?? ConfigurationTarget.User,
  )
  const [hasWorkspace, setHasWorkspace] = useState(() => workspace.current !== null)
  const { query, setQuery } = useSettingsQueryState(storage)
  const [, bump] = useReducer((n: number) => n + 1, 0)
  const [activeTocId, setActiveTocId] = useState<string | undefined>(undefined)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<VirtualListHandle>(null)
  // The Vim list surface owns this pane: it holds the tab stop and the key
  // handlers so rows can stay plain data. The VirtualList inside keeps its own
  // scroller (external scrollers only resolve their ref after this component's
  // child layout effects, which would leave the list window empty on mount).
  const listPaneRef = useRef<HTMLDivElement | null>(null)
  // The pane unmounts when a search has zero results. The focus/context-key
  // listeners below must follow the mounted element, not the first one.
  const [listPane, setListPane] = useState<HTMLDivElement | null>(null)
  const setListPaneElement = useCallback((element: HTMLDivElement | null) => {
    listPaneRef.current = element
    setListPane(element)
  }, [])
  const [focusedKey, setFocusedKey] = useState<string | undefined>(undefined)
  const pendingControlKey = useRef<string | null>(null)
  const doc = useOwnerDocument()
  const group = useEditorGroup()
  const activationId = group?.activationId

  const scrollPersister = useMemo(() => new SettingsScrollPersister(storage), [storage])
  useEffect(() => {
    void scrollPersister.prefetch([
      scrollStorageKey(ConfigurationTarget.User),
      scrollStorageKey(ConfigurationTarget.Project),
    ])
  }, [scrollPersister])
  useScrollRestore(
    scrollStorageKey(activeTarget),
    () => listRef.current?.getScrollElement() ?? null,
    scrollPersister,
  )

  const focusSearch = useCallback(() => {
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }, [])

  useEffect(() => {
    doc?.addEventListener(SETTINGS_EDITOR_FOCUS_SEARCH_EVENT, focusSearch)
    return () => doc?.removeEventListener(SETTINGS_EDITOR_FOCUS_SEARCH_EVENT, focusSearch)
  }, [doc, focusSearch])

  // The listener above must register unconditionally; only the automatic focus
  // honors the tab strip. Vim h/l activates this tab while keeping the keyboard
  // on the strip — Enter or Escape re-activates (activationId bumps) and lands
  // focus in the search box.
  useEffect(() => {
    if (isEditorActivationPreservingFocus(group)) return
    focusSearch()
  }, [focusSearch, group, activationId])

  // Escape inside a row control must return to the list before the global
  // "focus editor group" Escape binding claims it. The binding is gated on this
  // key so it only replaces the stroke while the list's inner control holds it.
  useEffect(() => {
    if (contextKeyService === undefined) return undefined
    const key = contextKeyService.createKey<boolean>('settingsListControlFocus', false)
    if (listPane === null) return () => key.reset()
    const pane = listPane

    const sync = (): void => {
      const active = pane.ownerDocument.activeElement
      key.set(active !== null && active !== pane && pane.contains(active))
    }
    const focusList = () => pane.focus({ preventScroll: true })

    pane.addEventListener('focusin', sync)
    // focusout fires before activeElement settles; re-check after the move.
    const onFocusOut = () => queueMicrotask(sync)
    pane.addEventListener('focusout', onFocusOut)
    pane.ownerDocument.addEventListener(SETTINGS_EDITOR_FOCUS_LIST_EVENT, focusList)
    sync()
    return () => {
      pane.removeEventListener('focusin', sync)
      pane.removeEventListener('focusout', onFocusOut)
      pane.ownerDocument.removeEventListener(SETTINGS_EDITOR_FOCUS_LIST_EVENT, focusList)
      key.reset()
    }
  }, [contextKeyService, listPane])

  // Track workspace open/close to enable/disable the Workspace tab.
  useEffect(() => {
    const d = workspace.onDidChangeWorkspace((w) => {
      const open = w !== null
      setHasWorkspace(open)
      // If workspace closes while Workspace tab is active, fall back to User.
      if (!open) setActiveTarget(ConfigurationTarget.User)
    })
    return () => d.dispose()
  }, [workspace])

  // Listen for external switch-target dispatches (e.g. from OpenWorkspaceSettingsAction).
  useEffect(() => {
    const handler = (e: Event) => {
      const t = (e as CustomEvent<number>).detail as EditableTarget
      if (t === ConfigurationTarget.Project && !workspace.current) return
      setActiveTarget(t)
      ;(input as SettingsEditorInput).switchTarget(t)
    }
    doc?.addEventListener(SETTINGS_EDITOR_SWITCH_TARGET_EVENT, handler)
    return () => doc?.removeEventListener(SETTINGS_EDITOR_SWITCH_TARGET_EVENT, handler)
  }, [input, workspace, doc])

  // Re-render whenever schema registry changes or any configuration value changes.
  useEffect(() => {
    const d1 = ConfigurationRegistry.onDidRegisterConfiguration(() => bump())
    const d2 = config.onDidChangeConfiguration(() => bump())
    return () => {
      d1.dispose()
      d2.dispose()
    }
  }, [config])

  function handleSwitchTarget(t: EditableTarget): void {
    if (t === ConfigurationTarget.Project && !hasWorkspace) {
      notifications.notify({
        message: localize('settings.noWorkspace', 'Open a folder to edit workspace settings.'),
        severity: Severity.Info,
      })
      return
    }
    setActiveTarget(t)
    ;(input as SettingsEditorInput).switchTarget(t)
  }

  const nodes = ConfigurationRegistry.getConfigurationNodes()
  const parsedQuery = useMemo(() => parseQuery(query), [query])
  const hasQuery = query.trim() !== ''

  // The search/flat models are rebuilt every render on purpose: a registry walk
  // over a few hundred keys is sub-millisecond, and computing fresh values on
  // every config/registry bump keeps the data flow trivially correct. The
  // render cost that matters (row DOM) is guarded by the memoized SettingsRow.
  let ranked: ReturnType<typeof filterAndRankSettings> | undefined
  if (hasQuery) {
    const entries: SettingSearchEntry[] = []
    let order = 0
    for (const node of nodes) {
      for (const [key, schema] of Object.entries(node.properties)) {
        entries.push({
          key,
          description: schema.description ?? '',
          order: order++,
          isModified: config.getValueOriginForTarget(key, activeTarget) === activeTarget,
        })
      }
    }
    ranked = filterAndRankSettings(entries, parsedQuery)
  }

  const model = buildFlatModel(nodes, ranked)
  const tocEntries = buildTocEntries(model)
  const groupTitles = useMemo(() => {
    const map = new Map<string, string>()
    for (const node of nodes) map.set(node.id, node.title ?? node.id)
    return map
  }, [nodes])
  const totalRows = model.items.reduce((acc, item) => acc + (item.kind === 'row' ? 1 : 0), 0)

  // Vim cursor over the flat model: group headers are not stops, only settings
  // rows are. `itemIndex` is the scroll model index (headers included).
  const navigable = useMemo(() => {
    const rows: Array<{ key: string; itemIndex: number }> = []
    model.items.forEach((item, itemIndex) => {
      if (item.kind === 'row') rows.push({ key: item.key, itemIndex })
    })
    return rows
  }, [model])
  const focusedRowIndex =
    focusedKey === undefined ? -1 : navigable.findIndex((row) => row.key === focusedKey)

  const focusRowControl = useCallback(
    (index: number) => {
      const target = navigable[index]
      if (target === undefined) return
      const container = listPaneRef.current
      const row = container === null ? null : findSettingsRow(container, target.key)
      if (row !== null) {
        focusFirstRowControl(row)
        return
      }
      // Outside the virtualizer's rendered window: scroll it in, then pick the
      // control up on the next commit.
      pendingControlKey.current = target.key
      listRef.current?.scrollToIndex(target.itemIndex, { align: 'center' })
    },
    [navigable],
  )

  useVimSurfaceKeymap(vimSurfaceKeyFor('list', 'settings'), SETTINGS_SURFACE_KEYMAP)
  const listNav = useFlatListNavigation({
    count: navigable.length,
    focusedIndex: focusedRowIndex,
    onFocusChange: useCallback(
      (index: number) => {
        const key = navigable[index]?.key
        if (key !== undefined) setFocusedKey(key)
      },
      [navigable],
    ),
    getItemKey: useCallback((index: number) => navigable[index]?.key ?? '', [navigable]),
    getContainer: useCallback(() => listPaneRef.current, []),
    rowDataAttr: 'data-key',
    ariaLabel: localize('settings.listAriaLabel', 'Settings'),
    getPageSize: useCallback(() => {
      const height = listRef.current?.getScrollElement()?.clientHeight ?? 0
      return Math.max(1, Math.floor((height || 600) / SETTINGS_ROW_ESTIMATE))
    }, []),
    scrollToIndex: useCallback((index: number) => listRef.current?.scrollToIndex(index), []),
    getScrollElement: useCallback(() => listRef.current?.getScrollElement() ?? null, []),
    onActivate: focusRowControl,
    vimSurfaceId: 'settings',
  })
  const { containerProps: listContainerProps } = listNav
  const listNavKeyDown = listContainerProps.onKeyDown

  useEffect(() => {
    const key = pendingControlKey.current
    if (key === null) return
    const container = listPaneRef.current
    const row = container === null ? null : findSettingsRow(container, key)
    if (row === null) return
    pendingControlKey.current = null
    focusFirstRowControl(row)
  })

  // Escape inside a row control hands focus back to the list without letting
  // the stroke reach the input's own dismissal (Esc on a search box etc.).
  const handleListKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Escape' && e.target !== e.currentTarget) {
        e.preventDefault()
        e.stopPropagation()
        e.currentTarget.focus({ preventScroll: true })
        return
      }
      listNavKeyDown(e)
    },
    [listNavKeyDown],
  )

  // Keep the TOC highlight on the group whose header scrolled past the top.
  useEffect(() => {
    const el = listRef.current?.getScrollElement()
    if (!el || model.headerIndexes.length === 0) {
      setActiveTocId(undefined)
      return
    }
    const update = () => {
      // Hit-test the viewport top against the virtualizer's measured layout.
      // A separate table of estimateSize offsets drifts from real row heights
      // under `measureDynamically`, which used to highlight an earlier group
      // after clicking a lower TOC entry.
      const index = listRef.current?.getItemIndexAtOffset(el.scrollTop + 40)
      const item = index == null ? undefined : model.items[index]
      if (!item) return
      setActiveTocId(item.kind === 'header' ? item.id : item.groupId)
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    return () => el.removeEventListener('scroll', update)
  }, [model])

  const handleTocNavigate = useCallback((entry: SettingsTocEntry) => {
    setActiveTocId(entry.id)
    listRef.current?.scrollToIndex(entry.itemIndex, { align: 'start' })
  }, [])

  // Enter/l in the TOC: jump to the group, put the row cursor on its first
  // setting and hand the keyboard to the list (so j/k continue there).
  const handleTocActivate = useCallback(
    (entry: SettingsTocEntry) => {
      handleTocNavigate(entry)
      const firstRow = navigable.find((row) => row.itemIndex >= entry.itemIndex)
      if (firstRow !== undefined) {
        // Focus first, then set the cursor: a focus event on an empty cursor
        // seeds the first row, and this write must win over that seed.
        listPaneRef.current?.focus({ preventScroll: true })
        setFocusedKey(firstRow.key)
      }
    },
    [handleTocNavigate, navigable],
  )

  const handleUpdate = useCallback(
    (key: string, value: unknown) => {
      config.update(key, value, activeTarget)
    },
    [config, activeTarget],
  )

  const handleRowMouseDown = useCallback((key: string) => {
    // The pane's focus seeds the first row when the cursor is empty; let that
    // land first, then move the cursor onto the row the pointer actually hit.
    queueMicrotask(() => setFocusedKey(key))
  }, [])

  const renderItem = useCallback(
    (item: SettingsFlatItem) => {
      if (item.kind === 'header') {
        return (
          <div
            key={flatItemKey(item)}
            className={styles['sectionHeader']}
            data-testid={`settings-group-${item.id}`}
          >
            <span className={styles['sectionTitle']}>{item.title}</span>
            <span className={styles['sectionCount']}>{item.count}</span>
          </div>
        )
      }
      const origin = config.getValueOriginForTarget(item.key, activeTarget)
      const otherTarget =
        activeTarget === ConfigurationTarget.User
          ? ConfigurationTarget.Project
          : ConfigurationTarget.User
      const rawOther = hasWorkspace
        ? config.getValueOriginForTarget(item.key, otherTarget)
        : undefined
      const otherOrigin =
        rawOther !== undefined && rawOther !== ConfigurationTarget.Default ? rawOther : undefined
      const value = config.getValueForTarget(item.key, activeTarget)
      const defaultValue = config.getValueForTarget(item.key, ConfigurationTarget.Default)
      // Layers are ordered by ConfigurationTarget value; the layer below the
      // viewed target is what a reset would fall through to.
      const inheritedValue = config.getValueForTarget(
        item.key,
        (activeTarget - 1) as ConfigurationTarget,
      )
      const canResetToDefault = Object.is(inheritedValue, defaultValue)
      return (
        <SettingsRow
          key={flatItemKey(item)}
          configKey={item.key}
          schema={item.schema}
          groupTitle={groupTitles.get(item.groupId) ?? item.groupId}
          value={value}
          defaultValue={defaultValue}
          origin={origin}
          canResetToDefault={canResetToDefault}
          activeTarget={activeTarget}
          otherOrigin={otherOrigin}
          onUpdate={handleUpdate}
          vimFocused={item.key === focusedKey}
          onFocusRow={handleRowMouseDown}
        />
      )
    },
    [config, activeTarget, hasWorkspace, groupTitles, handleUpdate, focusedKey, handleRowMouseDown],
  )

  return (
    <div className={styles['root']}>
      <div className={styles['header']}>
        <div className={styles['tabs']}>
          <button
            className={`${styles['tab']} ${activeTarget === ConfigurationTarget.User ? styles['tabActive'] : ''}`}
            aria-selected={activeTarget === ConfigurationTarget.User}
            data-testid="settings-scope-tab-user"
            onClick={() => handleSwitchTarget(ConfigurationTarget.User)}
          >
            {localize('settings.tab.user', 'User')}
          </button>
          <button
            className={`${styles['tab']} ${!hasWorkspace ? styles['tabDisabled'] : ''} ${activeTarget === ConfigurationTarget.Project ? styles['tabActive'] : ''}`}
            aria-selected={activeTarget === ConfigurationTarget.Project}
            data-testid="settings-scope-tab-workspace"
            onClick={() => handleSwitchTarget(ConfigurationTarget.Project)}
          >
            {localize('settings.tab.workspace', 'Workspace')}
          </button>
        </div>
        <div className={styles['searchRow']}>
          <input
            ref={searchInputRef}
            className={styles['search']}
            type="search"
            placeholder={localize('settings.search.placeholder', 'Search settings ({count})', {
              count: totalRows,
            })}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {hasQuery ? (
            <span className={styles['countBadge']} data-testid="settings-count">
              {localize('settings.count', '{count} Settings Found', { count: totalRows })}
            </span>
          ) : null}
        </div>
      </div>
      <div className={styles['body']}>
        {model.items.length === 0 ? (
          <div className={styles['empty']}>
            <div>{localize('settings.empty', 'No matching settings.')}</div>
            {hasQuery ? (
              <button className={styles['clearSearch']} onClick={() => setQuery('')}>
                {localize('settings.clearSearch', 'Clear Search')}
              </button>
            ) : null}
          </div>
        ) : (
          <>
            <SettingsToc
              entries={tocEntries}
              activeId={activeTocId}
              onNavigate={handleTocNavigate}
              onActivate={handleTocActivate}
            />
            <div
              ref={setListPaneElement}
              className={styles['listPane']}
              data-testid="settings-list"
              {...listContainerProps}
              onKeyDown={handleListKeyDown}
            >
              <VirtualList
                ref={listRef}
                className={styles['list']}
                items={model.items}
                estimateSize={(index) => estimateFlatItemSize(model.items[index]!)}
                getItemKey={(index) => flatItemKey(model.items[index]!)}
                measureDynamically
                overscan={8}
                renderItem={renderItem}
              />
            </div>
          </>
        )}
      </div>
    </div>
  )
}
