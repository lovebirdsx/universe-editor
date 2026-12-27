/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ExplorerTreeNode — single flat row. Selection / focus / active-editor flags
 *  arrive as props so React.memo can skip rows whose visible state didn't
 *  actually change. The parent (ExplorerView) is responsible for the flat
 *  visible-rows enumeration; this component never recurses into children.
 *--------------------------------------------------------------------------------------------*/

import {
  Fragment,
  memo,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { localize, type URI } from '@universe-editor/platform'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useDragHandle, useDropTarget, selectionDragUris } from '@universe-editor/workbench-ui'
import type {
  ExplorerTreeService,
  IExplorerResourceOperation,
} from '../../services/explorer/ExplorerTreeService.js'
import { FileIcon } from '../files/fileIconTheme.js'
import { ResourcePreviewButton } from '../files/ResourcePreviewButton.js'
import { resolvePointerOpenTarget, type OpenModifiers } from '../../services/editor/openTarget.js'
import styles from './ExplorerView.module.css'

const SYMLINK_LABEL = localize('explorer.symbolicLink', 'Symbolic Link')

interface Props {
  readonly resource: URI
  readonly name: string
  readonly isDirectory: boolean
  readonly isSymbolicLink?: boolean
  readonly expanded: boolean
  readonly indentPadding: number
  readonly isSelected: boolean
  readonly isFocused: boolean
  readonly isActiveEditor: boolean
  readonly isCut: boolean
  /** Topmost dir of the compact chain — drag source when set. */
  readonly compactRoot?: URI
  readonly tree: ExplorerTreeService
  readonly onOpenFile: (
    resource: URI,
    options?: { preview?: boolean; modifiers?: OpenModifiers },
  ) => void
  readonly onContextMenu: (
    e: ReactMouseEvent,
    target: { resource: URI; isDirectory: boolean } | null,
  ) => void
  /** Invoked when OS-external / cross-panel resources are dropped onto a directory row. */
  readonly onDropResources?: (destDir: URI, e: ReactDragEvent) => void
  /** Invoked when Explorer-internal resources are dropped onto a directory row. */
  readonly onMoveResources?: (
    resources: readonly IExplorerResourceOperation[],
    destDir: URI,
  ) => void
  /** Git status colour for the name; letter shown as a trailing badge. */
  readonly decoColor?: string
  readonly decoLetter?: string
  readonly decoStrike?: boolean
  readonly decoTooltip?: string
  /** Server-side condition as grey text after the name (e.g. ↓ / ✎). */
  readonly decoDescription?: string
  readonly decoDescriptionTooltip?: string
  readonly style?: CSSProperties
}

function ExplorerTreeNodeImpl({
  resource,
  name,
  isDirectory,
  isSymbolicLink,
  expanded,
  indentPadding,
  isSelected,
  isFocused,
  isActiveEditor,
  isCut,
  compactRoot,
  tree,
  onOpenFile,
  onContextMenu,
  onDropResources,
  onMoveResources,
  decoColor,
  decoLetter,
  decoStrike,
  decoTooltip,
  decoDescription,
  decoDescriptionTooltip,
  style,
}: Props) {
  const indent = { paddingLeft: `${indentPadding}px` }
  const key = resource.toString()
  const className = [
    styles['row'],
    isActiveEditor && styles['active'],
    isSelected && styles['selected'],
    isFocused && styles['focused'],
    isCut && styles['cut'],
  ]
    .filter(Boolean)
    .join(' ')

  // For a compact folder ("a/b/c") each path segment maps to its own directory
  // URI. Hovering / right-clicking / dropping onto a segment must target THAT
  // directory, mirroring VSCode's compact-folder behaviour.
  const segments = useMemo(() => {
    if (!compactRoot) return null
    const names = name.split('/')
    if (names.length < 2) return null
    const uris: URI[] = [compactRoot]
    for (let i = 1; i < names.length; i++) {
      const prev = uris[i - 1]!
      uris.push(prev.with({ path: `${prev.path}/${names[i]}` }))
    }
    return names.map((segName, i) => ({ name: segName, uri: uris[i]! }))
  }, [compactRoot, name])

  const [activeSeg, setActiveSeg] = useState<number | null>(null)
  // Drop destination for this row: the compact segment under the drag cursor,
  // defaulting to the leaf (= `resource`) when no segment is hovered.
  const dropDirRef = useRef<URI>(resource)

  const onClick = (e: ReactMouseEvent) => {
    if (!isDirectory && resolvePointerOpenTarget(e)) {
      onOpenFile(resource, { preview: false, modifiers: { altKey: true } })
      return
    }
    if (e.shiftKey) {
      tree.extendSelectionTo(resource)
      return
    }
    if (e.ctrlKey || e.metaKey) {
      tree.toggleInSelection(resource)
      return
    }
    tree.setSelection([resource], resource)
    if (isDirectory) {
      void tree.toggle(resource)
    } else {
      onOpenFile(resource, { preview: true })
    }
  }

  const onDoubleClick = (e: ReactMouseEvent) => {
    if (e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return
    if (!isDirectory) onOpenFile(resource, { preview: false })
  }

  // Right-click selects the clicked row (VSCode parity) so the context menu acts
  // on it. A right-click inside the current selection keeps the whole selection;
  // one outside it selects just that row.
  const handleContextMenu = (
    e: ReactMouseEvent,
    target: { resource: URI; isDirectory: boolean },
  ) => {
    if (!tree.isSelected(target.resource)) {
      tree.setSelection([target.resource], target.resource)
    }
    onContextMenu(e, target)
  }

  const { dragHandleProps } = useDragHandle<{ resource: URI; isDirectory: boolean }>(
    {
      resource: compactRoot ?? resource,
      isDirectory,
    },
    {
      uriList: () =>
        selectionDragUris(
          (compactRoot ?? resource).toString(),
          tree.selection.map((u) => u.toString()),
        ),
    },
  )

  const { dropTargetProps } = useDropTarget<{ resource: URI; isDirectory: boolean }>(
    (payload, e) => {
      if (!isDirectory) return
      const destDir = dropDirRef.current
      if (payload) {
        onMoveResources?.(tree.getContextResourceOperations(payload.resource), destDir)
        return
      }
      onDropResources?.(destDir, e)
    },
  )

  const labelStyle: CSSProperties | undefined =
    decoColor !== undefined || decoStrike
      ? {
          ...(decoColor !== undefined ? { color: decoColor } : {}),
          ...(decoStrike ? { textDecoration: 'line-through' } : {}),
        }
      : undefined

  // Hover tooltip: full path first (VSCode parity), then the SCM decoration
  // tooltip, then the server-side condition — both can apply to one row (a file
  // I checked out that is also behind).
  const fullPathTooltip = (uri: URI): string =>
    [uri.fsPath, decoTooltip, decoDescriptionTooltip].filter(Boolean).join(' • ')

  return (
    <div
      data-row-key={key}
      data-drag-source={(compactRoot ?? resource).toString()}
      role="treeitem"
      aria-expanded={isDirectory ? expanded : undefined}
      aria-selected={isSelected}
      aria-current={isActiveEditor ? 'page' : undefined}
      className={className}
      style={style ? { ...indent, ...style } : indent}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={(e) => handleContextMenu(e, { resource, isDirectory })}
      data-tooltip={fullPathTooltip(resource)}
      {...dragHandleProps}
      {...(isDirectory ? dropTargetProps : {})}
    >
      <span className={styles['chevron']} aria-hidden="true">
        {isDirectory &&
          (expanded ? (
            <ChevronDown size={16} strokeWidth={1.75} />
          ) : (
            <ChevronRight size={16} strokeWidth={1.75} />
          ))}
      </span>
      <span
        className={styles['icon']}
        aria-hidden="true"
        data-tooltip={isSymbolicLink ? SYMLINK_LABEL : undefined}
      >
        <FileIcon
          resource={resource}
          isDirectory={isDirectory}
          expanded={expanded}
          size={16}
          {...(isSymbolicLink ? { symbolicLink: true } : {})}
        />
      </span>
      {segments ? (
        <span className={styles['label']} style={labelStyle}>
          {segments.map((s, i) => (
            <Fragment key={i}>
              {i > 0 && (
                <span className={styles['segmentSep']} aria-hidden="true">
                  /
                </span>
              )}
              <span
                className={[styles['segment'], activeSeg === i && styles['segmentActive']]
                  .filter(Boolean)
                  .join(' ')}
                data-segment-uri={s.uri.toString()}
                {...(activeSeg === i ? { 'data-segment-active': 'true' } : {})}
                data-tooltip={fullPathTooltip(s.uri)}
                onMouseEnter={() => setActiveSeg(i)}
                onMouseLeave={() => setActiveSeg((cur) => (cur === i ? null : cur))}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  handleContextMenu(e, { resource: s.uri, isDirectory: true })
                }}
                onDragEnter={() => {
                  dropDirRef.current = s.uri
                  setActiveSeg(i)
                }}
                onDragOver={() => {
                  dropDirRef.current = s.uri
                }}
                onDragLeave={() => setActiveSeg((cur) => (cur === i ? null : cur))}
              >
                {s.name}
              </span>
            </Fragment>
          ))}
        </span>
      ) : (
        <span
          className={styles['label']}
          style={labelStyle}
          data-tooltip={fullPathTooltip(resource)}
        >
          {name}
        </span>
      )}
      {decoDescription && (
        <span className={styles['scmDescription']} aria-hidden="true">
          {decoDescription}
        </span>
      )}
      {decoLetter && (
        <span
          className={styles['scmBadge']}
          style={decoColor !== undefined ? { color: decoColor } : undefined}
          aria-hidden="true"
        >
          {decoLetter}
        </span>
      )}
      {!isDirectory && (
        <span className={styles['rowActions']}>
          <ResourcePreviewButton resource={resource} testId="explorer-open-preview" />
        </span>
      )}
    </div>
  )
}

export const ExplorerTreeNode = memo(ExplorerTreeNodeImpl)
