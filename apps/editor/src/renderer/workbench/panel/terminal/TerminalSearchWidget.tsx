import { useEffect, useRef, useState } from 'react'
import { localize } from '@universe-editor/platform'
import styles from './TerminalSearchWidget.module.css'

export type TerminalSearchDirection = 'forward' | 'backward'

export interface TerminalSearchResults {
  readonly index: number
  readonly count: number
}

export interface TerminalSearchWidgetProps {
  readonly direction: TerminalSearchDirection
  readonly results: TerminalSearchResults | null
  /** Runs the live preview; returns whether the pattern matched anything. */
  readonly onQuery: (text: string) => 'match' | 'no-match' | 'empty'
  /** Enter: true closes the box, false keeps it open (empty pattern, no history). */
  readonly onSubmit: (text: string) => boolean
  readonly onCancel: () => void
}

/**
 * `/` / `?` box floating over the terminal. A real input keeps the native IME
 * working; while it holds focus the terminal surface reports a focused Vim text
 * input, so the dispatcher leaves every stroke to this box.
 */
export function TerminalSearchWidget({
  direction,
  results,
  onQuery,
  onSubmit,
  onCancel,
}: TerminalSearchWidgetProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)
  const [hint, setHint] = useState('')

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const query = (text: string): void => {
    const result = onQuery(text)
    setHint(result === 'no-match' ? localize('terminal.search.noMatch', 'No match') : '')
  }

  return (
    <div className={styles['widget']} role="search" data-testid="terminal-search">
      <span className={styles['prefix']} aria-hidden="true">
        {direction === 'forward' ? '/' : '?'}
      </span>
      <input
        ref={inputRef}
        className={styles['input']}
        type="text"
        spellCheck={false}
        autoComplete="off"
        aria-label={localize('terminal.search.ariaLabel', 'Search terminal')}
        onChange={(event) => {
          if (composingRef.current) return
          if ((event.nativeEvent as InputEvent).isComposing === true) return
          query(event.currentTarget.value)
        }}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false
          query(event.currentTarget.value)
        }}
        // Leaving the box (clicking the terminal / sidebar / a menu) must end the
        // search: otherwise `isSearchFocused` keeps making the dispatcher yield
        // while keys now land in xterm, typing straight into the shell.
        onBlur={() => onCancel()}
        onKeyDown={(event) => {
          // Let the IME commit/cancel the composition with Enter/Escape first.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            if (!onSubmit(event.currentTarget.value)) {
              setHint(localize('terminal.search.noPrevious', 'No previous search'))
            }
            return
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onCancel()
          }
        }}
      />
      {hint !== '' && (
        <span className={styles['hint']} role="status" aria-live="polite">
          {hint}
        </span>
      )}
      {results !== null && results.count > 0 && (
        <span className={styles['count']} aria-hidden="true">
          {Math.max(0, results.index) + 1}/{results.count}
        </span>
      )}
    </div>
  )
}
