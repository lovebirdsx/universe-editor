import type { ReactNode } from 'react'
import { localize } from '@universe-editor/platform'
import { Spinner } from '../../atoms/Spinner.js'
import { cx } from '../../atoms/cx.js'
import styles from './PendingPlaceholders.module.css'

export interface LoadingPlaceholderProps {
  label?: string
  /** Inline form for list rows / headers rather than a full-pane placeholder. */
  inline?: boolean
  className?: string
  children?: ReactNode
}

export function LoadingPlaceholder({
  label,
  inline = false,
  className,
  children,
}: LoadingPlaceholderProps) {
  return (
    <div
      className={cx(styles['placeholder'], inline && styles['inline'], className)}
      role="status"
      aria-live="polite"
      data-testid="loading-placeholder"
    >
      <Spinner size={inline ? 12 : 16} />
      <span className={styles['label']}>{label ?? localize('common.loading', 'Loading')}</span>
      {children}
    </div>
  )
}

export interface ErrorPlaceholderProps {
  title: string
  detail?: string
  onRetry?: () => void
  retryLabel?: string
  className?: string
}

export function ErrorPlaceholder({
  title,
  detail,
  onRetry,
  retryLabel,
  className,
}: ErrorPlaceholderProps) {
  return (
    <div
      className={cx(styles['placeholder'], className)}
      role="alert"
      data-testid="error-placeholder"
    >
      <span className={styles['errorTitle']}>{title}</span>
      {detail ? <span className={styles['detail']}>{detail}</span> : null}
      {onRetry ? (
        <button
          type="button"
          className={styles['retry']}
          onClick={onRetry}
          data-testid="error-placeholder-retry"
        >
          {retryLabel ?? localize('common.retry', 'Retry')}
        </button>
      ) : null}
    </div>
  )
}

export interface SkeletonProps {
  rows?: number
  className?: string
}

export function Skeleton({ rows = 4, className }: SkeletonProps) {
  return (
    <div className={cx(styles['skeleton'], className)} aria-hidden="true" data-testid="skeleton">
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className={styles['skeletonRow']}
          style={{ width: `${index % 3 === 2 ? 55 : index % 2 === 1 ? 82 : 100}%` }}
        />
      ))}
    </div>
  )
}
