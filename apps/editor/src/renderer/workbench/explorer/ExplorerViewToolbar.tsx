import { useEffect, useRef, useState } from 'react'
import { ChevronsDownUp, FilePlus, FolderPlus, RefreshCw } from 'lucide-react'
import {
  ICommandService,
  INotificationService,
  localize,
  markAsSingleton,
  Severity,
} from '@universe-editor/platform'
import { Spinner } from '@universe-editor/workbench-ui'
import { useOptionalService, useService } from '../useService.js'
import { IExplorerTreeService } from '../../services/explorer/ExplorerTreeService.js'
import styles from './ExplorerViewToolbar.module.css'

export function ExplorerViewToolbar() {
  const tree = useService(IExplorerTreeService)
  const commandService = useService(ICommandService)
  const notification = useOptionalService(INotificationService)
  const [hasRoot, setHasRoot] = useState(() => tree.root !== null)
  const [refreshing, setRefreshing] = useState(false)
  const refreshingRef = useRef(false)

  useEffect(() => {
    const d = markAsSingleton(tree.onDidChangeStructure(() => setHasRoot(tree.root !== null)))
    return () => d.dispose()
  }, [tree])

  return (
    <>
      <button
        type="button"
        className={styles['toolbarBtn']}
        data-tooltip={localize('explorer.newFile', 'New File...')}
        data-tooltip-command="workbench.files.action.newFile"
        disabled={!hasRoot}
        onClick={() => void commandService.executeCommand('workbench.files.action.newFile')}
      >
        <FilePlus size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles['toolbarBtn']}
        data-tooltip={localize('explorer.newFolder', 'New Folder...')}
        data-tooltip-command="workbench.files.action.newFolder"
        disabled={!hasRoot}
        onClick={() => void commandService.executeCommand('workbench.files.action.newFolder')}
      >
        <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles['toolbarBtn']}
        data-tooltip={localize('explorer.refresh', 'Refresh Explorer')}
        disabled={!hasRoot || refreshing}
        aria-busy={refreshing ? true : undefined}
        onClick={() => {
          const root = tree.root
          if (!root || refreshingRef.current) return
          refreshingRef.current = true
          setRefreshing(true)
          // 递归重读：外部新增的嵌套目录（已展开子目录内）在监听漏报时也能刷新出来，保留展开状态。
          void tree
            .refresh(root, true)
            .catch((error: unknown) => {
              notification?.notify({
                severity: Severity.Error,
                message: localize('explorer.refreshFailed', 'Unable to refresh Explorer: {0}', {
                  0: error instanceof Error ? error.message : String(error),
                }),
              })
            })
            .finally(() => {
              refreshingRef.current = false
              setRefreshing(false)
            })
        }}
      >
        {refreshing ? (
          <Spinner size={12} />
        ) : (
          <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        className={styles['toolbarBtn']}
        data-tooltip={localize('explorer.collapseAll', 'Collapse All')}
        disabled={!hasRoot}
        onClick={() => tree.collapseAll()}
      >
        <ChevronsDownUp size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </>
  )
}
