/*---------------------------------------------------------------------------------------------
 *  ReviewFileBlock — one file's section in the multi-file review: a sticky-ish
 *  header (icon, path, status, aggregate +/-, open-single-diff) and the unified
 *  diff body with unchanged regions folded into expandable gaps.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import { cx } from '@universe-editor/workbench-ui'
import { FileIcon } from '../files/fileIconTheme.js'
import { MonacoLoader } from '../editor/monaco/MonacoLoader.js'
import {
  escapeHtmlText,
  languageIdOfPath,
  splitColorizedHtml,
  splitHighlightLines,
} from './syntaxHighlight.js'
import type {
  ReviewBadge,
  ReviewFile,
  ReviewLine,
  ReviewSegment,
  ReviewStatus,
} from './reviewTypes.js'
import styles from './ChangesReview.module.css'

const STATUS_LETTER: Record<ReviewStatus, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  conflicted: 'U',
  untracked: '?',
}

function badgeLabel(badge: ReviewBadge): string {
  switch (badge) {
    case 'inferred':
      return localize('changesReview.inferred', 'inferred')
    case 'degraded':
      return localize('changesReview.degraded', 'degraded')
    case 'baseline-unavailable':
      return localize('changesReview.noBaseline', 'no baseline')
  }
}

function basename(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index === -1 ? path : path.slice(index + 1)
}

function stateMessage(file: ReviewFile): string | undefined {
  switch (file.state) {
    case 'binary':
      return localize('changesReview.binary', 'Binary file — no text diff.')
    case 'too-large':
      return localize(
        'changesReview.tooLarge',
        'File is too large to diff here. Open the file diff instead.',
      )
    case 'error':
      return file.detail ?? localize('changesReview.error', 'Failed to read this file.')
    case 'unavailable':
      return file.detail ?? localize('changesReview.unavailable', 'Contents are not available.')
    case 'ready':
      return undefined
  }
}

function DiffLineRow({ line, html }: { line: ReviewLine; html: string | undefined }) {
  const className =
    line.kind === 'add'
      ? styles['lineAdd']
      : line.kind === 'del'
        ? styles['lineDel']
        : styles['lineCtx']
  const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
  const content =
    html !== undefined && html.length > 0
      ? html
      : line.text.length > 0
        ? escapeHtmlText(line.text)
        : ' '
  return (
    <div className={cx(styles['line'], className)}>
      <span className={styles['lineNo']}>{line.oldLine ?? ''}</span>
      <span className={styles['lineNo']}>{line.newLine ?? ''}</span>
      <span className={styles['lineSign']}>{sign}</span>
      <span
        className={styles['lineText']}
        // Monaco's colorizer escapes the source text, so its HTML is safe here.
        dangerouslySetInnerHTML={{ __html: content }}
      />
    </div>
  )
}

interface LineHighlights {
  readonly revision: number
  readonly baseline: readonly string[]
  readonly current: readonly string[]
}

/**
 * Colorize both sides once per revision. Deferred until the block is near the
 * viewport (a review mounts every file at once, and tokenizing all of them
 * back-to-back is one long main-thread task); plain text renders in the same
 * box in the meantime, so nothing reflows when the highlight lands.
 */
function useLineHighlights(file: ReviewFile, enabled: boolean): LineHighlights | null {
  const [highlights, setHighlights] = useState<LineHighlights | null>(null)
  const revision = file.revision
  const ready = enabled && file.state === 'ready' && file.diff !== undefined

  useEffect(() => {
    if (!ready) return
    let cancelled = false
    void (async () => {
      try {
        const monacoNs = await MonacoLoader.ensureInitialized()
        if (cancelled) return
        const languageId = languageIdOfPath(file.path, monacoNs)
        if (!languageId) return
        // Colorize the joined lines (one trailing newline would add a phantom
        // line to Monaco's output and desync the per-line split).
        const baselineLines = splitHighlightLines(file.baseline)
        const currentLines = splitHighlightLines(file.current)
        const [baselineHtml, currentHtml] = await Promise.all([
          monacoNs.editor.colorize(baselineLines.join('\n'), languageId, { tabSize: 2 }),
          monacoNs.editor.colorize(currentLines.join('\n'), languageId, { tabSize: 2 }),
        ])
        if (cancelled) return
        setHighlights({
          revision,
          baseline: splitColorizedHtml(baselineHtml, baselineLines),
          current: splitColorizedHtml(currentHtml, currentLines),
        })
      } catch {
        // Highlighting is best-effort: the block keeps its plain text.
      }
    })()
    return () => {
      cancelled = true
    }
    // Re-colorize only when the content behind the revision changes; a fresh
    // `file` object with the same revision (an SCM resource push) must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, revision, file.path, file.baseline, file.current])

  return highlights?.revision === revision ? highlights : null
}

const HIGHLIGHT_MARGIN = '600px 0px'

function lineHtml(line: ReviewLine, highlights: LineHighlights | null): string | undefined {
  if (!highlights) return undefined
  if (line.kind === 'del') {
    return line.oldLine === undefined ? undefined : highlights.baseline[line.oldLine - 1]
  }
  return line.newLine === undefined ? undefined : highlights.current[line.newLine - 1]
}

interface ReviewFileBlockProps {
  readonly file: ReviewFile
  readonly collapsed: boolean
  readonly onToggleCollapsed: () => void
  readonly expandedAll: boolean
  readonly expandedGapIds: ReadonlySet<string>
  readonly onToggleGap: (gapId: string) => void
  readonly onOpenDiff: (file: ReviewFile) => void
}

export function ReviewFileBlock({
  file,
  collapsed,
  onToggleCollapsed,
  expandedAll,
  expandedGapIds,
  onToggleGap,
  onOpenDiff,
}: ReviewFileBlockProps) {
  const [nearViewport, setNearViewport] = useState(false)
  const blockRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (nearViewport) return
    const el = blockRef.current
    const doc = el?.ownerDocument
    const view = doc?.defaultView ?? null
    const Observer = view?.IntersectionObserver
    // A realm without a laid-out viewport (happy-dom, an unshown window) ships
    // an observer that never reports; there is nothing to defer for.
    if (!el || !Observer || (doc?.documentElement?.clientHeight ?? 0) === 0) {
      setNearViewport(true)
      return
    }
    let disposed = false
    const observer = new Observer(
      (entries) => {
        if (disposed || !entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        setNearViewport(true)
      },
      { rootMargin: HIGHLIGHT_MARGIN },
    )
    observer.observe(el)
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [nearViewport])

  const highlights = useLineHighlights(file, nearViewport)

  const stats = file.diff?.stats
  const message = stateMessage(file)
  const unchanged = file.diff?.unchanged === true

  const body = useMemo(() => {
    if (message !== undefined) {
      return <div className={styles['fileNotice']}>{message}</div>
    }
    if (!file.diff) {
      return (
        <div className={styles['fileNotice']}>
          {localize('changesReview.computing', 'Computing diff…')}
        </div>
      )
    }
    if (unchanged) {
      return (
        <div className={styles['fileNotice']}>
          {localize('changesReview.noTextDiff', 'No text differences.')}
        </div>
      )
    }
    return (
      <div className={styles['diffBody']}>
        {file.diff.segments.map((segment, index) => (
          <SegmentRows
            key={segment.kind === 'gap' ? segment.id : `lines-${index}`}
            segment={segment}
            expanded={expandedAll || (segment.kind === 'gap' && expandedGapIds.has(segment.id))}
            onExpandGap={onToggleGap}
            highlights={highlights}
          />
        ))}
      </div>
    )
  }, [message, file.diff, unchanged, expandedAll, expandedGapIds, onToggleGap, highlights])

  return (
    <section className={styles['fileBlock']} data-testid="changes-review-file" ref={blockRef}>
      <header className={styles['fileHeader']}>
        <button
          type="button"
          className={styles['fileChevron']}
          aria-expanded={!collapsed}
          aria-label={
            collapsed
              ? localize('changesReview.expandFile', 'Expand file')
              : localize('changesReview.collapseFile', 'Collapse file')
          }
          onClick={onToggleCollapsed}
        >
          {collapsed ? (
            <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
        <FileIcon
          resource={file.uri}
          className={styles['fileIcon']}
          isDirectory={false}
          size={16}
        />
        <span className={styles['filePath']} data-tooltip={file.path}>
          <span className={styles['fileName']}>{basename(file.displayPath)}</span>
          {file.dir.length > 0 && <span className={styles['fileDir']}>{file.dir}</span>}
        </span>
        {file.badges.map((badge) => (
          <span key={badge} className={styles['badge']}>
            {badgeLabel(badge)}
          </span>
        ))}
        <span
          className={styles['statusLetter']}
          data-status={STATUS_LETTER[file.status]}
          data-tooltip={file.status}
        >
          {STATUS_LETTER[file.status]}
        </span>
        <span className={styles['fileStats']}>
          {stats !== undefined && (
            <>
              <span className={styles['additions']}>+{stats.additions}</span>
              <span className={styles['deletions']}>−{stats.deletions}</span>
            </>
          )}
        </span>
        <button
          type="button"
          className={styles['fileAction']}
          data-testid="changes-review-open-diff"
          data-tooltip={localize('changesReview.openFileDiff', 'Open file diff')}
          aria-label={localize('changesReview.openFileDiff', 'Open file diff')}
          // Binary / too-large open in the dedicated diff editor (the fallback the
          // notice points to); failed contents have nothing to diff.
          disabled={file.state === 'unavailable' || file.state === 'error'}
          onClick={() => onOpenDiff(file)}
        >
          <FileDiff size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </header>
      {!collapsed && body}
    </section>
  )
}

interface SegmentRowsProps {
  readonly segment: ReviewSegment
  readonly expanded: boolean
  readonly onExpandGap: (id: string) => void
  readonly highlights: LineHighlights | null
}

function SegmentRows({ segment, expanded, onExpandGap, highlights }: SegmentRowsProps) {
  if (segment.kind === 'lines' || expanded) {
    return (
      <>
        {segment.lines.map((line, index) => (
          <DiffLineRow
            key={`${line.oldLine ?? 'n'}-${line.newLine ?? 'n'}-${index}`}
            line={line}
            html={lineHtml(line, highlights)}
          />
        ))}
      </>
    )
  }
  return (
    <button
      type="button"
      className={styles['gapRow']}
      data-testid="changes-review-gap"
      aria-expanded={false}
      onClick={() => onExpandGap(segment.id)}
    >
      {localize('changesReview.expandLines', 'Expand {count} lines', {
        count: segment.hiddenCount,
      })}
    </button>
  )
}
