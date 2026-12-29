/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  EditorGroupView — the React component for a single editor group.
 *
 *  Renders a tab bar (one tab per editor) and the active editor's content. The
 *  whole group is click-focusable so the user can switch the active group by
 *  clicking on any of its tabs / content area.
 *--------------------------------------------------------------------------------------------*/

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  useState,
  type ComponentType,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  combinedDisposable,
  EditorInput,
  EditorRegistry,
  GroupDirection,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IDialogService,
  IEditorResolverService,
  IFileService,
  IHostService,
  IInstantiationService,
  ILoggerService,
  INotificationService,
  IWindowsService,
  localize,
  markAsSingleton,
  observableValue,
  REMOTE_SCHEME,
  Severity,
  toDisplayPath,
  type IEditorGroup,
  type IEditorGroupsService,
  type IEditorInput,
  type IObservable,
} from '@universe-editor/platform'
import {
  DragSessionContext,
  cancelOwnerFrame,
  dispatchKeyboardContextMenu,
  dragContainsResources,
  getOwnerResizeObserver,
  isContextMenuKey,
  isKeyboardContextMenu,
  isKeyupContextMenuSupplement,
  isHTMLElementLike,
  requestOwnerFrame,
  Spinner,
  useHover,
  useDragHandle,
  useDropTarget,
  type DragEndSnapshot,
  type OwnerFrame,
} from '@universe-editor/workbench-ui'
import { useService, useObservable, useOptionalService } from '../useService.js'
import { pendingTabSurface } from '../../services/pending/pendingActivityService.js'
import { usePendingActivity } from '../pending/usePendingActivity.js'
import { closeEditorWithConfirm } from '../../services/editor/closeEditorWithConfirm.js'
import { cloneEditorInputForSplit } from '../../services/editor/cloneEditorInput.js'
import { focusEditorInput, syncEditorFocusContext } from '../../services/editor/editorFocus.js'
import { decideTabDragOut, isCopyDragOperation } from '../../services/editor/tabDragOut.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { IWorkbenchWindowService } from '../../services/windows/workbenchWindowService.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { readDroppedResources } from '../../services/dnd/resourceDropTransfer.js'
import { openDroppedResource } from '../../services/dnd/openDroppedResource.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { PerforceGraphEditorInput } from '../../services/editor/PerforceGraphEditorInput.js'
import { ImageEditorInput } from '../../services/editor/ImageEditorInput.js'
import { isFileSystemUri } from '../../services/files/fileSystemScheme.js'
import {
  IScmDecorationsService,
  type IScmDecorationsSnapshot,
} from '../../services/scm/ScmDecorationsService.js'
import {
  IGNORED_RESOURCE_FOREGROUND,
  IScmIgnoredResourcesService,
} from '../../services/scm/ScmIgnoredResourcesService.js'
import {
  EditorGroupContext,
  EditorPresentationIdContext,
  EditorSlotVisibleContext,
} from './EditorGroupContext.js'
import { IMemoryPressureService } from '../../services/memory/memoryPressureService.js'
import { MemoryPressureLevel } from '../../services/memory/memoryPressureLevels.js'
import { EditorTitleActions } from './EditorTitleActions.js'
import { EditorTabContextMenu } from './EditorTabContextMenu.js'
import { EditorGroupContextMenu } from './EditorGroupContextMenu.js'
import { ToggleEditorGroupLockAction } from '../../actions/editorActions.js'
import { FileIcon } from '../files/fileIconTheme.js'
import { resolveAgentIcon } from '../agents/agentIcon.js'
import { SideTaskCountBadge } from '../agents/SideTaskCountBadge.js'
import { AcpSessionEditorInput } from '../../services/acp/session/acpSessionEditorInput.js'
import { ChevronLeft, ChevronRight, Folder, GitBranch, Lock, Pin } from 'lucide-react'
import { useEditorTabsVim } from './useEditorTabsVim.js'
import { useEditorAreaVim } from './useEditorAreaVim.js'
import { FocusPulseOverlay } from '../focus/FocusPulseOverlay.js'
import styles from './EditorArea.module.css'

const EMPTY_DECORATIONS: IObservable<IScmDecorationsSnapshot> = observableValue(
  'emptyScmDecorations',
  { files: new Map(), folders: new Map(), supplementary: new Map() },
)

const EMPTY_IGNORED_VERSION: IObservable<number> = observableValue('emptyScmIgnoredVersion', 0)

const EMPTY_SUBDIR_CWD: IObservable<boolean> = observableValue('emptySubdirCwd', false)

const EMPTY_SIDE_TASK_COUNT: IObservable<number> = observableValue('emptySideTaskCount', 0)

const NORMAL_MEMORY_PRESSURE: IObservable<MemoryPressureLevel> = observableValue(
  'editorGroupNormalMemoryPressure',
  MemoryPressureLevel.Normal,
)

const PATH_LIKE_TOOLTIP_SCHEMES = new Set(['file', 'diff', 'merge', 'markdown-preview'])

interface TabMenuState {
  readonly x: number
  readonly y: number
  readonly group: IEditorGroup
  readonly editor: EditorInput
  /** Raised with the ContextMenu key — the menu opens on its first entry. */
  readonly keyboard: boolean
  /** Document the tab lives in (auxiliary windows portal their menus there). */
  readonly document: Document
}

interface GroupMenuState {
  readonly x: number
  readonly y: number
  readonly group: IEditorGroup
  readonly document: Document
}

export interface EditorGroupViewProps {
  group: IEditorGroup
  groupsService: IEditorGroupsService
  /** Resolves a component by IEditorProvider.componentKey (renderer registry). */
  resolveComponent: (componentKey: string) => ComponentType<{ input: IEditorInput }> | undefined
  /** Fallback shown when the group has no editors. */
  fallback?: React.ReactNode
}

/** Drop zones available when dragging a tab into a group's body (not the tab bar). */
export type BodyDropZone = 'center' | 'top' | 'right' | 'bottom' | 'left'

/** Width of each edge band as a fraction of the group's body dimensions. */
const EDGE_RATIO = 0.2

/**
 * Pick the body drop zone for a pointer position relative to `rect`. Returns the
 * edge whose perpendicular distance from the pointer is smallest, or `'center'`
 * if the pointer is inside the central 60% × 60% region.
 */
export function detectBodyDropZone(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): BodyDropZone {
  // A zero-area body (layout not settled yet — observed transiently on headless
  // CI right after a split) can't be subdivided into edge bands; treat any drop
  // on it as a plain center drop rather than producing NaN distances that would
  // misfire as a 'bottom' edge split.
  if (!(rect.width > 0) || !(rect.height > 0)) return 'center'
  const dx = (clientX - rect.left) / rect.width
  const dy = (clientY - rect.top) / rect.height
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 'center'
  const distLeft = dx
  const distRight = 1 - dx
  const distTop = dy
  const distBottom = 1 - dy
  const min = Math.min(distLeft, distRight, distTop, distBottom)
  if (min >= EDGE_RATIO) return 'center'
  if (min === distLeft) return 'left'
  if (min === distRight) return 'right'
  if (min === distTop) return 'top'
  return 'bottom'
}

function formatEditorResourceForHover(input: EditorInput): string | undefined {
  const resource = input.resource
  if (!resource) return undefined
  if (resource.scheme === 'untitled') {
    return localize('editorTab.tooltip.untitled', 'Unsaved file')
  }
  if (resource.scheme === REMOTE_SCHEME) {
    const path = toDisplayPath(resource.path)
    return path && path !== input.label ? path : undefined
  }
  if (PATH_LIKE_TOOLTIP_SCHEMES.has(resource.scheme)) {
    const path = resource.fsPath
    return path && path !== input.label ? path : undefined
  }
  if (
    resource.scheme === 'universe' ||
    resource.scheme === 'release-notes' ||
    resource.scheme === 'startup-performance' ||
    resource.scheme === 'text-snapshot'
  ) {
    return undefined
  }
  const uri = resource.toString()
  return uri && uri !== input.label ? uri : undefined
}

function isReadonlyEditor(input: EditorInput): boolean {
  return 'isReadonly' in input && (input as { readonly isReadonly?: unknown }).isReadonly === true
}

function getEditorTabStatusLabels(
  input: EditorInput,
  isPreview: boolean,
  isSticky: boolean,
  scmTooltip: string | undefined,
): string[] {
  const statuses: string[] = []
  if (input.isDirty) {
    statuses.push(localize('editorTab.tooltip.unsavedChanges', 'Unsaved changes'))
  }
  if (isSticky) {
    statuses.push(localize('editorTab.tooltip.pinned', 'Pinned'))
  }
  if (isPreview) {
    statuses.push(localize('editorTab.tooltip.preview', 'Preview'))
  }
  if (isReadonlyEditor(input)) {
    statuses.push(localize('editorTab.tooltip.readonly', 'Read-only'))
  }
  if (input instanceof AcpSessionEditorInput && input.isSideTask) {
    statuses.push(localize('acp.sideTask.badge', 'Side Task'))
  }
  if (scmTooltip) statuses.push(scmTooltip)
  return statuses
}

function zoneToDirection(zone: Exclude<BodyDropZone, 'center'>): GroupDirection {
  switch (zone) {
    case 'top':
      return GroupDirection.Up
    case 'bottom':
      return GroupDirection.Down
    case 'left':
      return GroupDirection.Left
    case 'right':
      return GroupDirection.Right
  }
}

/**
 * Whether an external-resource drop should be left to Monaco's markdown
 * drop-to-link provider instead of being opened as an editor by the body. True
 * only when the user holds Shift AND the active editor is a markdown file AND the
 * drop landed inside its Monaco text area (`.monaco-editor`).
 *
 * Shift gates insert-as-link (matching VSCode); a plain drag keeps the original
 * behaviour of opening the dropped file. FileEditor mirrors the same Shift check
 * to arm Monaco's own `dropIntoEditor`, so the two stay in lockstep. Monaco's
 * drop listener does not stop propagation, so without deferring here a Shift-drop
 * would both insert a link (Monaco) and open the file (body) — a double action.
 */
export function shouldDeferDropToMarkdownEditor(
  target: EventTarget | null,
  activeEditor: EditorInput | undefined,
  shiftKey: boolean,
): boolean {
  if (!shiftKey) return false
  if (!(activeEditor instanceof FileEditorInput) || activeEditor.language !== 'markdown') {
    return false
  }
  return isHTMLElementLike(target) && target.closest('.monaco-editor') !== null
}

/**
 * Whether a drag event's target sits inside the agent prompt input's own drop
 * host (a full-screen session embeds the prompt input in the editor body). That
 * host owns resource drops itself, so the surrounding editor group must not also
 * paint its body overlay while the pointer is over it.
 */
export function isWithinPromptDropHost(target: EventTarget | null): boolean {
  return (
    isHTMLElementLike(target) && target.closest('[data-testid="acp-prompt-drop-host"]') !== null
  )
}

/** Subscribes to a group's model + active changes and returns a snapshot string. */
function useGroupVersion(group: IEditorGroup): string {
  return useSyncExternalStore(
    (onChange) => {
      const a = group.onDidChangeModel(() => onChange())
      const b = group.onDidActiveEditorChange(() => onChange())
      const dirtyUnsubs = group.editors.map((e) => e.onDidChangeDirty(() => onChange()))
      // Rename (e.g. an ACP session retitle) fires onDidChangeLabel without any
      // model/active/dirty change; subscribe so the tab label re-renders.
      const labelUnsubs = group.editors.map((e) => e.onDidChangeLabel(() => onChange()))
      // React owns lifecycle via useSyncExternalStore; mark singleton so
      // beforeunload (fires before React teardown on reload) doesn't report leaks.
      const combined = markAsSingleton(combinedDisposable(a, b, ...dirtyUnsubs, ...labelUnsubs))
      return () => combined.dispose()
    },
    () =>
      `${group.editors.map((e) => e.id).join(',')}:${group.activeEditor?.id ?? ''}:${group.previewEditor?.id ?? ''}:${group.editors.map((e) => (e.isDirty ? '1' : '0')).join('')}:${group.editors.map((e) => e.label).join('|')}:${group.isLocked ? 'L' : ''}:${group.activationId}:${group.stickyCount}`,
  )
}

/** Subscribes to the groups service's active group change. */
function useActiveGroup(groupsService: IEditorGroupsService): IEditorGroup {
  return useSyncExternalStore(
    (onChange) => {
      const d = markAsSingleton(groupsService.onDidActiveGroupChange(() => onChange()))
      return () => d.dispose()
    },
    () => groupsService.activeGroup,
  )
}

/**
 * Whether this group is the last-used editor surface (where opens land). The
 * open-target activation effect uses it to bring a background window forward
 * on a non-preview open; the active-window highlight stays on `activeGroup`.
 */
function useIsOpenTargetGroup(groupsService: IEditorGroupsService, group: IEditorGroup): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const d = markAsSingleton(groupsService.onDidActivateOpenTargetGroup(() => onChange()))
      return () => d.dispose()
    },
    () => groupsService.openTargetGroup === group,
  )
}

const EditorTab = memo(function EditorTab({
  input,
  isActive,
  isGroupActive,
  hasInputFocus,
  isPreview,
  isSticky,
  onActivate,
  onPin,
  onUnpin,
  onClose,
  onContextMenu,
  onMenuKeyDown,
  onDragEnd,
  groupId,
  showDropIndicator,
}: {
  input: EditorInput
  isActive: boolean
  isGroupActive: boolean
  hasInputFocus: boolean
  isPreview: boolean
  isSticky: boolean
  onActivate: () => void
  onPin: () => void
  onUnpin: () => void
  onClose: () => void
  onContextMenu: (e: ReactMouseEvent) => void
  onMenuKeyDown: (e: ReactKeyboardEvent) => void
  onDragEnd: (e: ReactDragEvent, snapshot: DragEndSnapshot) => void
  groupId: number
  showDropIndicator: boolean
}) {
  const host = useOptionalService(IHostService)
  const isLinux = host?.platform === 'linux'
  const tabPending = usePendingActivity(pendingTabSurface(input.id))

  const resource = input.resource
  const iconId = input.getIconId?.()
  const iconResource = input.getFileIconResource?.() ?? resource
  const showsFileIcon =
    !iconId && iconResource && (isFileSystemUri(iconResource) || iconResource.scheme === 'untitled')
  const languageId =
    'language' in input && typeof input.language === 'string' ? input.language : undefined

  const scmDecorations = useOptionalService(IScmDecorationsService)
  // Re-render the tab when the SCM model changes; the lookup goes through getFile.
  useObservable(scmDecorations?.decorations ?? EMPTY_DECORATIONS)
  const scmIgnoredResources = useOptionalService(IScmIgnoredResourcesService)
  // Re-render the tab once a check-ignore batch resolves so the cached answer
  // re-applies — and, through the declaration effect below, re-declares it.
  const ignoredVersion = useObservable(scmIgnoredResources?.version ?? EMPTY_IGNORED_VERSION)
  // Folder badge next to the agent icon: re-renders when the session cwd /
  // workspace (and therefore the strict-subdirectory judgement) changes.
  const hasSubdirCwd = useObservable(
    input instanceof AcpSessionEditorInput ? input.hasSubdirCwd : EMPTY_SUBDIR_CWD,
  )
  const sideTaskCount = useObservable(
    input instanceof AcpSessionEditorInput ? input.sideTaskCount : EMPTY_SIDE_TASK_COUNT,
  )
  const deco = resource ? scmDecorations?.getFile(resource) : undefined
  // 无 SCM 状态装饰时，被 ignore 规则忽略的文件标签变暗（VSCode 对标，git / p4 通用）。
  // A tab is on screen by definition, so it declares itself and then reads the
  // cache (`isIgnored` never enqueues). Declaration — not rendering — drives the
  // query, same rule as the Explorer's visible window, and it re-runs on every
  // version bump so an answer dropped while the tab stays open is re-asked.
  useEffect(() => {
    if (resource === undefined || deco !== undefined) return
    scmIgnoredResources?.markVisible([resource])
  }, [scmIgnoredResources, ignoredVersion, resource, deco])
  const ignored =
    deco === undefined &&
    resource !== undefined &&
    scmIgnoredResources?.isIgnored(resource) === true
  const decoColor = deco?.color ?? (ignored ? IGNORED_RESOURCE_FOREGROUND : undefined)
  const labelStyle =
    decoColor !== undefined || deco?.strikeThrough
      ? {
          ...(decoColor !== undefined ? { color: decoColor } : {}),
          ...(deco?.strikeThrough ? { textDecoration: 'line-through' } : {}),
        }
      : undefined

  const { dragHandleProps } = useDragHandle<{ editor: EditorInput; sourceGroupId: number }>(
    {
      editor: input,
      sourceGroupId: groupId,
    },
    {
      uriList: () => (resource && isFileSystemUri(resource) ? [resource.toString()] : []),
      onDragEnd,
    },
  )
  const { hoverProps, HoverPopup } = useHover()
  const resourceTooltip = formatEditorResourceForHover(input)
  const statusLabels = getEditorTabStatusLabels(input, isPreview, isSticky, deco?.tooltip)

  const fullyActive = isActive && isGroupActive && hasInputFocus
  const tabClass = [
    styles['tab'],
    fullyActive ? styles['active'] : '',
    isActive && !fullyActive ? styles['activeUnfocused'] : '',
    isPreview ? (styles['preview'] ?? '') : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      className={tabClass}
      onClick={onActivate}
      onDoubleClick={onPin}
      onContextMenu={onContextMenu}
      onMouseDown={(e) => {
        // 中键按下时阻止默认的自动滚动光标（Windows/Linux 三键鼠标常见行为）。
        if (e.button === 1) e.preventDefault()
      }}
      onMouseUp={(e) => {
        // X11 下中键释放会把选区文本粘贴到焦点元素，需要单独拦截（对齐 VSCode）。
        if (isLinux && e.button === 1) e.preventDefault()
      }}
      onAuxClick={(e) => {
        // "click" 事件只在主键触发，中键触发的是 auxclick，故此处无需与 onActivate 互斥。
        if (e.button !== 1) return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }}
      role="tab"
      aria-selected={isActive}
      aria-busy={tabPending ? true : undefined}
      data-editor-id={input.id}
      // Roving tabindex: only the active tab is a Tab stop (a stop per tab
      // would bury the editor behind the whole strip); the ContextMenu key
      // wiring below therefore only ever fires from the focused active tab.
      tabIndex={isActive ? 0 : -1}
      onKeyDown={onMenuKeyDown}
      data-drop-before={showDropIndicator ? 'true' : undefined}
      {...hoverProps}
      {...dragHandleProps}
    >
      {input.isDirty && <span className={styles['dirtyDot']} />}
      {tabPending ? <Spinner size={14} className={styles['tabIcon'] ?? ''} /> : null}
      {!tabPending && iconId
        ? (() => {
            const Icon = resolveAgentIcon(iconId)
            // Side-task tabs read [agent icon][branch icon][title]: the branch
            // glyph sits inline after the vendor icon instead of overlapping it
            // as a corner badge.
            return (
              <>
                <Icon size={14} className={styles['tabIcon']} />
                {input instanceof AcpSessionEditorInput && input.isSideTask && (
                  <GitBranch
                    size={11}
                    strokeWidth={2}
                    className={styles['tabSideTaskIcon']}
                    data-testid="editor-tab-side-task-badge"
                    aria-hidden="true"
                  />
                )}
                {input instanceof AcpSessionEditorInput && hasSubdirCwd && (
                  <Folder
                    size={11}
                    strokeWidth={2}
                    className={styles['tabSideTaskIcon']}
                    data-testid="editor-tab-cwd-badge"
                    aria-hidden="true"
                  />
                )}
              </>
            )
          })()
        : !tabPending &&
          showsFileIcon &&
          iconResource && (
            <FileIcon
              resource={iconResource}
              isDirectory={false}
              languageId={languageId}
              className={styles['tabIcon']}
              size={14}
            />
          )}
      <span className={styles['tabLabel']} style={labelStyle}>
        {input.label}
      </span>
      {input instanceof AcpSessionEditorInput ? (
        <SideTaskCountBadge count={sideTaskCount} testId="editor-tab-side-task-count" />
      ) : null}
      {isSticky ? (
        // A sticky tab has no close affordance; its close slot carries the
        // unpin button instead (VSCode parity).
        <button
          className={styles['pinBtn']}
          data-testid="editor-tab-unpin"
          onClick={(e) => {
            e.stopPropagation()
            onUnpin()
          }}
          aria-label={localize('editorTab.unpin', 'Unpin {name}', { name: input.label })}
        >
          <Pin size={12} aria-hidden="true" />
        </button>
      ) : (
        <button
          className={styles['closeBtn']}
          onClick={(e) => {
            e.stopPropagation()
            onClose()
          }}
          aria-label={localize('editorTab.close', 'Close {name}', { name: input.label })}
        >
          ×
        </button>
      )}
      <HoverPopup>
        <div className={styles['tabTooltip']} data-testid="editor-tab-hover">
          <div className={styles['tabTooltipTitle']}>{input.label}</div>
          {resourceTooltip && (
            <div className={styles['tabTooltipDescription']}>{resourceTooltip}</div>
          )}
          {statusLabels.length > 0 && (
            <div className={styles['tabTooltipStatuses']}>
              {statusLabels.map((status, index) => (
                <span key={`${status}-${index}`} className={styles['tabTooltipStatus']}>
                  {status}
                </span>
              ))}
            </div>
          )}
        </div>
      </HoverPopup>
    </div>
  )
})

export const EditorGroupView = memo(function EditorGroupView({
  group,
  groupsService,
  resolveComponent,
  fallback,
}: EditorGroupViewProps) {
  const groupVersion = useGroupVersion(group)
  const activeGroup = useActiveGroup(groupsService)
  const isActiveGroup = activeGroup === group
  const isOpenTargetGroup = useIsOpenTargetGroup(groupsService, group)
  const isTargetGroup = isActiveGroup || isOpenTargetGroup
  const dialogService = useService(IDialogService)
  const commandService = useService(ICommandService)
  const contextKeyService = useService(IContextKeyService)
  const editorResolverService = useService(IEditorResolverService)
  const fileService = useService(IFileService)
  const windowsService = useService(IWindowsService)
  const instantiationService = useService(IInstantiationService)
  const notificationService = useOptionalService(INotificationService)
  const loggerService = useOptionalService(ILoggerService)
  const configurationService = useOptionalService(IConfigurationService)
  const workbenchWindows = useOptionalService(IWorkbenchWindowService)
  const auxiliaryWindows = useOptionalService(IAuxiliaryEditorWindowService)
  const windowFocus = useOptionalService(IWindowFocusService)
  const memoryPressure = useOptionalService(IMemoryPressureService)
  const pressureLevel = useObservable(memoryPressure?.level ?? NORMAL_MEMORY_PRESSURE)
  const pressureConstrained = pressureLevel !== MemoryPressureLevel.Normal
  const host = useOptionalService(IHostService)
  const dndLogger = useMemo(
    () => loggerService?.createLogger({ id: 'editorDnd', name: 'Editor DnD' }),
    [loggerService],
  )
  const dragSession = useContext(DragSessionContext)
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null)
  const [groupMenu, setGroupMenu] = useState<GroupMenuState | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const [bodyZone, setBodyZone] = useState<BodyDropZone | null>(null)
  const tabBarRef = useRef<HTMLDivElement>(null)
  // The tab bar element only exists while the group has editors, so it mounts
  // *after* this component's first render. Effects that attach listeners to it
  // must re-run when it appears/disappears — a plain ref won't trigger that, so
  // we mirror the element into state via a callback ref.
  const [tabBarEl, setTabBarEl] = useState<HTMLDivElement | null>(null)
  const setTabBar = useCallback((el: HTMLDivElement | null) => {
    tabBarRef.current = el
    setTabBarEl(el)
  }, [])
  const bodyRef = useRef<HTMLDivElement>(null)
  const [activatedKeepAliveIds, setActivatedKeepAliveIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  /** Last pointer position relative to the body — read on drop to recompute zone. */
  const bodyDropPosRef = useRef<{ x: number; y: number } | null>(null)
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)
  /** Whether DOM focus is currently inside the editor body (Monaco). Drives tab highlight. */
  const [hasInputFocus, setHasInputFocus] = useState(false)

  // Vim `tabs` surface: h/l move between tabs (activating them) while focus
  // stays on the strip, Enter hands focus to the editor, x closes, p pins.
  useEditorTabsVim({
    group,
    groupsService,
    getTabBar: () => tabBarRef.current,
  })

  // Empty-group Vim surface: keeps leader / Ctrl+O/I alive on the Welcome page.
  useEditorAreaVim({ group, getBody: () => bodyRef.current })

  const isCopyDrop = (e: ReactDragEvent | DragEvent): boolean =>
    isCopyDragOperation({ ctrlKey: e.ctrlKey, altKey: e.altKey }, host?.platform === 'darwin')

  const cloneForCopy = (editor: EditorInput): EditorInput | undefined =>
    instantiationService?.invokeFunction((accessor) => cloneEditorInputForSplit(editor, accessor))

  const { dropTargetProps } = useDropTarget<{ editor: EditorInput; sourceGroupId: number }>(
    (payload, e) => {
      if (!payload) {
        openDroppedResources(e)
        return
      }
      const { editor, sourceGroupId } = payload
      const tabBar = tabBarRef.current
      if (!tabBar) return
      const newIndex = calcInsertIndex(
        tabBar.dataset['lastDropX'] ? Number(tabBar.dataset['lastDropX']) : 0,
      )
      if (sourceGroupId === group.id) {
        // Within same group: insertion index from the drop event's last known x.
        group.moveEditor(editor, newIndex)
        // Same guard as the keyboard move command: a preview tab must never
        // land inside the sticky region still holding the preview slot.
        group.pinEditor(editor)
        return
      }
      const sourceGroup = groupsService.getGroup(sourceGroupId)
      if (!sourceGroup) return
      if (isCopyDrop(e)) {
        const clone = cloneForCopy(editor)
        if (!clone) return
        groupsService.copyEditor(clone, group, { sticky: sourceGroup.isSticky(editor) })
        group.moveEditor(clone, newIndex)
        return
      }
      groupsService.moveEditor(editor, group, sourceGroup)
      // Re-home the moved editor at the pointer's index (cross-group drops
      // otherwise always append to the end of the target tab strip).
      group.moveEditor(editor, newIndex)
    },
  )

  const { dropTargetProps: bodyDropProps } = useDropTarget<{
    editor: EditorInput
    sourceGroupId: number
  }>((payload, e) => {
    const rect = bodyRef.current?.getBoundingClientRect()
    const pos = bodyDropPosRef.current
    setBodyZone(null)
    bodyDropPosRef.current = null
    if (!payload) {
      openDroppedResources(e)
      return
    }
    const { editor, sourceGroupId } = payload
    if (!rect || !pos) return
    const sourceGroup = groupsService.getGroup(sourceGroupId)
    if (!sourceGroup) return
    const zone = detectBodyDropZone(rect, pos.x, pos.y)
    const copy = isCopyDrop(e)
    if (zone === 'center') {
      // Same group + center = no-op (cross-group drops here behave like a tab-bar drop).
      if (sourceGroupId === group.id) return
      if (copy) {
        const clone = cloneForCopy(editor)
        if (clone) {
          groupsService.copyEditor(clone, group, { sticky: sourceGroup.isSticky(editor) })
        }
        return
      }
      groupsService.moveEditor(editor, group, sourceGroup)
      return
    }
    // Splitting a group's only editor onto an edge of itself: a plain move would
    // empty (and auto-remove) the source. Clone into the new group instead — same
    // semantics as the Split Editor command — so both groups stay populated.
    // Clone first: an uncopyable input must not leave a freshly-created empty
    // group behind.
    if (sourceGroupId === group.id && sourceGroup.editors.length === 1) {
      instantiationService.invokeFunction((accessor) => {
        const clone = cloneEditorInputForSplit(editor, accessor)
        if (!clone) return
        const newGroup = groupsService.addGroup(group, zoneToDirection(zone))
        groupsService.copyEditor(clone, newGroup, {
          sticky: sourceGroup.isSticky(editor),
        })
      })
      return
    }
    if (copy) {
      const clone = cloneForCopy(editor)
      if (!clone) return
      const newGroup = groupsService.addGroup(group, zoneToDirection(zone))
      groupsService.copyEditor(clone, newGroup, { sticky: sourceGroup.isSticky(editor) })
      return
    }
    const newGroup = groupsService.addGroup(group, zoneToDirection(zone))
    groupsService.moveEditor(editor, newGroup, sourceGroup)
  })

  const openDroppedResources = (e: ReactDragEvent): void => {
    const resources = readDroppedResources(e)
    if (resources.length === 0) {
      // A drop reached the editor but carried nothing we can open (no file
      // handle and no `text/uri-list`) — e.g. selected text, an image blob, or a
      // browser link. Tell the user rather than swallowing the gesture silently.
      dndLogger?.info('drop carried no openable resource (no files / uri-list)')
      notificationService?.notify({
        severity: Severity.Info,
        message: localize(
          'dnd.open.noResource',
          'The dropped item is not a file or folder that can be opened here.',
        ),
      })
      return
    }
    for (const resource of resources) {
      void openDroppedResource(resource, {
        fileService,
        windowsService,
        editorResolverService,
        groupsService,
        targetGroup: group,
        ...(notificationService ? { notificationService } : {}),
        ...(dndLogger ? { logger: dndLogger } : {}),
      })
    }
  }

  const handleTabDragEnd = (
    e: ReactDragEvent,
    snapshot: DragEndSnapshot,
    editor: EditorInput,
  ): void => {
    // No payload means either the gesture never started on a tab or a drop
    // target already cleared it (the `consumed` flag covers the latter).
    if (snapshot.payload === undefined || !auxiliaryWindows) return
    const windows = (workbenchWindows?.windows ?? []).map((entry) => ({
      x: entry.window.screenX,
      y: entry.window.screenY,
      width: entry.window.outerWidth,
      height: entry.window.outerHeight,
    }))
    const decision = decideTabDragOut({
      enabled:
        configurationService?.get<boolean>('workbench.editor.dragToOpenWindow', true) !== false,
      consumed: snapshot.consumed,
      cancelled: snapshot.cancelled,
      screenX: e.screenX,
      screenY: e.screenY,
      windows,
    })
    if (!decision.create) {
      dndLogger?.debug(`tab drag-out skipped: ${decision.reason}`)
      return
    }
    const bounds = { x: decision.geometry.x, y: decision.geometry.y }
    const copy = isCopyDragOperation(
      { ctrlKey: e.ctrlKey, altKey: e.altKey },
      host?.platform === 'darwin',
    )
    dndLogger?.info(
      `tab drag-out ${copy ? 'copy' : 'move'} at ${bounds.x},${bounds.y} from group=${group.id}`,
    )
    void (copy
      ? auxiliaryWindows.copyEditorToNewWindow(editor, group, bounds)
      : auxiliaryWindows.moveEditorToNewWindow(editor, group, bounds))
  }

  const openGroupMenu = (ev: ReactMouseEvent<HTMLDivElement>): void => {
    ev.preventDefault()
    setTabMenu(null)
    setGroupMenu({
      x: ev.clientX,
      y: ev.clientY,
      group,
      document: ev.currentTarget.ownerDocument,
    })
  }

  const handleBodyDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    bodyDropProps.onDragOver(e)
    if (dragSession?.payload !== undefined && isCopyDrop(e) && e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy'
    }
    const rect = bodyRef.current?.getBoundingClientRect()
    if (!rect) return
    bodyDropPosRef.current = { x: e.clientX, y: e.clientY }
    // A full-screen session hosts its own drop target (the prompt input) inside
    // the body. When the pointer is over that host, the input owns the drop —
    // the body must not also paint its "open here" overlay (they'd both glow).
    // The input's onDragOver deliberately does NOT stopPropagation, so this
    // handler still runs for dragovers over the input and can clear the zone here.
    if (isWithinPromptDropHost(e.target)) {
      if (bodyZone !== null) setBodyZone(null)
      return
    }
    // Suppress overlay when the source is *this* group and it owns only the
    // dragged editor — dropping would be a no-op anywhere on the body.
    const payload = dragSession?.payload as
      | { editor: EditorInput; sourceGroupId: number }
      | undefined
    if (!payload) {
      // Over the markdown text area Monaco owns the drop (insert link) and shows
      // its own drop cursor — suppress our "open file" highlight so the two
      // affordances don't compete.
      if (shouldDeferDropToMarkdownEditor(e.target, group.activeEditor, e.shiftKey)) {
        if (bodyZone !== null) setBodyZone(null)
        return
      }
      // OS-external / cross-region resource: a single "open" highlight, no split.
      if (dragContainsResources(e.dataTransfer)) {
        if (bodyZone !== 'center') setBodyZone('center')
      }
      return
    }
    const zone = detectBodyDropZone(rect, e.clientX, e.clientY)
    // A group's only editor can still be split onto an edge of itself, but a
    // center drop there is a no-op — show edge previews, suppress center.
    const onlyEditorSelfDrop = payload.sourceGroupId === group.id && group.editors.length === 1
    if (onlyEditorSelfDrop && zone === 'center') {
      if (bodyZone !== null) setBodyZone(null)
      return
    }
    if (zone !== bodyZone) setBodyZone(zone)
  }

  const handleBodyDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (bodyRef.current && !bodyRef.current.contains(e.relatedTarget as Node | null)) {
      setBodyZone(null)
      bodyDropPosRef.current = null
    }
  }

  const handleBodyDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    // A file/image dropped onto the markdown text area is turned into a link by
    // Monaco's drop-to-link provider (its native listener already fired earlier
    // in the bubble phase). Don't also open the file. Non-markdown editors, or
    // drops outside the text area (breadcrumbs / empty space), fall through.
    if (shouldDeferDropToMarkdownEditor(e.target, group.activeEditor, e.shiftKey)) {
      setBodyZone(null)
      bodyDropPosRef.current = null
      return
    }
    bodyDropPosRef.current = { x: e.clientX, y: e.clientY }
    bodyDropProps.onDrop(e)
  }

  // Safety net for the body/tab drop affordances (overlay + tab insertion bar):
  // the gesture can end without the body ever receiving a `drop`/`dragleave`.
  // A full-screen session hosts the prompt input inside the body, and its
  // onDrop/onDragOver call stopPropagation() so a drop on the input never
  // bubbles here; likewise an Esc-cancel or a drop released elsewhere fires only
  // a window-level `dragend`. Either way `bodyZone`/`dropIndex` would stay set
  // and the blue overlay/insertion bar would linger until the next drag. Clear
  // them on the window-level terminal events so the affordance can never stick.
  useEffect(() => {
    if (bodyZone === null && dropIndex === null) return
    const clear = (): void => {
      setBodyZone(null)
      setDropIndex(null)
      bodyDropPosRef.current = null
    }
    const view = (bodyRef.current?.ownerDocument ?? document).defaultView ?? window
    view.addEventListener('dragend', clear)
    view.addEventListener('drop', clear)
    return () => {
      view.removeEventListener('dragend', clear)
      view.removeEventListener('drop', clear)
    }
  }, [bodyZone, dropIndex])

  function calcInsertIndex(clientX: number): number {
    const tabBar = tabBarRef.current
    if (!tabBar) return group.editors.length
    const tabs = Array.from(tabBar.querySelectorAll<HTMLElement>('[role="tab"]'))
    for (let i = 0; i < tabs.length; i++) {
      const rect = tabs[i]?.getBoundingClientRect()
      if (rect && clientX < rect.left + rect.width / 2) return i
    }
    return tabs.length
  }

  const handleFocus = () => {
    if (!isActiveGroup) groupsService.activateGroup(group)
  }

  // Reveal the active tab when the active editor changes (open, switch, or
  // closing the active tab). Closing a background tab keeps the user's scroll.
  useEffect(() => {
    const el = tabBarRef.current
    if (!el) return
    const activeTab = el.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!activeTab) return
    const elLeft = el.scrollLeft
    const elRight = elLeft + el.clientWidth
    const tabLeft = activeTab.offsetLeft
    const tabRight = tabLeft + activeTab.offsetWidth
    if (tabLeft < elLeft) {
      el.scrollLeft = tabLeft
    } else if (tabRight > elRight) {
      el.scrollLeft = tabRight - el.clientWidth
    }
  }, [group, group.activeEditor?.id])

  // Keep scroll-arrow visibility in sync with the tab bar's scroll state.
  const updateScrollButtons = useCallback(() => {
    const el = tabBarRef.current
    if (!el) return
    setCanScrollLeft(el.scrollLeft > 0)
    setCanScrollRight(Math.ceil(el.scrollLeft + el.clientWidth) < el.scrollWidth)
  }, [])

  useEffect(() => {
    const el = tabBarEl
    if (!el) return
    updateScrollButtons()
    el.addEventListener('scroll', updateScrollButtons, { passive: true })
    let frame: OwnerFrame | undefined
    const ResizeObserverCtor = getOwnerResizeObserver(el)
    const ro = ResizeObserverCtor
      ? new ResizeObserverCtor(() => {
          cancelOwnerFrame(frame)
          frame = requestOwnerFrame(el, () => {
            frame = undefined
            updateScrollButtons()
          })
        })
      : null
    ro?.observe(el)
    return () => {
      el.removeEventListener('scroll', updateScrollButtons)
      ro?.disconnect()
      cancelOwnerFrame(frame)
    }
  }, [tabBarEl, updateScrollButtons])

  // Adding/removing a tab grows the tab bar's scrollWidth without changing its
  // box size, so the ResizeObserver above never fires for it. Recompute the
  // arrow visibility whenever the tab set (or active tab) changes — otherwise
  // opening files one-by-one past the overflow point leaves the arrows hidden.
  useLayoutEffect(() => {
    updateScrollButtons()
  }, [groupVersion, updateScrollButtons])

  // Track real DOM focus inside the editor body so we can mute the tab highlight
  // when the user is interacting with another part of the workbench (sidebar,
  // panel, etc.). `activeGroup` alone stays active across such focus moves.
  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const onFocusIn = () => setHasInputFocus(true)
    const onFocusOut = (e: FocusEvent) => {
      if (!el.contains(e.relatedTarget as Node | null)) setHasInputFocus(false)
    }
    el.addEventListener('focusin', onFocusIn)
    el.addEventListener('focusout', onFocusOut)
    // Initialize from current document state in case we mount with focus already inside.
    setHasInputFocus(el.contains(el.ownerDocument.activeElement))
    return () => {
      el.removeEventListener('focusin', onFocusIn)
      el.removeEventListener('focusout', onFocusOut)
    }
  }, [])

  const scrollTabs = (direction: 'left' | 'right') => {
    tabBarRef.current?.scrollBy({ left: direction === 'left' ? -150 : 150, behavior: 'smooth' })
  }

  // Translate vertical wheel scrolling into horizontal tab scrolling (VSCode parity).
  // React's onWheel is passive and can't preventDefault; use a native listener so the
  // wheel doesn't bubble up and scroll an ancestor instead.
  useEffect(() => {
    const el = tabBarEl
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.deltaX !== 0) return
      if (e.deltaY === 0) return
      if (el.scrollWidth <= el.clientWidth) return
      el.scrollLeft += e.deltaY
      e.preventDefault()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [tabBarEl])

  // When this group becomes the active group or the open target (e.g. user
  // returns from sidebar without changing file), focus the Monaco editor so
  // keyboard input goes to the editor immediately — unless the open explicitly
  // asked to keep focus elsewhere (Space-preview from a list). The open target
  // also covers opens routed here from another window: that window has to be
  // brought forward, otherwise the editor is focused in a background document
  // and keys stay behind.
  const activeEditor = group.activeEditor
  const activationId = group.activationId
  const focusedActivationRef = useRef<number>(-1)
  const wasTargetGroupRef = useRef(false)
  const hadActiveEditorRef = useRef(activeEditor !== undefined)
  useLayoutEffect(() => {
    const hadActiveEditor = hadActiveEditorRef.current
    hadActiveEditorRef.current = activeEditor !== undefined
    const wasTarget = wasTargetGroupRef.current
    wasTargetGroupRef.current = isTargetGroup
    if (activeEditor === undefined) {
      // Closing the last editor moves DOM focus out of the removed editor; hand
      // it to the blank group body so the editorArea Vim surface stays live.
      // Only when this part owns the keyboard and focus was in this group (now
      // on <body> or detached) — a user working in the Explorer or a picker must
      // not lose focus, and a background auxiliary document's activeElement is
      // stale after an OS window switch.
      const ownsKeyboard =
        workbenchWindows === undefined || workbenchWindows.activeWindow.part === group.part
      if (hadActiveEditor && isTargetGroup && ownsKeyboard) {
        const body = bodyRef.current
        const doc = body?.ownerDocument
        const focused = doc?.activeElement ?? null
        if (
          body !== null &&
          doc !== undefined &&
          (focused === null ||
            focused === doc.body ||
            !focused.isConnected ||
            body.contains(focused))
        ) {
          // Focus the body we already own: `focusGroupBody` looks the element up
          // in the main document, which misses auxiliary-window groups.
          body.focus()
          syncEditorFocusContext(contextKeyService)
        }
      }
      return
    }
    if (!isTargetGroup) return
    const focusActivation = (editor: EditorInput): void => {
      // Active window identity is the keyboard-owner projection: if another
      // part owns the keyboard, an explicit open intent must bring this window
      // to the front. Never consult document.hasFocus() — auxiliary documents
      // in this shared renderer report true even while in the background.
      if (workbenchWindows && workbenchWindows.activeWindow.part !== group.part) {
        // Closing/detaching a tab in a background window auto-activates its
        // replacement (watcher deletes a file, a terminal process exits). That
        // is not a window-focus intent: bringing the window forward would steal
        // focus from whatever the user is doing elsewhere.
        if (group.lastActivationWasOpenIntent === false) return
        windowFocus?.focusGroup(group)
        // focusGroup only requests native focus asynchronously. Clear the flag
        // so the editor focus installed below (and any late-mounted editor)
        // is not vetoed by a later ownership confirmation.
        group.preserveFocusOnActivation?.(false)
      }
      focusEditorInput(editor, contextKeyService, group.id)
    }
    // Group just became a target without an editor change → focus, unless this
    // activation asked to preserve focus (single-click preview from a list must
    // leave focus in the originating tree). Record the activation either way so
    // the already-active branch below doesn't re-focus it.
    if (!wasTarget) {
      focusedActivationRef.current = activationId
      if (group.lastActivationPreservedFocus) return
      focusActivation(activeEditor)
      return
    }
    // Already a target group: handle each activation once (dedupes StrictMode's
    // double-invoke) and honor preserveFocus. Re-activating the editor that is
    // already active bumps activationId too, so "open X" while X is already
    // showing pulls focus back into the editor.
    if (focusedActivationRef.current === activationId) return
    focusedActivationRef.current = activationId
    if (group.lastActivationPreservedFocus) return
    focusActivation(activeEditor)
  }, [
    contextKeyService,
    group,
    isTargetGroup,
    activeEditor,
    activationId,
    workbenchWindows,
    windowFocus,
  ])

  const renderEditor = (active: EditorInput, reactKey?: string, visible = true) => {
    const provider = EditorRegistry.getProvider(active.typeId)
    if (!provider) {
      return <div className={styles['welcome']}>No editor provider for "{active.typeId}"</div>
    }
    const Component = resolveComponent(provider.componentKey)
    if (!Component) {
      // Defensive: a provider registered without a matching component. With
      // registerEditorWithComponent this can't happen for built-ins; it only
      // surfaces if a caller used the low-level EditorRegistry directly and
      // forgot the component binding.
      if (import.meta.env.DEV) {
        console.error(
          `[EditorGroupView] no component registered for componentKey "${provider.componentKey}" (typeId "${active.typeId}")`,
        )
      }
      return <div className={styles['welcome']}>Component "{provider.componentKey}" missing</div>
    }
    // Most editors (FileEditor especially) are built to reuse one instance
    // across input swaps — switching tabs is a cheap setModel, not a rebuild.
    // The markdown preview, doc center, Swarm review detail, image editor,
    // Perforce graph and the changes review are the exception: navigating A→B
    // reuses the same slot, and instance reuse would keep A's per-input state
    // (scroll position / cached detail / the graph's per-scope result and
    // selection / the review's expanded gaps, whose useState initializers only
    // run on mount) and leave title actions bound to A's stale DOM. Key them by
    // input id so an in-place swap remounts a clean surface.
    let rendered: React.ReactNode
    if (
      provider.componentKey === 'markdown.preview' ||
      provider.componentKey === 'doc' ||
      provider.componentKey === 'swarmReview' ||
      provider.componentKey === ImageEditorInput.TYPE_ID ||
      provider.componentKey === 'changesReview' ||
      provider.componentKey === PerforceGraphEditorInput.TYPE_ID
    ) {
      rendered = (
        <EditorGroupContext.Provider value={group} key={reactKey}>
          <Component key={active.id} input={active} />
        </EditorGroupContext.Provider>
      )
    } else {
      rendered = (
        <EditorGroupContext.Provider value={group} key={reactKey}>
          <Component input={active} />
        </EditorGroupContext.Provider>
      )
    }
    return (
      <EditorPresentationIdContext.Provider value={active.id}>
        <EditorSlotVisibleContext.Provider value={visible}>
          {rendered}
        </EditorSlotVisibleContext.Provider>
      </EditorPresentationIdContext.Provider>
    )
  }

  const renderContent = () => {
    const active = group.activeEditor
    if (!active) return fallback ?? null
    // Inputs that must keep their component mounted while hidden (trusted
    // views, agent sessions) get a stable keyed slot; hiding them is not a close.
    const keepAlive = group.editors.filter((editor) => editor.keepAliveWhenInactive)
    if (keepAlive.length === 0) return renderEditor(active)
    return (
      <>
        {keepAlive.map((editor) => {
          const isActive = editor === active
          const lazy = editor.lazyKeepAliveMount
          const mountedByPressure =
            lazy &&
            activatedKeepAliveIds.has(editor.id) &&
            !(pressureConstrained && editor.reclaimableWhenHidden)
          const shouldMount = !lazy || isActive || mountedByPressure
          const preserveLayout = editor.preserveLayoutWhenInactive
          return (
            <div
              key={editor.id}
              className={
                preserveLayout
                  ? `${styles['editorSlot']} ${styles['editorSlotPreserveLayout'] ?? ''}`
                  : styles['editorSlot']
              }
              data-editor-slot={editor.id}
              {...(preserveLayout ? { 'data-slot-visible': String(isActive) } : {})}
              hidden={!preserveLayout && !isActive}
              {...(preserveLayout && !isActive ? { 'aria-hidden': true, inert: true } : {})}
            >
              {shouldMount ? renderEditor(editor, editor.id, isActive) : null}
            </div>
          )
        })}
        {!active.keepAliveWhenInactive ? renderEditor(active) : null}
      </>
    )
  }

  // Visibility is derived from the active tab; calling it in an effect keeps
  // render pure while still updating before the browser paints.
  useLayoutEffect(() => {
    const active = group.activeEditor
    for (const editor of group.editors) {
      editor.setVisible?.(editor === active)
    }
  }, [group, activeEditor, groupVersion])

  // Committed mount bookkeeping for lazy keep-alive tabs. Pressure eviction removes
  // ids here so clearing the pressure never auto-remounts hidden sessions.
  useLayoutEffect(() => {
    const active = group.activeEditor
    const lazyKeepAlive = group.editors.filter(
      (editor) => editor.keepAliveWhenInactive && editor.lazyKeepAliveMount,
    )
    setActivatedKeepAliveIds((prev) => {
      let next: Set<string> | undefined
      const writable = () => (next ??= new Set(prev))
      if (active && active.keepAliveWhenInactive && active.lazyKeepAliveMount) {
        if (!prev.has(active.id)) writable().add(active.id)
      }
      if (pressureConstrained) {
        for (const editor of lazyKeepAlive) {
          if (editor !== active && editor.reclaimableWhenHidden && prev.has(editor.id)) {
            writable().delete(editor.id)
          }
        }
      }
      const liveIds = new Set(lazyKeepAlive.map((editor) => editor.id))
      for (const id of prev) {
        if (!liveIds.has(id)) writable().delete(id)
      }
      return next ?? prev
    })
  }, [group, activeEditor, groupVersion, pressureConstrained])

  // A release pass can run without a level change (forced probe, same-level retry,
  // or a pressure blip React never rendered in between): evict immediately.
  useEffect(() => {
    if (!memoryPressure) return
    const subscription = memoryPressure.onDidRelease((level) => {
      if (level === MemoryPressureLevel.Normal) return
      const active = group.activeEditor
      setActivatedKeepAliveIds((prev) => {
        let next: Set<string> | undefined
        for (const editor of group.editors) {
          if (
            editor === active ||
            !editor.keepAliveWhenInactive ||
            !editor.lazyKeepAliveMount ||
            !editor.reclaimableWhenHidden ||
            !prev.has(editor.id)
          ) {
            continue
          }
          ;(next ??= new Set(prev)).delete(editor.id)
        }
        return next ?? prev
      })
    })
    return () => subscription.dispose()
  }, [memoryPressure, group])

  return (
    <div
      className={`${styles['editorArea']} ${isActiveGroup ? (styles['groupActive'] ?? '') : ''}`}
      onMouseDown={handleFocus}
      data-group-id={group.id}
      data-group-active={isActiveGroup}
      data-focus-zone="editor-group"
    >
      {group.editors.length > 0 && (
        <div className={styles['tabBarWrapper']}>
          {canScrollLeft && (
            <button
              className={styles['tabScrollBtn']}
              onClick={() => scrollTabs('left')}
              aria-label={localize('editorTabs.scrollLeft', 'Scroll tabs left')}
              tabIndex={-1}
            >
              <ChevronLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
          <div
            ref={setTabBar}
            className={styles['tabBar']}
            role="tablist"
            data-testid="editor-group-tabbar"
            onContextMenu={openGroupMenu}
            onDragOver={(e) => {
              dropTargetProps.onDragOver(e)
              if (dragSession?.payload !== undefined && isCopyDrop(e) && e.dataTransfer) {
                e.dataTransfer.dropEffect = 'copy'
              }
              if (tabBarRef.current) {
                tabBarRef.current.dataset['lastDropX'] = String(e.clientX)
              }
              setDropIndex(calcInsertIndex(e.clientX))
            }}
            onDragLeave={(e) => {
              if (
                tabBarRef.current &&
                !tabBarRef.current.contains(e.relatedTarget as Node | null)
              ) {
                setDropIndex(null)
              }
            }}
            onDrop={(e) => {
              setDropIndex(null)
              dropTargetProps.onDrop(e)
            }}
          >
            {group.editors.map((e, idx) => (
              <EditorTab
                key={e.id}
                input={e}
                groupId={group.id}
                isActive={group.activeEditor?.id === e.id}
                isGroupActive={isActiveGroup}
                hasInputFocus={hasInputFocus}
                isPreview={group.previewEditor === e}
                isSticky={group.isSticky(e)}
                showDropIndicator={dropIndex === idx}
                onActivate={() => group.setActive(e)}
                onPin={() => group.pinEditor(e)}
                onUnpin={() => group.unstickEditor(e)}
                onClose={() => {
                  // A sticky tab ignores the middle-click close gesture
                  // (VSCode `preventPinnedEditorClose: keyboardAndMouse`).
                  if (group.isSticky(e)) return
                  void closeEditorWithConfirm(e, group, dialogService)
                }}
                onContextMenu={(ev) => {
                  ev.preventDefault()
                  // The tab bar background opens the group menu; a tab's menu
                  // must never also trigger it.
                  ev.stopPropagation()
                  // We opened the menu from keydown; swallow Chromium's keyup
                  // replay or the menu re-opens at the tab center with the
                  // keyboard flag flipped off.
                  if (isKeyupContextMenuSupplement(ev)) return
                  setTabMenu({
                    x: ev.clientX,
                    y: ev.clientY,
                    group,
                    editor: e,
                    keyboard: isKeyboardContextMenu(ev),
                    document: ev.currentTarget.ownerDocument,
                  })
                }}
                onMenuKeyDown={(ev) => {
                  if (!isContextMenuKey(ev) || ev.repeat) return
                  ev.preventDefault()
                  ev.stopPropagation()
                  // The synthetic event bubbles into onContextMenu above, so
                  // the keyboard mark rides along with no duplicate logic.
                  dispatchKeyboardContextMenu(ev.currentTarget as HTMLElement, true)
                }}
                onDragEnd={(ev, snapshot) => handleTabDragEnd(ev, snapshot, e)}
              />
            ))}
            {dropIndex === group.editors.length && (
              <div className={styles['tabDropIndicatorTrail']} aria-hidden="true" />
            )}
          </div>
          {canScrollRight && (
            <button
              className={styles['tabScrollBtn']}
              onClick={() => scrollTabs('right')}
              aria-label={localize('editorTabs.scrollRight', 'Scroll tabs right')}
              tabIndex={-1}
            >
              <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
          <div className={styles['editorActionsBar']}>
            {group.isLocked && (
              <button
                className={styles['groupLockIndicator']}
                data-testid="editor-group-lock-indicator"
                data-tooltip={localize('editorGroup.unlock', 'Unlock Group')}
                data-tooltip-command={ToggleEditorGroupLockAction.ID}
                aria-label={localize('editorGroup.unlock', 'Unlock Group')}
                onClick={() =>
                  void commandService.executeCommand(ToggleEditorGroupLockAction.ID, {
                    groupId: group.id,
                  })
                }
              >
                <Lock size={13} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
            <EditorTitleActions group={group} />
          </div>
        </div>
      )}
      <div
        ref={bodyRef}
        className={styles['editorContent']}
        data-testid="editor-group-body"
        tabIndex={-1}
        onContextMenu={group.editors.length === 0 ? openGroupMenu : undefined}
        onDragOver={handleBodyDragOver}
        onDragLeave={handleBodyDragLeave}
        onDrop={handleBodyDrop}
      >
        {renderContent()}
        {bodyZone && (
          <div
            className={styles['dropZoneOverlay']}
            data-zone={bodyZone}
            data-testid="editor-group-drop-overlay"
            aria-hidden="true"
          />
        )}
      </div>
      <FocusPulseOverlay />
      {tabMenu && (
        <EditorTabContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          group={tabMenu.group}
          editor={tabMenu.editor}
          keyboard={tabMenu.keyboard}
          targetDocument={tabMenu.document}
          commandService={commandService}
          contextKeyService={contextKeyService}
          onClose={() => setTabMenu(null)}
        />
      )}
      {groupMenu && (
        <EditorGroupContextMenu
          x={groupMenu.x}
          y={groupMenu.y}
          group={groupMenu.group}
          keyboard={false}
          targetDocument={groupMenu.document}
          commandService={commandService}
          onClose={() => setGroupMenu(null)}
        />
      )}
    </div>
  )
})
