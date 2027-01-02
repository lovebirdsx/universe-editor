/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ScmView — the built-in Source Control viewlet. It renders whatever
 *  SourceControl providers extensions register through the `scm` API (mirrored
 *  into IScmService): a commit box, the provider's title toolbar (icon actions +
 *  a `…` overflow menu), and its resource groups shown either as a flat list or
 *  a nested folder tree, with per-row inline actions revealed on hover.
 *
 *  The view is provider-driven: providers supply resource states, commands and
 *  decorations; menu contributions (scm/title, scm/resourceState/context)
 *  supply the actions and their icons. Git keeps a narrow built-in affordance
 *  for commit-button defaults. Clicking an action runs its command through the
 *  normal command flow (-> extension host). View mode (list/tree) is the view's
 *  own concern, persisted through IStorageService.
 *--------------------------------------------------------------------------------------------*/

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type DragEvent as ReactDragEvent,
} from 'react'
import {
  ICommandService,
  INotificationService,
  IStorageService,
  autorun,
  CommandsRegistry,
  fsPathToWorkspaceUri,
  markAsSingleton,
  MenuId,
  StorageScope,
  URI,
  localize,
} from '@universe-editor/platform'
import {
  dirtyDiffCommandId,
  type ICommandDto,
  type ISourceControlResourceStateDto,
} from '@universe-editor/extensions-common'
import {
  Tree,
  TreeModel,
  useOwnedTreeModel,
  seedTreeFocusCursor,
  isKeyboardContextMenu,
  resourceDragProps,
  selectionDragUris,
  useDropTarget,
  dragContainsResources,
  type IScrollStatePersister,
  type ITreeDataSource,
  type ITreeFocusSource,
  type ITreeRowRenderContext,
} from '@universe-editor/workbench-ui'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { FileIcon } from '../files/fileIconTheme.js'
import { resolveIcon } from '../icons/icon-map.js'
import { readDroppedResources } from '../../services/dnd/resourceDropTransfer.js'
import { isPreviewableResource } from '../../services/resourcePreview/resourcePreviewSupport.js'
import {
  invocationOpenTarget,
  resolveOpenTarget,
  resolvePointerOpenTarget,
  type TargetedOpen,
} from '../../services/editor/openTarget.js'
import { scmHostPath } from '../../services/scm/scmHostPath.js'
import {
  SCM_TARGETED_OPEN_COMMANDS,
  scmRowCommandArgs,
  scmTargetedOpenArgs,
} from '../../services/scm/scmRowCommands.js'
import type { ScmResourceArg } from '../../services/scm/scmResourceArg.js'
import { useOptionalService, useService, useObservable } from '../useService.js'
import {
  IPendingActivityService,
  isPendingActivityCancelled,
  notifyActionError,
  pendingItemSurface,
} from '../../services/pending/pendingActivityService.js'
import { usePendingActivity } from '../pending/usePendingActivity.js'
import { useViewFocusable } from '../useViewFocusable.js'
import { useRemoteAuthority } from '../useRemoteAuthority.js'
import {
  IScmService,
  type IScmGroupModel,
  type IScmSourceControlModel,
} from '../../services/extensions/ScmService.js'
import {
  ActionButton,
  TitleOverflowMenu,
  hoverRowActions,
  menuActions,
  useMenuRevision,
  type OverflowRow,
  type ViewMode,
} from './scmShared.js'
import { ScmContextMenu, type ScmContextMenuState } from './ScmContextMenu.js'
import { scmViewState } from './scmViewState.js'
import {
  forgetScmFocusState,
  getHandledScmRevealTick,
  getScmFocusRegion,
  getScmFocusedPath,
  hasScmFocusState,
  hydrateScmFocusState,
  markScmRevealHandled,
  persistScmFocusState,
  rememberScmFocusRegion,
  rememberScmFocusedPath,
  type ScmFocusRegion,
} from './scmFocusState.js'
import {
  peekCollapsedIds,
  peekScrollTop,
  persistCollapsedIds,
  persistScrollTop,
  prefetchScmTreeState,
} from './scmTreeState.js'
import styles from './ScmView.module.css'

const VIEW_MODE_STORAGE_KEY = 'scm.viewMode'
const COMMIT_ACTION_STORAGE_KEY = 'scm.commitAction'

interface PrimaryCommitAction {
  readonly label: string
  readonly command: string
  readonly disabled: boolean
}

/** Command payload for a file row: its path, optional status letter, and owning
 *  group. Shared by the multi-selection and folder-subtree collectors. */
function fileNodeToArg(node: Extract<ScmNode, { kind: 'file' }>): ScmResourceArg {
  return {
    resourceUri: node.resource.resourceUri,
    ...(node.resource.contextValue !== undefined
      ? { contextValue: node.resource.contextValue }
      : {}),
    ...(node.resource.noHostFile === true ? { noHostFile: true } : {}),
    scmResourceGroupId: node.groupId,
  }
}

/**
 * Convention command a provider registers to accept a drop of file resources onto
 * a resource group — "move these files into this group" (p4: reopen into a
 * changelist). Named `<providerId>.reopenTo` and probed via CommandsRegistry, the
 * same capability-by-registration pattern dirty-diff/blame use, so the host stays
 * SCM-agnostic: a group is a drop target only when its provider registers this.
 */
function reopenToCommandId(providerId: string): string {
  return `${providerId}.reopenTo`
}

/**
 * Header icon name for a resource group, by group-id kind, so every group row
 * carries a leading glyph for quick recognition and sibling groups of the same
 * kind read as the same category (e.g. p4's default + numbered changelists both
 * show the changelist glyph). Purely visual — a lookup table like icon-map, not
 * SCM logic — and returns undefined for unrecognized ids (no icon rendered).
 */
export function groupIconName(groupId: string): string | undefined {
  if (groupId === 'resolve') return 'merge'
  if (groupId.startsWith('shelved:')) return 'archive'
  // A pending changelist: the default one or a numbered `cl:<n>`.
  if (groupId === 'default' || groupId.startsWith('cl:')) return 'changelist'
  return undefined
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return i === -1 ? path : path.slice(i + 1)
}

/** Path relative to the provider root, with forward slashes. The prefix match
 *  is case-insensitive like {@link scmProviderPathKey}: the root and each
 *  resourceUri come from different sources (the provider's rootUri vs. e.g. a
 *  watcher-reported path) whose case can drift on Windows, and a failed strip
 *  would render the raw absolute path as the row label. Display-only — the
 *  resourceUri itself is never rewritten; on mismatch the absolute path is
 *  returned as-is. */
function relativePath(root: string | undefined, abs: string): string {
  const a = abs.replace(/\\/g, '/')
  if (!root) return a
  const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
  if (r === '') return a
  if (a.length > r.length && a.toLowerCase().startsWith(`${r.toLowerCase()}/`)) {
    return a.slice(r.length + 1)
  }
  return a
}

function dirname(rel: string): string {
  const i = rel.lastIndexOf('/')
  return i === -1 ? '' : rel.slice(0, i)
}

/** Join a provider root with a forward-slashed relative folder path. */
function joinFolder(root: string | undefined, rel: string): string {
  if (!root) return rel
  return `${root.replace(/[\\/]+$/, '')}/${rel}`
}

function decorationStyle(resource: ISourceControlResourceStateDto): CSSProperties {
  const d = resource.decorations
  if (!d) return {}
  return {
    ...(d.color !== undefined ? { color: d.color } : {}),
    ...(d.strikeThrough ? { textDecoration: 'line-through' } : {}),
    ...(d.faded ? { opacity: 0.6 } : {}),
  }
}

// --- Tree model ------------------------------------------------------------

interface FolderNode {
  name: string
  path: string
  folders: Map<string, FolderNode>
  files: ISourceControlResourceStateDto[]
}

type ScmNode =
  | {
      kind: 'group'
      id: string
      groupId: string
      handle: number
      label: string
      /** Row hover text; undefined falls back to `label`. */
      tooltip: string | undefined
      count: number
    }
  | { kind: 'folder'; id: string; groupId: string; path: string; name: string }
  | {
      kind: 'file'
      id: string
      groupId: string
      resource: ISourceControlResourceStateDto
      dir?: string
    }

interface ScmSnapshot {
  roots: ScmNode[]
  childrenMap: Map<string, ScmNode[]>
  parentMap: Map<string, ScmNode>
  /** Groups + folders — seeded expanded the first time they appear. */
  collapsibleIds: string[]
}

function buildFolderTree(
  resources: readonly ISourceControlResourceStateDto[],
  root: string | undefined,
): FolderNode {
  const rootNode: FolderNode = { name: '', path: '', folders: new Map(), files: [] }
  for (const res of resources) {
    const rel = relativePath(root, res.resourceUri)
    const parts = rel.split('/')
    parts.pop() // drop file name
    let node = rootNode
    let acc = ''
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part
      let child = node.folders.get(part)
      if (!child) {
        child = { name: part, path: acc, folders: new Map(), files: [] }
        node.folders.set(part, child)
      }
      node = child
    }
    node.files.push(res)
  }
  return rootNode
}

/**
 * Resource URI of a file row in an older snapshot. Staging / unstaging moves a
 * file between groups, which changes its id (`file:<groupId>/<uri>`) but not the
 * resource — the URI is the identity to follow across the rebuild.
 */
function findScmFileResource(snapshot: ScmSnapshot, id: string): string | undefined {
  const stack = [...snapshot.roots]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.kind === 'file' && node.id === id) return node.resource.resourceUri
    const children = snapshot.childrenMap.get(node.id)
    if (children) stack.push(...children)
  }
  return undefined
}

/** Materialise the provider's groups into a flat-navigable tree snapshot. A group
 *  with a `parentId` that matches another group renders nested under it (after the
 *  parent's own files), e.g. p4's shelved files under their changelist. */
export function buildSnapshot(
  groups: readonly IScmGroupModel[],
  rootUri: string | undefined,
  viewMode: ViewMode,
): ScmSnapshot {
  const roots: ScmNode[] = []
  const childrenMap = new Map<string, ScmNode[]>()
  const parentMap = new Map<string, ScmNode>()
  const collapsibleIds: string[] = []

  // Group-id → the node + its direct-children array, so a child group can attach
  // under its parent (rendered after the parent's own files). Nesting is a single
  // level (p4's shelved-under-changelist); a child group's own children are files.
  const groupNodeById = new Map<string, { node: ScmNode; children: ScmNode[] }>()

  for (const g of groups) {
    const resources = g.resources.get()
    if (resources.length === 0 && g.hideWhenEmpty.get()) continue
    const groupNodeId = `group:${g.id}`
    const groupNode: ScmNode = {
      kind: 'group',
      id: groupNodeId,
      groupId: g.id,
      handle: g.handle,
      label: g.label.get(),
      tooltip: g.tooltip.get(),
      count: resources.length,
    }
    const parentEntry = g.parentId ? groupNodeById.get(g.parentId) : undefined
    if (parentEntry) {
      parentEntry.children.push(groupNode)
      parentMap.set(groupNodeId, parentEntry.node)
    } else {
      roots.push(groupNode)
    }
    collapsibleIds.push(groupNodeId)
    const groupChildren: ScmNode[] = []
    childrenMap.set(groupNodeId, groupChildren)
    groupNodeById.set(g.id, { node: groupNode, children: groupChildren })

    if (viewMode === 'tree') {
      const tree = buildFolderTree(resources, rootUri)
      const addLevel = (node: FolderNode, parent: ScmNode, into: ScmNode[]): void => {
        const folders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name))
        for (const f of folders) {
          // Compact a single-subfolder chain ("a" → "a/b" → "a/b/c") into one
          // node: walk down while each folder holds exactly one subfolder and no
          // files. The node keeps the leaf path; its label shows the joined path.
          let leaf = f
          let displayName = f.name
          while (leaf.files.length === 0 && leaf.folders.size === 1) {
            const only = [...leaf.folders.values()][0]!
            displayName += `/${only.name}`
            leaf = only
          }
          const id = `folder:${g.id}/${leaf.path}`
          const folderNode: ScmNode = {
            kind: 'folder',
            id,
            groupId: g.id,
            path: leaf.path,
            name: displayName,
          }
          into.push(folderNode)
          parentMap.set(id, parent)
          collapsibleIds.push(id)
          const children: ScmNode[] = []
          childrenMap.set(id, children)
          addLevel(leaf, folderNode, children)
        }
        for (const file of node.files) {
          const id = `file:${g.id}/${file.resourceUri}`
          const fileNode: ScmNode = { kind: 'file', id, groupId: g.id, resource: file }
          into.push(fileNode)
          parentMap.set(id, parent)
        }
      }
      addLevel(tree, groupNode, groupChildren)
    } else {
      for (const r of resources) {
        const id = `file:${g.id}/${r.resourceUri}`
        const fileNode: ScmNode = {
          kind: 'file',
          id,
          groupId: g.id,
          resource: r,
          dir: dirname(relativePath(rootUri, r.resourceUri)),
        }
        groupChildren.push(fileNode)
        parentMap.set(id, groupNode)
      }
    }
  }
  return { roots, childrenMap, parentMap, collapsibleIds }
}

/**
 * Case-insensitive, separator-agnostic path key for matching SCM rows. Mirrors
 * scmPathKey — a self-contained SCM-domain key that only needs to agree with
 * itself, so it is intentionally not routed through IUriIdentityService.
 */

function pathKey(p: string): string {
  // eslint-disable-next-line no-restricted-syntax -- centralized SCM-domain key (see doc above)
  return p.replace(/\\/g, '/').toLowerCase()
}

/** Find the first file row in the snapshot whose resource matches `fsPath`. */
function findFileNode(
  snapshot: ScmSnapshot,
  fsPath: string,
): Extract<ScmNode, { kind: 'file' }> | undefined {
  const key = pathKey(fsPath)
  for (const children of snapshot.childrenMap.values()) {
    for (const node of children) {
      if (node.kind === 'file' && pathKey(node.resource.resourceUri) === key) return node
    }
  }
  return undefined
}

/** Shared click semantics: shift=range, ctrl/meta=toggle, plain=select (+onPlain). */
function rowClick(
  model: TreeModel<ScmNode>,
  node: ScmNode,
  e: ReactMouseEvent,
  onPlain: () => void,
): void {
  if (e.shiftKey) {
    e.preventDefault()
    model.extendSelectionTo(node.id)
    return
  }
  if (e.ctrlKey || e.metaKey) {
    model.toggleInSelection(node.id)
    return
  }
  model.setSelection([node.id], node.id)
  onPlain()
}

interface ScmRowOpenOptions {
  readonly pinned?: boolean
  readonly preserveFocus?: boolean
  readonly openTarget?: TargetedOpen
}

/** Opening a resource row always uses the provider's own unsplit command arguments. */
function openScmResource(
  commandService: ICommandService,
  resource: ISourceControlResourceStateDto,
  options?: ScmRowOpenOptions,
): void {
  if (!resource.command) return
  const args = scmRowCommandArgs(resource)
  if (options === undefined) {
    void commandService.executeCommand(resource.command.command, ...args)
    return
  }
  void commandService.executeCommand(resource.command.command, ...args, options)
}

function rowClassName(base: string, isSelected: boolean, isFocused: boolean): string {
  return [base, isSelected && styles['selected'], isFocused && styles['focused']]
    .filter(Boolean)
    .join(' ')
}

// --- Rows ------------------------------------------------------------------

interface SharedRowProps {
  model: TreeModel<ScmNode>
  indentPadding: number
  isSelected: boolean
  isFocused: boolean
  expanded: boolean
  hasChildren: boolean
  showContextMenu: (state: ScmContextMenuState) => void
  /** Virtualization positioning style from <Tree> (absolute top/height); merged
   *  onto the row root. Undefined in the non-virtualized (inline) branch. */
  rowStyle?: CSSProperties
}

const ScmFileRow = memo(function ScmFileRow({
  model,
  node,
  providerId,
  indentPadding,
  isSelected,
  isFocused,
  revision,
  getSelectedUris,
  getSelectedResources,
  showContextMenu,
  rowStyle,
}: SharedRowProps & {
  node: Extract<ScmNode, { kind: 'file' }>
  providerId: string
  revision: number
  getSelectedUris: () => readonly string[]
  getSelectedResources: () => readonly ScmResourceArg[]
}) {
  const commandService = useService(ICommandService)
  const notification = useOptionalService(INotificationService)
  const pendingActivity = useOptionalService(IPendingActivityService)
  const resource = node.resource
  const rowPending = usePendingActivity(pendingItemSurface('scm', resource.resourceUri))
  const authority = useRemoteAuthority()
  const uri = useMemo(
    () => fsPathToWorkspaceUri(resource.resourceUri, authority),
    [resource.resourceUri, authority],
  )
  // Previewability depends on the extension alone, so the scope carries the
  // boolean: workspace hydration hands `uri` a new identity, and keying the
  // scope on it would re-resolve every row's actions for nothing. A row that
  // names no host file can be previewed no more than it can be opened — its
  // path is a depot path, so the preview would resolve to nothing.
  const previewable = !resource.noHostFile && isPreviewableResource(uri)
  const rowScope = useMemo(
    () => ({
      scmProvider: providerId,
      scmResourceGroup: node.groupId,
      scmResourceState: resource.contextValue,
      scmResourcePreviewable: previewable,
      scmResourceHasHostFile: resource.noHostFile !== true,
    }),
    [providerId, node.groupId, resource.contextValue, previewable, resource.noHostFile],
  )
  // The row's whole menu, not just one group: the hover strip leads with the
  // host's open commands, which the right-click menu groups under `1_open`.
  const rowActions = useMemo(
    () => menuActions(MenuId.ScmResourceStateContext, rowScope),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rowScope, revision],
  )
  const inline = useMemo(() => hoverRowActions(rowActions), [rowActions])

  const run = (command: string): void => {
    // The clicked row is the primary arg (kept back-compatible: it still carries
    // `resourceUri` + `contextValue`); `scmResourceGroupId` lets group-scoped file
    // commands (e.g. unshelve a single shelved file) resolve their changelist.
    const primary: ScmResourceArg = { ...resource, scmResourceGroupId: node.groupId }
    if (SCM_TARGETED_OPEN_COMMANDS.has(command)) {
      void commandService.executeCommand(
        command,
        ...scmTargetedOpenArgs(resource.command?.arguments, primary, invocationOpenTarget()),
      )
      return
    }
    // The second arg is the full selection so a command can act on every selected
    // row. Only forward a multi-selection when this row is part of it; acting on
    // a single clicked row shouldn't sweep in an unrelated prior selection.
    const selected = getSelectedResources()
    const selection =
      selected.length > 1 && selected.some((s) => s.resourceUri === resource.resourceUri)
        ? selected
        : [primary]
    const action = rowActions.find((a) => a.command === command)
    const title = action?.title ?? command
    const execute = (): Promise<unknown> =>
      commandService.executeCommand(command, primary, selection)
    if (pendingActivity) {
      void pendingActivity
        .run(
          {
            key: `scm-action:${resource.resourceUri}:${command}`,
            surfaces: [pendingItemSurface('scm', resource.resourceUri)],
            label: title,
            delayMs: 0,
            escalateAfterMs: 1000,
          },
          execute,
        )
        .catch((error) => {
          if (isPendingActivityCancelled(error) || !notification) return
          notifyActionError(notification, title, error)
        })
      return
    }
    void execute().catch(() => undefined)
  }
  // Right-click opens the full menu (every group, not just the inline actions), so
  // provider commands living in non-inline groups (e.g. p4's "Move to Changelist")
  // still have a UI entry point. Selecting the row first if it isn't already part
  // of the selection mirrors the explorer, so `run` acts on the clicked row.
  const onContextMenu = (e: ReactMouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    if (!isSelected) model.setSelection([node.id], node.id)
    showContextMenu({
      anchor: { x: e.clientX, y: e.clientY },
      menuId: MenuId.ScmResourceStateContext,
      scope: rowScope,
      run,
      keyboard: isKeyboardContextMenu(e),
      contextTag: 'file',
    })
  }
  const openChange = (): void => {
    openScmResource(commandService, resource)
  }
  const openChangePinned = (): void => {
    openScmResource(commandService, resource, { pinned: true })
  }
  const DecorationIcon = resolveIcon(resource.decorations?.iconPath)

  return (
    <li
      data-row-key={node.id}
      role="treeitem"
      aria-selected={isSelected}
      aria-busy={rowPending !== undefined ? true : undefined}
      className={rowClassName(styles['resource'] ?? '', isSelected, isFocused)}
      style={
        rowStyle ? { paddingLeft: indentPadding, ...rowStyle } : { paddingLeft: indentPadding }
      }
      data-tooltip={resource.decorations?.tooltip ?? resource.resourceUri}
      onClick={(e) => {
        const openTarget = resolvePointerOpenTarget(e)
        if (openTarget) {
          openScmResource(commandService, resource, { pinned: true, openTarget })
          return
        }
        rowClick(model, node, e, openChange)
      }}
      onDoubleClick={(e) => {
        if (!e.altKey) openChangePinned()
      }}
      onContextMenu={onContextMenu}
      {...resourceDragProps(() => selectionDragUris(uri.toString(), getSelectedUris()))}
    >
      {DecorationIcon ? (
        <span className={styles['fileIcon']} style={decorationStyle(resource)}>
          <DecorationIcon size={16} strokeWidth={1.6} aria-hidden="true" />
        </span>
      ) : (
        <FileIcon resource={uri} className={styles['fileIcon']} isDirectory={false} size={16} />
      )}
      <span className={styles['resourceLabel']} style={decorationStyle(resource)}>
        {basename(resource.resourceUri)}
      </span>
      {node.dir ? <span className={styles['resourceDir']}>{node.dir}</span> : null}
      <span className={styles['resourceActions']}>
        {inline.map((a) => (
          <ActionButton
            key={a.id}
            action={a}
            busy={rowPending !== undefined}
            onRun={(e) => {
              e.stopPropagation()
              run(a.command)
            }}
          />
        ))}
      </span>
      {resource.contextValue !== undefined && (
        <span className={styles['statusLetter']} style={decorationStyle(resource)}>
          {resource.contextValue}
        </span>
      )}
    </li>
  )
})

const ScmFolderRow = memo(function ScmFolderRow({
  model,
  node,
  providerId,
  rootUri,
  indentPadding,
  isSelected,
  isFocused,
  expanded,
  revision,
  showContextMenu,
  getFolderFileResources,
  rowStyle,
}: SharedRowProps & {
  node: Extract<ScmNode, { kind: 'folder' }>
  providerId: string
  rootUri: string | undefined
  revision: number
  getFolderFileResources: (node: Extract<ScmNode, { kind: 'folder' }>) => readonly ScmResourceArg[]
}) {
  const commandService = useService(ICommandService)
  const authority = useRemoteAuthority()
  const folderUri = useMemo(() => URI.file(node.name), [node.name])
  const absPath = useMemo(() => joinFolder(rootUri, node.path), [rootUri, node.path])

  const folderScope = useMemo(
    () => ({ scmProvider: providerId, scmResourceGroup: node.groupId }),
    [providerId, node.groupId],
  )
  // Folder-row inline actions are provider-driven: each SCM extension contributes
  // to scm/resourceFolder/context with `when` clauses on scmResourceGroup. The
  // host stays SCM-agnostic (no git/p4 command ids baked in here).
  const actions = useMemo(
    () => menuActions(MenuId.ScmResourceFolderContext, folderScope, 'inline'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [folderScope, revision],
  )

  // A folder command acts on the whole subtree: the primary arg carries the folder
  // path + `isDirectory` (so a provider can recurse via its own path syntax, e.g.
  // p4's `<dir>/...`), and the second arg is every file row beneath it — reusing
  // the same multi-selection fan-out file rows use, so no per-command folder logic
  // is needed in the extension. Both carry the group id for group-scoped routing.
  const run = (command: string): void => {
    const primary = { resourceUri: absPath, isDirectory: true, scmResourceGroupId: node.groupId }
    void commandService.executeCommand(command, primary, getFolderFileResources(node))
  }
  const onContextMenu = (e: ReactMouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    showContextMenu({
      anchor: { x: e.clientX, y: e.clientY },
      menuId: MenuId.ScmResourceFolderContext,
      scope: folderScope,
      run,
      keyboard: isKeyboardContextMenu(e),
      contextTag: 'directory',
    })
  }

  return (
    <li
      data-row-key={node.id}
      role="treeitem"
      aria-expanded={expanded}
      aria-selected={isSelected}
      className={rowClassName(styles['folder'] ?? '', isSelected, isFocused)}
      style={
        rowStyle ? { paddingLeft: indentPadding, ...rowStyle } : { paddingLeft: indentPadding }
      }
      onClick={(e) => rowClick(model, node, e, () => void model.toggle(node))}
      onContextMenu={onContextMenu}
      {...resourceDragProps(() =>
        getFolderFileResources(node).map((r) =>
          fsPathToWorkspaceUri(r.resourceUri, authority).toString(),
        ),
      )}
    >
      {expanded ? (
        <ChevronDown
          size={16}
          strokeWidth={1.75}
          className={styles['chevron']}
          aria-hidden="true"
        />
      ) : (
        <ChevronRight
          size={16}
          strokeWidth={1.75}
          className={styles['chevron']}
          aria-hidden="true"
        />
      )}
      <FileIcon
        resource={folderUri}
        className={styles['fileIcon']}
        isDirectory
        expanded={expanded}
        size={16}
      />
      <span className={styles['folderLabel']}>{node.name}</span>
      <span className={styles['resourceActions']}>
        {actions.map((action) => (
          <ActionButton
            key={action.id}
            action={action}
            onRun={(e) => {
              e.stopPropagation()
              run(action.command)
            }}
          />
        ))}
      </span>
    </li>
  )
})

const ScmGroupRow = memo(function ScmGroupRow({
  model,
  node,
  providerId,
  rootUri,
  indentPadding,
  isSelected,
  isFocused,
  expanded,
  hasChildren,
  revision,
  showContextMenu,
  rowStyle,
}: SharedRowProps & {
  node: Extract<ScmNode, { kind: 'group' }>
  providerId: string
  rootUri: string | undefined
  revision: number
}) {
  const commandService = useService(ICommandService)
  const authority = useRemoteAuthority()
  const groupScope = useMemo(
    () => ({
      scmProvider: providerId,
      scmResourceGroup: node.groupId,
      scmCanReviewGroup:
        CommandsRegistry.getCommand(dirtyDiffCommandId(providerId, 'getChangeContent')) !==
          undefined && node.groupId !== 'resolve',
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [providerId, node.groupId, revision],
  )
  const groupActions = useMemo(
    () => menuActions(MenuId.ScmResourceGroupContext, groupScope, 'inline'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groupScope, revision],
  )

  // Group-scoped commands carry the group id so the extension can route to the
  // right changelist (submit / revert / move-to-new a whole group).
  const runGroup = (command: string): void => {
    void commandService.executeCommand(command, {
      rootUri,
      sourceControlId: providerId,
      scmResourceGroupId: node.groupId,
    })
  }
  const onContextMenu = (e: ReactMouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    showContextMenu({
      anchor: { x: e.clientX, y: e.clientY },
      menuId: MenuId.ScmResourceGroupContext,
      scope: groupScope,
      run: runGroup,
      keyboard: isKeyboardContextMenu(e),
      contextTag: 'group',
    })
  }

  // A group is a drop target for "move files here" only when its provider
  // registers the reopen-to convention command (p4 does; git doesn't — it has no
  // changelists). Probed via CommandsRegistry so the host bakes in no SCM
  // specifics. Dropping the dragged file resources runs it with the group id and
  // the dropped paths as a selection payload (same shape file rows send).
  const reopenTo = reopenToCommandId(providerId)
  const acceptsDrop = CommandsRegistry.getCommand(reopenTo) !== undefined
  const [dropActive, setDropActive] = useState(false)
  const { dropTargetProps } = useDropTarget<unknown>((_payload, e) => {
    setDropActive(false)
    if (!acceptsDrop) return
    // The reopen-to command runs on the provider's host, so only dropped
    // resources living there carry a path it can act on.
    const resources = readDroppedResources(e).flatMap((u) => {
      const hostPath = scmHostPath(u, authority)
      return hostPath !== undefined
        ? [{ resourceUri: hostPath, scmResourceGroupId: node.groupId }]
        : []
    })
    if (resources.length === 0) return
    void commandService.executeCommand(
      reopenTo,
      { rootUri, sourceControlId: providerId, scmResourceGroupId: node.groupId },
      resources,
    )
  })
  const onDragOver = (e: ReactDragEvent): void => {
    if (!acceptsDrop) return
    dropTargetProps.onDragOver(e)
    if (dragContainsResources(e.dataTransfer)) setDropActive(true)
  }

  return (
    <div
      data-row-key={node.id}
      role="treeitem"
      aria-expanded={hasChildren ? expanded : undefined}
      aria-selected={isSelected}
      className={rowClassName(
        `${styles['groupHeader'] ?? ''} ${dropActive ? (styles['dropTarget'] ?? '') : ''}`,
        isSelected,
        isFocused,
      )}
      style={
        rowStyle ? { paddingLeft: indentPadding, ...rowStyle } : { paddingLeft: indentPadding }
      }
      onClick={(e) => rowClick(model, node, e, () => void model.toggle(node))}
      onContextMenu={onContextMenu}
      onDragOver={onDragOver}
      onDragLeave={() => setDropActive(false)}
      onDrop={dropTargetProps.onDrop}
    >
      <span className={styles['chevron']} aria-hidden="true">
        {hasChildren &&
          (expanded ? (
            <ChevronDown size={16} strokeWidth={1.75} />
          ) : (
            <ChevronRight size={16} strokeWidth={1.75} />
          ))}
      </span>
      {(() => {
        const GroupIcon = resolveIcon(groupIconName(node.groupId))
        return GroupIcon ? (
          <GroupIcon
            size={16}
            strokeWidth={1.75}
            className={styles['groupIcon']}
            aria-hidden="true"
          />
        ) : null
      })()}
      <span className={styles['groupLabel']} data-tooltip={node.tooltip ?? node.label}>
        {node.label}
      </span>
      <span className={styles['groupActions']}>
        {groupActions.map((a) => (
          <ActionButton
            key={a.id}
            action={a}
            onRun={(e) => {
              e.stopPropagation()
              runGroup(a.command)
            }}
          />
        ))}
      </span>
      <span className={styles['groupCount']}>{node.count}</span>
    </div>
  )
})

// --- Provider --------------------------------------------------------------

/**
 * Presentation-only copy of a group / folder row for `Tree`'s sticky stack: no
 * `data-row-key`, no role, no handlers — the tree keeps one DOM element per row
 * key and the pinned copy only feeds the click-through shell above it.
 */
function ScmStickyRow({
  node,
  indentPadding,
}: {
  readonly node: ScmNode
  readonly indentPadding: number
}) {
  if (node.kind === 'group') {
    const GroupIcon = resolveIcon(groupIconName(node.groupId))
    return (
      <div className={styles['groupHeader']} style={{ paddingLeft: indentPadding }}>
        <span className={styles['chevron']} aria-hidden="true">
          <ChevronDown size={16} strokeWidth={1.75} />
        </span>
        {GroupIcon ? (
          <GroupIcon
            size={16}
            strokeWidth={1.75}
            className={styles['groupIcon']}
            aria-hidden="true"
          />
        ) : null}
        <span className={styles['groupLabel']}>{node.label}</span>
        <span className={styles['groupCount']}>{node.count}</span>
      </div>
    )
  }
  // Ancestors are always groups or folders; the file branch is only here so the
  // union stays type-honest.
  const label = node.kind === 'folder' ? node.name : basename(node.resource.resourceUri)
  return (
    <div className={styles['folder']} style={{ paddingLeft: indentPadding }}>
      <ChevronDown size={16} strokeWidth={1.75} className={styles['chevron']} aria-hidden="true" />
      <FileIcon
        resource={URI.file(label)}
        className={styles['fileIcon']}
        isDirectory
        expanded
        size={16}
      />
      <span className={styles['folderLabel']}>{label}</span>
    </div>
  )
}

function ScmProviderView({ model, revision }: { model: IScmSourceControlModel; revision: number }) {
  const scm = useService(IScmService)
  const commandService = useService(ICommandService)
  const storage = useService(IStorageService)
  const authority = useRemoteAuthority()
  const inputValue = useObservable(model.inputValue)
  const placeholder = useObservable(model.inputPlaceholder)
  const acceptCommand = useObservable(model.acceptCommand)
  const acceptActions = useObservable(model.acceptActions)
  const groups = useObservable(model.groups)
  const baseline = useObservable(model.baseline)
  const viewMode = useObservable(scmViewState.viewMode)

  const [commitMenu, setCommitMenu] = useState<{ x: number; y: number } | null>(null)
  const [ctxMenu, setCtxMenu] = useState<ScmContextMenuState | null>(null)
  const showContextMenu = useCallback((state: ScmContextMenuState): void => {
    setCtxMenu(state)
  }, [])
  const [stickyCommitId, setStickyCommitId] = useState<string | undefined>(undefined)
  const [isCommitting, setIsCommitting] = useState(false)
  const [isGenerating, setIsGenerating] = useState(false)

  // Restore the last-picked commit action so the split button defaults to it.
  const restoredCommitRef = useRef(false)
  useEffect(() => {
    if (restoredCommitRef.current) return
    restoredCommitRef.current = true
    void storage.get<string>(COMMIT_ACTION_STORAGE_KEY, StorageScope.GLOBAL).then((stored) => {
      if (stored) setStickyCommitId(stored)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Single TreeModel per provider; its data source reads a snapshot that is
  // rebuilt (during render) whenever groups / resources / view-mode change.
  const snapshotRef = useRef<ScmSnapshot>({
    roots: [],
    childrenMap: new Map(),
    parentMap: new Map(),
    collapsibleIds: [],
  })
  // Last snapshot the model rendered, kept to resolve a vanished focus back to
  // its resource after the rebuild.
  const prevSnapshotRef = useRef<ScmSnapshot>(snapshotRef.current)
  // Key the persisted tree state by repository — rootUri is stable across
  // reconnects; fall back to the provider id when there is no workspace root.
  const repoKey = model.rootUri ?? model.id
  // Hydrate the persisted focus region before advertising the view's real focus
  // target: until then `focusView` parks on the ViewBody fallback, and
  // FocusableRegistry hands focus over once the primary registers.
  const [hydratedRepoKey, setHydratedRepoKey] = useState<string | undefined>(() =>
    hasScmFocusState(repoKey) ? repoKey : undefined,
  )
  const focusStateReady = hydratedRepoKey === repoKey || hasScmFocusState(repoKey)
  useEffect(() => {
    let active = true
    const hydrate = (): void => {
      void hydrateScmFocusState(storage, repoKey).then(() => {
        if (active) setHydratedRepoKey(repoKey)
      })
    }
    const scopeSub = storage.onDidChangeWorkspaceScope(() => {
      forgetScmFocusState(repoKey)
      setHydratedRepoKey(undefined)
      hydrate()
    })
    hydrate()
    return () => {
      active = false
      scopeSub.dispose()
    }
  }, [storage, repoKey])

  const rememberRegion = useCallback(
    (region: ScmFocusRegion): void => {
      rememberScmFocusRegion(repoKey, region)
      persistScmFocusState(storage, repoKey)
    },
    [repoKey, storage],
  )
  const rememberFocusedPath = useCallback(
    (focusedPath: string): void => {
      rememberScmFocusedPath(repoKey, focusedPath)
      persistScmFocusState(storage, repoKey)
    },
    [repoKey, storage],
  )

  const treeModel = useOwnedTreeModel<ScmNode>(() => {
    const dataSource: ITreeDataSource<ScmNode> = {
      getId: (n) => n.id,
      hasChildren: (n) => (snapshotRef.current.childrenMap.get(n.id)?.length ?? 0) > 0,
      getChildren: (n) => snapshotRef.current.childrenMap.get(n.id) ?? [],
      getRoots: () => snapshotRef.current.roots,
      getParent: (n) => snapshotRef.current.parentMap.get(n.id) ?? null,
    }
    // Groups and folders default to expanded so the first render shows content
    // without depending on a post-mount event reaching the <Tree> subscription.
    const created = new TreeModel<ScmNode>({
      dataSource,
      defaultExpanded: (n) => n.kind !== 'file',
    })
    // Seed the persisted folding before the first paint: the parent only mounts
    // this view after prefetchScmTreeState has populated the cache, so the
    // restore is synchronous and the default-expanded state never flashes.
    const collapsed = peekCollapsedIds(repoKey)
    if (collapsed && collapsed.length > 0) {
      created.setExpansion(collapsed.map((id) => [id, false] as const))
    }
    return created
  })

  // Mirror folding changes into storage. refresh() fires this event without
  // touching expansion state, but persistCollapsedIds dedupes identical lists.
  useEffect(() => {
    const d = markAsSingleton(
      treeModel.onDidChangeStructure(() => {
        persistCollapsedIds(storage, repoKey, treeModel.getCollapsedIds())
      }),
    )
    return () => d.dispose()
  }, [treeModel, storage, repoKey])

  // Scroll restore with a durable backend: the unmount save lands in WORKSPACE
  // storage, so the position survives a window reload too.
  const scrollPersister = useMemo<IScrollStatePersister>(
    () => ({
      load: () => peekScrollTop(repoKey),
      save: (_key, top) => persistScrollTop(storage, repoKey, top),
    }),
    [storage, repoKey],
  )

  // Bump when any group's resources / label / tooltip / visibility change.
  const [dataRevision, setDataRevision] = useState(0)
  useEffect(() => {
    const d = autorun((r) => {
      for (const g of groups) {
        g.resources.read(r)
        g.label.read(r)
        g.tooltip.read(r)
        g.hideWhenEmpty.read(r)
      }
      setDataRevision((v) => v + 1)
    })
    return () => d.dispose()
  }, [groups])

  const hasBaseline = baseline !== undefined
  // Build the snapshot during render so the tree has content on first paint;
  // invalidate the model's visible cache after the snapshot reference changes.
  // In baseline mode only the `baseline` group renders; if a provider announces
  // a baseline before its group arrives, show whatever groups exist rather than
  // an empty sidebar. Outside baseline mode the baseline group stays hidden.
  const hasBaselineGroup = hasBaseline && groups.some((g) => g.id === 'baseline')
  const visibleGroups = useMemo(
    () => groups.filter((g) => (hasBaselineGroup ? g.id === 'baseline' : g.id !== 'baseline')),
    [groups, hasBaselineGroup],
  )
  const snapshot = useMemo(
    () => buildSnapshot(visibleGroups, model.rootUri, viewMode),
    // dataRevision is the recompute signal when resources mutate inside groups.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleGroups, dataRevision, viewMode, model.rootUri],
  )
  snapshotRef.current = snapshot
  // Staging/unstaging can arrive as two snapshots — first the row leaves its
  // group, then it appears in the other one. Keep following the resource for a
  // short window while the cursor still sits on the recovery successor.
  const pendingFollowRef = useRef<{
    readonly resourceUri: string
    readonly focusId: string | null
    readonly expiresAt: number
  } | null>(null)
  // Startup restore can focus the tree while git has only delivered the group
  // rows. Hold the remembered file row until its snapshot arrives.
  const pendingRememberedFocusRef = useRef<{
    readonly path: string
    readonly seededId: string | null
    readonly expiresAt: number
  } | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const focusedBefore = treeModel.focused
    const previousSnapshot = prevSnapshotRef.current
    // Hand the cursor to the row that took the vanished row's place, then keep
    // it on the same resource when only the group (and thus the id) changed.
    treeModel.refreshWithFocusRecovery()

    const pendingRemembered = pendingRememberedFocusRef.current
    if (pendingRemembered !== null) {
      const tree = treeRef.current
      const stillFocused =
        tree !== null && (document.activeElement === tree || tree.contains(document.activeElement))
      const userMovedSelection =
        pendingRemembered.seededId === null
          ? treeModel.focused !== null
          : treeModel.focused !== pendingRemembered.seededId
      if (!stillFocused || userMovedSelection) {
        pendingRememberedFocusRef.current = null
      } else {
        const visible = treeModel.getVisibleNodes()
        const rememberedNode = findFileNode(snapshot, pendingRemembered.path)
        const rememberedVisible =
          rememberedNode !== undefined && visible.some((node) => node.id === rememberedNode.id)
            ? rememberedNode
            : undefined
        if (rememberedVisible !== undefined) {
          pendingRememberedFocusRef.current = null
          treeModel.setSelection([rememberedVisible.id], rememberedVisible.id, { reveal: true })
          prevSnapshotRef.current = snapshot
          return
        }
        // The remembered row may be hidden by a collapsed group or gone; stop
        // waiting once the snapshot resolves it or the short restore window ends.
        if (rememberedNode !== undefined || Date.now() > pendingRemembered.expiresAt) {
          pendingRememberedFocusRef.current = null
          const firstFile = visible.find((node) => node.element.kind === 'file')
          if (firstFile !== undefined) {
            treeModel.setSelection([firstFile.id], firstFile.id, { reveal: true })
            prevSnapshotRef.current = snapshot
            return
          }
        }
      }
    }

    const movedTo = (resourceUri: string): boolean => {
      const moved = treeModel
        .getVisibleNodes()
        .find(
          (node) =>
            node.element.kind === 'file' && node.element.resource.resourceUri === resourceUri,
        )
      if (!moved) return false
      treeModel.setSelection([moved.id], moved.id, { reveal: false })
      return true
    }

    const pending = pendingFollowRef.current
    if (pending !== null) {
      if (Date.now() > pending.expiresAt || treeModel.focused !== pending.focusId) {
        pendingFollowRef.current = null
      } else if (movedTo(pending.resourceUri)) {
        pendingFollowRef.current = null
        prevSnapshotRef.current = snapshot
        return
      }
    }

    if (focusedBefore !== null) {
      const visible = treeModel.getVisibleNodes()
      if (!visible.some((node) => node.id === focusedBefore)) {
        const resourceUri = findScmFileResource(previousSnapshot, focusedBefore)
        if (resourceUri !== undefined && !movedTo(resourceUri)) {
          pendingFollowRef.current = {
            resourceUri,
            focusId: treeModel.focused,
            expiresAt: Date.now() + 2000,
          }
        }
      }
    }
    prevSnapshotRef.current = snapshot
  }, [snapshot, treeModel])

  const inputRef = useRef<HTMLTextAreaElement>(null)
  // The focus target follows the region the user last focused in this repo. The
  // memory is module-level so it survives a ScmProviderView unmount. A pending
  // reveal request wins: an explicit reveal (even one issued before this
  // instance mounted) should land on the tree, and the AI bridge's focusInput
  // should land on the commit box before the effect consumes it.
  // Only one provider is mounted at a time, so it always owns the view's focus.
  useViewFocusable(
    focusStateReady ? 'workbench.view.scm.main' : undefined,
    useCallback(() => {
      const request = scmViewState.getRevealRequest()
      if (request !== null && request.tick > getHandledScmRevealTick()) {
        if (request.focusInput === true) return inputRef.current ?? treeRef.current
        if (
          request.fsPath !== null &&
          findFileNode(snapshotRef.current, request.fsPath) !== undefined
        ) {
          return treeRef.current
        }
      }
      return getScmFocusRegion(repoKey) === 'tree'
        ? treeRef.current
        : (inputRef.current ?? treeRef.current)
    }, [repoKey]),
  )

  // Remember the file row holding the cursor so a remount (fresh TreeModel) can
  // restore it. Resource URI is the stable identity: the node id embeds the
  // group and changes when staging moves a file between groups.
  useEffect(() => {
    const d = treeModel.onDidChangeSelection(() => {
      const focusedId = treeModel.focused
      if (!focusedId) return
      const node = treeModel.getVisibleNodes().find((n) => n.id === focusedId)
      if (node?.element.kind === 'file') {
        rememberFocusedPath(node.element.resource.resourceUri)
      }
    })
    return () => d.dispose()
  }, [treeModel, rememberFocusedPath])

  // Land on the remembered file (only when still visible), else the first file
  // row, else the first visible row. Never consults the reveal request: the
  // reveal effect owns explicit targets, so this seeding cannot override them.
  const onTreeFocus = useCallback(
    (source: ITreeFocusSource) => {
      rememberRegion('tree')
      // Pointer focus is the mousedown of a row click; seeding here would set a
      // cursor first and Ctrl-click would then toggle that seeded row instead.
      if (source === 'pointer') {
        pendingRememberedFocusRef.current = null
        return
      }
      const visible = treeModel.getVisibleNodes()
      const focusedId = treeModel.focused
      if (focusedId !== null && visible.some((n) => n.id === focusedId)) return

      const remembered = getScmFocusedPath(repoKey)
      const rememberedNode =
        remembered !== undefined ? findFileNode(snapshotRef.current, remembered) : undefined
      const rememberedId = rememberedNode?.id
      const rememberedVisible =
        rememberedId !== undefined && visible.some((n) => n.id === rememberedId)
      const firstFileId = visible.find((n) => n.element.kind === 'file')?.id
      let targetId = rememberedVisible ? rememberedId : undefined
      if (targetId === undefined) targetId = firstFileId
      targetId ??= visible[0]?.id
      if (targetId !== undefined) seedTreeFocusCursor(treeModel, targetId, source)
      pendingRememberedFocusRef.current =
        remembered !== undefined &&
        !rememberedVisible &&
        rememberedNode === undefined &&
        firstFileId === undefined
          ? { path: remembered, seededId: targetId ?? null, expiresAt: Date.now() + 2000 }
          : null
    },
    [repoKey, rememberRegion, treeModel],
  )

  // Reveal the file requested by the show-SCM command: select + scroll its row,
  // then pull focus to the tree. `snapshot` is a dependency so a request issued
  // before the tree is built retries once the data lands. The handled tick is
  // module-level so a remount does not replay an already-consumed request; the
  // per-model guard still lets it replay after StrictMode rebuilt the model.
  const revealRequest = useObservable(scmViewState.revealRequest)
  const appliedRevealRef = useRef<{ tick: number; model: TreeModel<ScmNode> } | null>(null)
  useEffect(() => {
    if (!revealRequest) return
    const applied = appliedRevealRef.current
    if (applied?.tick === revealRequest.tick && applied.model === treeModel) return
    if (applied === null && revealRequest.tick <= getHandledScmRevealTick()) return
    if (revealRequest.fsPath === null) {
      markScmRevealHandled(revealRequest.tick)
      appliedRevealRef.current = { tick: revealRequest.tick, model: treeModel }
      // No file to reveal: keep the remembered region. Only the AI bridge
      // explicitly asks for the commit box.
      if (revealRequest.focusInput === true) rememberRegion('input')
      return
    }
    const node = findFileNode(snapshotRef.current, revealRequest.fsPath)
    if (!node) return // snapshot not ready yet — retry when it next changes
    markScmRevealHandled(revealRequest.tick)
    appliedRevealRef.current = { tick: revealRequest.tick, model: treeModel }
    rememberRegion('tree')
    rememberFocusedPath(node.resource.resourceUri)
    void treeModel.reveal(node).then(() => treeRef.current?.focus({ preventScroll: true }))
  }, [revealRequest, snapshot, treeModel, rememberRegion, rememberFocusedPath])

  // Persist the commit message per repository so it survives a window reload.
  const inputStorageKey = `scm/input/${model.rootUri ?? model.id}`
  const restoredRef = useRef(false)
  useEffect(() => {
    if (restoredRef.current) return
    restoredRef.current = true
    void storage.get<string>(inputStorageKey, StorageScope.WORKSPACE).then((stored) => {
      if (stored && !model.inputValue.get()) scm.changeInputBoxValue(model.handle, stored)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    const id = setTimeout(() => {
      void storage.set(inputStorageKey, inputValue, StorageScope.WORKSPACE)
    }, 300)
    return () => clearTimeout(id)
  }, [inputValue, inputStorageKey, storage])

  const runCommand = (command: ICommandDto | string): void => {
    const id = typeof command === 'string' ? command : command.command
    setIsCommitting(true)
    commandService
      .executeCommand(id, { rootUri: model.rootUri, sourceControlId: model.id })
      .finally(() => {
        setIsCommitting(false)
      })
  }

  // The commit bar is fully provider-driven (no SCM-specific knowledge here):
  //  - `acceptActions` with >1 entries → a split button (primary + dropdown),
  //    with the last-picked entry remembered as the sticky default.
  //  - otherwise a single button from `acceptCommand`.
  //  - neither → the bar is hidden.
  const commitActions = acceptActions ?? []
  const hasMultiActions = commitActions.length > 1
  const stickyCommit = commitActions.find((a) => a.command === stickyCommitId) ?? commitActions[0]
  const primaryCommitAction = useMemo<PrimaryCommitAction | undefined>(() => {
    if (hasMultiActions && stickyCommit) {
      return {
        label: stickyCommit.title,
        command: stickyCommit.command,
        disabled: stickyCommit.disabled === true,
      }
    }
    if (!acceptCommand) return undefined
    return {
      label: acceptCommand.title,
      command: acceptCommand.command,
      disabled: acceptCommand.disabled === true,
    }
  }, [acceptCommand, hasMultiActions, stickyCommit])
  const showCommitMenuButton = hasMultiActions

  const collapseAll = (): void => {
    const folderIds = snapshotRef.current.collapsibleIds.filter((id) => id.startsWith('folder:'))
    treeModel.setExpansion(folderIds.map((id) => [id, false] as const))
  }

  // Selected file URIs, read lazily at dragstart so a multi-selection drags all
  // of them. Stable identity (treeModel never changes) keeps ScmFileRow memoized.
  const getSelectedUris = useCallback((): string[] => {
    const ids = new Set(treeModel.selection)
    const out: string[] = []
    for (const children of snapshotRef.current.childrenMap.values()) {
      for (const n of children) {
        if (n.kind === 'file' && ids.has(n.id)) {
          out.push(fsPathToWorkspaceUri(n.resource.resourceUri, authority).toString())
        }
      }
    }
    return out
  }, [treeModel, authority])

  // Selected file rows as command payloads (path + owning group), read lazily so a
  // multi-selection inline action can act on every selected row. Stable identity
  // keeps ScmFileRow memoized.
  const getSelectedResources = useCallback((): ScmResourceArg[] => {
    const ids = new Set(treeModel.selection)
    const out: ScmResourceArg[] = []
    for (const children of snapshotRef.current.childrenMap.values()) {
      for (const n of children) {
        if (n.kind === 'file' && ids.has(n.id)) out.push(fileNodeToArg(n))
      }
    }
    return out
  }, [treeModel])

  // Every file row beneath a folder node (recursively). Drives folder-scoped
  // commands and folder drags, reusing the same command payload shape as a
  // multi-selection so the extension needs no folder-specific handling. Stable
  // identity keeps ScmFolderRow memoized.
  const getFolderFileResources = useCallback(
    (folder: Extract<ScmNode, { kind: 'folder' }>): ScmResourceArg[] => {
      const out: ScmResourceArg[] = []
      const walk = (id: string): void => {
        for (const child of snapshotRef.current.childrenMap.get(id) ?? []) {
          if (child.kind === 'file') out.push(fileNodeToArg(child))
          else if (child.kind === 'folder') walk(child.id)
        }
      }
      walk(folder.id)
      return out
    },
    [],
  )

  const renderRow = (ctx: ITreeRowRenderContext<ScmNode>) => {
    const n = ctx.node.element
    const shared = {
      model: treeModel,
      indentPadding: ctx.indentPadding,
      isSelected: ctx.isSelected,
      isFocused: ctx.isFocused,
      expanded: ctx.node.expanded,
      hasChildren: ctx.node.hasChildren,
      showContextMenu,
      ...(ctx.style !== undefined ? { rowStyle: ctx.style } : {}),
    }
    if (n.kind === 'group')
      return (
        <ScmGroupRow
          key={n.id}
          {...shared}
          node={n}
          providerId={model.id}
          rootUri={model.rootUri}
          revision={revision}
        />
      )
    if (n.kind === 'folder')
      return (
        <ScmFolderRow
          key={n.id}
          {...shared}
          node={n}
          providerId={model.id}
          rootUri={model.rootUri}
          revision={revision}
          getFolderFileResources={getFolderFileResources}
        />
      )
    return (
      <ScmFileRow
        key={n.id}
        {...shared}
        node={n}
        providerId={model.id}
        revision={revision}
        getSelectedUris={getSelectedUris}
        getSelectedResources={getSelectedResources}
      />
    )
  }

  // Collapse-all is driven from the title toolbar via a shared signal counter;
  // each increment (ignoring the initial value) collapses every folder.
  const collapseSignal = useObservable(scmViewState.collapseAllSignal)
  const seenSignalRef = useRef(collapseSignal)
  useEffect(() => {
    if (collapseSignal === seenSignalRef.current) return
    seenSignalRef.current = collapseSignal
    collapseAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapseSignal])

  const openCommitMenu = (e: ReactMouseEvent): void => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setCommitMenu({ x: rect.right - 200, y: rect.bottom + 2 })
  }

  const inputScope = useMemo(() => ({ scmProvider: model.id }), [model.id])
  const inputBoxActions = useMemo(
    () => menuActions(MenuId.ScmInputBox, inputScope, 'inline'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inputScope, revision],
  )

  const commitRows = useMemo<OverflowRow[]>(
    () =>
      commitActions.map((a) => ({
        kind: 'item',
        id: a.command,
        label: a.title,
        ...(a.icon !== undefined ? { icon: a.icon } : {}),
        run: () => {
          setStickyCommitId(a.command)
          void storage.set(COMMIT_ACTION_STORAGE_KEY, a.command, StorageScope.GLOBAL)
          runCommand(a.command)
        },
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storage, commitActions],
  )

  const runBaselineCommand = (command: string): void => {
    void commandService
      .executeCommand(command, { rootUri: model.rootUri, sourceControlId: model.id })
      .catch(() => undefined)
  }

  return (
    <section className={styles['provider']}>
      {baseline ? (
        <div className={styles['baselineBanner']} data-testid="scm-baseline-banner">
          <div className={styles['baselineBannerText']}>
            <div className={styles['baselineBannerTitle']} title={baseline.subject}>
              {localize('scm.baseline.label', 'Baseline: {ref} {subject}', {
                ref: baseline.shortHash,
                subject: baseline.subject,
              })}
            </div>
            <div className={styles['baselineBannerHint']}>
              {localize(
                'scm.baseline.readonlyHint',
                'Read-only comparison. Clear the baseline to stage or commit.',
              )}
            </div>
          </div>
          <div className={styles['baselineBannerActions']}>
            {CommandsRegistry.getCommand(`${model.id}.pickBaseline`) !== undefined && (
              <button
                type="button"
                className={styles['baselineBannerButton']}
                onClick={() => runBaselineCommand(`${model.id}.pickBaseline`)}
              >
                {localize('scm.baseline.switch', 'Switch')}
              </button>
            )}
            {CommandsRegistry.getCommand(`${model.id}.clearBaseline`) !== undefined && (
              <button
                type="button"
                className={styles['baselineBannerButton']}
                onClick={() => runBaselineCommand(`${model.id}.clearBaseline`)}
              >
                {localize('scm.baseline.clear', 'Clear')}
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div
            className={`${styles['commitInputWrapper']} ${isGenerating ? styles['generating'] : ''}`}
          >
            <textarea
              ref={inputRef}
              className={styles['commitInput']}
              value={inputValue}
              placeholder={placeholder}
              rows={1}
              spellCheck={false}
              onChange={(e) => scm.changeInputBoxValue(model.handle, e.target.value)}
              onFocus={() => rememberRegion('input')}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && acceptCommand) {
                  e.preventDefault()
                  if (primaryCommitAction && !primaryCommitAction.disabled && !isCommitting) {
                    runCommand(primaryCommitAction.command)
                  }
                }
                if (e.key === 'Tab' && !e.shiftKey) {
                  e.preventDefault()
                  // onTreeFocus seeds the cursor (remembered file / first file row).
                  treeRef.current?.focus({ preventScroll: true })
                }
              }}
            />
            {inputBoxActions.length > 0 && (
              <span className={styles['inputBoxActions']}>
                {inputBoxActions.map((a) => (
                  <ActionButton
                    key={a.id}
                    action={a}
                    onRun={(e) => {
                      e.preventDefault()
                      setIsGenerating(true)
                      void commandService
                        .executeCommand(a.command, {
                          rootUri: model.rootUri,
                          sourceControlId: model.id,
                        })
                        .finally(() => {
                          setIsGenerating(false)
                        })
                    }}
                  />
                ))}
              </span>
            )}
          </div>
          {primaryCommitAction && (
            <div className={styles['commitBar']}>
              <button
                type="button"
                className={`${styles['commitButton']} ${
                  showCommitMenuButton ? '' : styles['commitButtonOnly']
                } ${isCommitting ? styles['committing'] : ''}`}
                disabled={primaryCommitAction.disabled || isCommitting}
                onClick={() => runCommand(primaryCommitAction.command)}
              >
                <span className={styles['commitButtonLabel']}>{primaryCommitAction.label}</span>
              </button>
              {showCommitMenuButton && (
                <button
                  type="button"
                  className={styles['commitDropdown']}
                  data-tooltip={localize('scm.commitActions', 'Commit actions...')}
                  disabled={isCommitting}
                  onClick={openCommitMenu}
                >
                  <ChevronDown size={12} strokeWidth={1.75} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </>
      )}

      <Tree<ScmNode>
        model={treeModel}
        className={styles['tree'] ?? ''}
        rootRef={treeRef}
        scrollStateKey={`scm:${model.id}`}
        vimSurfaceId="scm"
        scrollStatePersister={scrollPersister}
        indentBase={0}
        modifierActivation
        onFocus={onTreeFocus}
        renderRow={renderRow}
        renderStickyRow={(ctx) => (
          <ScmStickyRow node={ctx.node.element} indentPadding={ctx.indentPadding} />
        )}
        onActivate={(node, opts) => {
          const n = node.element
          if (n.kind !== 'file' || !n.resource.command) return
          if (opts.preview) {
            // Space previews the change without stealing focus from the list.
            openScmResource(commandService, n.resource, { preserveFocus: true })
            return
          }
          const target = resolveOpenTarget(opts.modifiers)
          if (target !== 'default') {
            openScmResource(commandService, n.resource, { pinned: true, openTarget: target })
            return
          }
          openScmResource(commandService, n.resource)
        }}
      />

      {commitMenu && (
        <TitleOverflowMenu
          anchor={commitMenu}
          rows={commitRows}
          onClose={() => setCommitMenu(null)}
        />
      )}
      {ctxMenu && <ScmContextMenu state={ctxMenu} onClose={() => setCtxMenu(null)} />}
    </section>
  )
}

export function ScmView() {
  const scm = useService(IScmService)
  const storage = useService(IStorageService)
  const sourceControls = useObservable(scm.sourceControls)
  const revision = useMenuRevision()

  // ScmView owns the IStorageService dependency, so it loads the persisted view
  // mode into the shared store on mount and writes it back on change. The title
  // toolbar flips the mode through `scmViewState`; the body just reads it.
  const restoredRef = useRef(false)
  useEffect(() => {
    let active = true
    void storage.get<ViewMode>(VIEW_MODE_STORAGE_KEY, StorageScope.GLOBAL).then((stored) => {
      if (active && (stored === 'list' || stored === 'tree')) scmViewState.setViewMode(stored)
      if (active) restoredRef.current = true
    })
    return () => {
      active = false
    }
  }, [storage])

  const viewMode = useObservable(scmViewState.viewMode)
  useEffect(() => {
    if (!restoredRef.current) return
    void storage.set(VIEW_MODE_STORAGE_KEY, viewMode, StorageScope.GLOBAL)
  }, [viewMode, storage])

  // The selected repo is consumed here but hydrated + persisted at the
  // workbench level (ScmSelectedRepoContribution) so arbitration works even
  // when this view never mounts.
  const selectedRootUri = useObservable(scmViewState.selectedRepo)

  const selected = sourceControls.find((sc) => sc.rootUri === selectedRootUri) ?? sourceControls[0]

  // Gate the provider view on its persisted tree state having been prefetched:
  // the TreeModel seeds folding synchronously in its create callback, so the
  // restored state must already be in the module cache — otherwise the first
  // paint flashes default-expanded before a late restore collapses rows again.
  // The tick only re-renders once the async prefetch lands; the readiness check
  // itself reads the cache synchronously during render.
  const selectedRepoKey = selected ? (selected.rootUri ?? selected.id) : undefined
  const [, setPrefetchTick] = useState(0)
  useEffect(() => {
    if (selectedRepoKey === undefined || peekCollapsedIds(selectedRepoKey) !== undefined) return
    let active = true
    void prefetchScmTreeState(storage, selectedRepoKey).then(() => {
      if (active) setPrefetchTick((v) => v + 1)
    })
    return () => {
      active = false
    }
  }, [storage, selectedRepoKey])
  const treeStateReady =
    selectedRepoKey !== undefined && peekCollapsedIds(selectedRepoKey) !== undefined

  return (
    <div className={styles['scmView']} tabIndex={-1}>
      {!selected ? (
        <div className={styles['empty']}>
          {localize('scm.empty', 'No source control providers registered.')}
        </div>
      ) : !treeStateReady ? (
        <div className={styles['empty']} />
      ) : (
        <ScmProviderView key={selected.handle} model={selected} revision={revision} />
      )}
    </div>
  )
}
