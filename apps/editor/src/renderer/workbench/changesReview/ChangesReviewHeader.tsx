/*---------------------------------------------------------------------------------------------
 *  ChangesReviewHeader — title/summary bar of a review tab: target, file count,
 *  aggregate +/- and the expand/collapse + refresh actions.
 *--------------------------------------------------------------------------------------------*/

import {
  ChevronsDownUp,
  ChevronsUpDown,
  FoldVertical,
  RefreshCw,
  UnfoldVertical,
} from 'lucide-react'
import { localize } from '@universe-editor/platform'
import { Spinner, cx } from '@universe-editor/workbench-ui'
import type { ReviewStats } from './reviewTypes.js'
import styles from './ChangesReview.module.css'

interface ChangesReviewHeaderProps {
  readonly title: string
  readonly subtitle: string
  readonly fileCount: number
  readonly stats: ReviewStats
  readonly pendingCount: number
  readonly expandAll: boolean
  readonly onToggleExpandAll: () => void
  readonly filesCollapsed: boolean
  readonly onToggleFilesCollapsed: () => void
  readonly refreshing: boolean
  readonly onRefresh: (() => void) | undefined
  readonly message: string | null
}

export function ChangesReviewHeader({
  title,
  subtitle,
  fileCount,
  stats,
  pendingCount,
  expandAll,
  onToggleExpandAll,
  filesCollapsed,
  onToggleFilesCollapsed,
  refreshing,
  onRefresh,
  message,
}: ChangesReviewHeaderProps) {
  return (
    <header className={styles.header} data-testid="changes-review-header">
      <div className={styles.headerMain}>
        <span className={styles.title}>{title}</span>
        <span className={styles.subtitle} data-tooltip={subtitle}>
          {subtitle}
        </span>
        <span className={styles.summary}>
          <span>{localize('changesReview.files', '{count} files', { count: fileCount })}</span>
          <span className={styles.additions}>+{stats.additions}</span>
          <span className={styles.deletions}>−{stats.deletions}</span>
          {pendingCount > 0 && (
            <span className={styles.pending}>
              {localize('changesReview.pending', '{count} computing…', { count: pendingCount })}
            </span>
          )}
        </span>
      </div>
      <div className={styles.headerActions}>
        {refreshing && <Spinner size={16} />}
        {onRefresh && (
          <button
            type="button"
            className={styles.headerButton}
            data-testid="changes-review-refresh"
            data-tooltip={localize('changesReview.refresh', 'Refresh')}
            aria-label={localize('changesReview.refresh', 'Refresh')}
            onClick={onRefresh}
          >
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={styles.headerButton}
          data-testid="changes-review-toggle-files"
          data-tooltip={
            filesCollapsed
              ? localize('changesReview.expandAllFiles', 'Expand all files')
              : localize('changesReview.collapseAllFiles', 'Collapse all files')
          }
          aria-label={
            filesCollapsed
              ? localize('changesReview.expandAllFiles', 'Expand all files')
              : localize('changesReview.collapseAllFiles', 'Collapse all files')
          }
          aria-pressed={filesCollapsed}
          onClick={onToggleFilesCollapsed}
        >
          {filesCollapsed ? (
            <ChevronsUpDown size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronsDownUp size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className={cx(styles.headerButton, expandAll && styles.headerButtonActive)}
          data-testid="changes-review-expand-all"
          data-tooltip={
            expandAll
              ? localize('changesReview.collapseAll', 'Collapse unchanged regions')
              : localize('changesReview.expandAll', 'Expand all unchanged regions')
          }
          aria-label={
            expandAll
              ? localize('changesReview.collapseAll', 'Collapse unchanged regions')
              : localize('changesReview.expandAll', 'Expand all unchanged regions')
          }
          aria-pressed={expandAll}
          onClick={onToggleExpandAll}
        >
          {expandAll ? (
            <FoldVertical size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <UnfoldVertical size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
      </div>
      {message !== null && (
        <div className={styles.headerMessage} role="status">
          {message}
        </div>
      )}
    </header>
  )
}
