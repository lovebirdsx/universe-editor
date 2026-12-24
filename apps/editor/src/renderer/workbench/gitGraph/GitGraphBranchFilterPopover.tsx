/*---------------------------------------------------------------------------------------------
 *  GitGraphBranchFilterPopover — multi-select branch filter for the Git Graph.
 *  Modeled on GitLens / VS Code Git Graph: search + presets + Local/Remote
 *  groups with checkbox rows. Selection state lives in the editor (persisted per
 *  repository); this is a controlled popover with outside-click / Esc dismissal.
 *
 *  Rows reflect the effective ref set (explicit selection + linked upstreams)
 *  while edits operate on the explicit set only: unchecking a local branch
 *  drops its linked upstream automatically, and a derived-upstream row stays
 *  read-only because the linked local branch keeps it selected.
 *--------------------------------------------------------------------------------------------*/

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { Check } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import type { GitGraphBranchDto } from '@universe-editor/extensions-common'
import {
  effectiveBranchRefs,
  headLocalBranch,
  normalizeBranchFilter,
} from '../../services/gitGraph/branchFilter.js'
import type { GitGraphBranchFilter } from '../../services/gitGraph/gitGraphViewState.js'
import styles from './GitGraphEditor.module.css'

export interface GitGraphBranchFilterPopoverProps {
  branches: readonly GitGraphBranchDto[]
  filter: GitGraphBranchFilter | null
  headName: string | null
  includeRemotes: boolean
  onChange: (next: GitGraphBranchFilter | null) => void
  onDismiss: () => void
}

function formatBranchDate(unixSeconds: number): string {
  if (!unixSeconds) return ''
  return new Date(unixSeconds * 1000).toLocaleDateString()
}

export function GitGraphBranchFilterPopover({
  branches,
  filter,
  headName,
  includeRemotes,
  onChange,
  onDismiss,
}: GitGraphBranchFilterPopoverProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [query, setQuery] = useState('')
  const [linkUpstream, setLinkUpstream] = useState(filter?.linkUpstream ?? true)
  const [activeRef, setActiveRef] = useState<string | null>(null)

  useEffect(() => {
    if (filter !== null) setLinkUpstream(filter.linkUpstream)
  }, [filter])

  useEffect(() => {
    const doc = containerRef.current?.ownerDocument
    if (!doc) return
    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onDismiss()
    }
    doc.addEventListener('keydown', handleKey)
    return () => doc.removeEventListener('keydown', handleKey)
  }, [onDismiss])

  const selected = useMemo(() => new Set(filter?.refs ?? []), [filter])
  const effectiveSelected = useMemo(
    () => new Set(effectiveBranchRefs(filter, branches, includeRemotes)),
    [filter, branches, includeRemotes],
  )

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matches = (b: GitGraphBranchDto): boolean => q === '' || b.name.toLowerCase().includes(q)
    return {
      local: branches.filter((b) => b.kind === 'local' && matches(b)),
      remote: branches.filter((b) => b.kind === 'remote' && matches(b)),
    }
  }, [branches, query])

  const emit = (refs: Iterable<string>, link = linkUpstream): void => {
    onChange(normalizeBranchFilter({ refs: [...refs], linkUpstream: link }, branches))
  }

  const toggleBranch = (branch: GitGraphBranchDto): void => {
    const refs = new Set(selected)
    if (refs.has(branch.fullName)) refs.delete(branch.fullName)
    else refs.add(branch.fullName)
    emit(refs)
  }

  const soloBranch = (branch: GitGraphBranchDto): void => {
    emit([branch.fullName])
  }

  const setGroup = (kind: 'local' | 'remote', on: boolean): void => {
    const refs = new Set(selected)
    for (const b of branches) {
      if (b.kind !== kind) continue
      if (on) refs.add(b.fullName)
      else refs.delete(b.fullName)
    }
    emit(refs)
  }

  const toggleLinkUpstream = (): void => {
    const next = !linkUpstream
    setLinkUpstream(next)
    if (selected.size > 0) emit(selected, next)
  }

  const currentBranch = headLocalBranch(branches, headName)
  const selectCurrentBranch = (): void => {
    if (currentBranch) soloBranch(currentBranch)
  }

  const visibleNames = useMemo(
    () => new Set([...groups.local, ...groups.remote].map((b) => b.fullName)),
    [groups],
  )
  const firstVisible = groups.local[0] ?? groups.remote[0]
  const tabStopRef =
    activeRef !== null && visibleNames.has(activeRef) ? activeRef : (firstVisible?.fullName ?? null)

  const handlePopoverKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
    const rows = Array.from(
      containerRef.current?.querySelectorAll<HTMLElement>('[data-branch-row="true"]') ?? [],
    )
    if (rows.length === 0) return
    e.preventDefault()
    if (e.key === 'Home') {
      rows[0]?.focus()
      return
    }
    if (e.key === 'End') {
      rows[rows.length - 1]?.focus()
      return
    }
    const active = containerRef.current?.ownerDocument.activeElement as HTMLElement | null
    const index = active ? rows.indexOf(active) : -1
    if (e.key === 'ArrowDown') {
      rows[index < 0 ? 0 : (index + 1) % rows.length]?.focus()
    } else {
      rows[index <= 0 ? rows.length - 1 : index - 1]?.focus()
    }
  }

  const renderGroup = (label: string, kind: 'local' | 'remote', items: GitGraphBranchDto[]) => (
    <div className={styles['branchFilterGroup']} data-testid={`gitGraph-branchFilter-${kind}`}>
      <div className={styles['branchFilterGroupHead']}>
        <span>{label}</span>
        <span className={styles['branchFilterGroupActions']}>
          <button type="button" onClick={() => setGroup(kind, true)}>
            {localize('gitGraph.branchFilter.selectAll', 'All')}
          </button>
          <button type="button" onClick={() => setGroup(kind, false)}>
            {localize('gitGraph.branchFilter.selectNone', 'None')}
          </button>
        </span>
      </div>
      <ul className={styles['branchFilterList']} role="menu">
        {items.map((branch) => {
          const explicit = selected.has(branch.fullName)
          const checked = effectiveSelected.has(branch.fullName)
          const derived = checked && !explicit
          return (
            <li
              key={branch.fullName}
              role="menuitemcheckbox"
              aria-checked={checked}
              aria-disabled={derived || undefined}
              tabIndex={branch.fullName === tabStopRef ? 0 : -1}
              className={`${styles['branchFilterRow']} ${derived ? styles['branchFilterRowDerived'] : ''}`}
              data-branch-row="true"
              data-derived={derived ? 'true' : undefined}
              data-tooltip={
                derived
                  ? localize(
                      'gitGraph.branchFilter.linkedUpstream',
                      'Included via a linked local branch',
                    )
                  : undefined
              }
              data-testid={`gitGraph-branchFilter-item-${branch.fullName}`}
              onFocus={() => setActiveRef(branch.fullName)}
              onClick={() => {
                if (!derived) toggleBranch(branch)
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return
                if (e.key !== ' ' && e.key !== 'Enter') return
                e.preventDefault()
                if (!derived) toggleBranch(branch)
              }}
            >
              <span className={styles['branchFilterCheck']} aria-hidden="true">
                {checked ? <Check size={13} strokeWidth={2} /> : null}
              </span>
              <span className={styles['branchFilterName']}>{branch.name}</span>
              {branch.isHead ? (
                <span className={styles['branchFilterHead']}>
                  {localize('gitGraph.branchFilter.head', 'HEAD')}
                </span>
              ) : null}
              <span className={styles['branchFilterDate']}>
                {formatBranchDate(branch.committerDate)}
              </span>
              <button
                type="button"
                className={styles['branchFilterOnly']}
                data-tooltip={localize('gitGraph.branchFilter.only', 'Show only this branch')}
                onClick={(e) => {
                  e.stopPropagation()
                  soloBranch(branch)
                }}
              >
                {localize('gitGraph.branchFilter.onlyShort', 'Only')}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )

  const empty = groups.local.length === 0 && groups.remote.length === 0

  return (
    <>
      <div className={styles['settingsBackdrop']} onClick={onDismiss} />
      <div
        ref={containerRef}
        className={styles['branchFilterPopover']}
        role="dialog"
        aria-label={localize('gitGraph.branchFilter.title', 'Filter branches')}
        data-testid="gitGraph-branchFilterPopover"
        onKeyDown={handlePopoverKeyDown}
      >
        <input
          className={styles['branchFilterSearch']}
          type="search"
          autoFocus
          placeholder={localize('gitGraph.branchFilter.search', 'Filter branches…')}
          aria-label={localize('gitGraph.branchFilter.search', 'Filter branches…')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className={styles['branchFilterPresets']}>
          <button
            type="button"
            data-testid="gitGraph-branchFilter-all"
            onClick={() => onChange(null)}
          >
            {localize('gitGraph.branchFilter.presetAll', 'All branches')}
          </button>
          <button
            type="button"
            disabled={currentBranch === undefined}
            data-testid="gitGraph-branchFilter-current"
            onClick={selectCurrentBranch}
          >
            {localize('gitGraph.branchFilter.presetCurrent', 'Current branch')}
          </button>
        </div>
        <div className={styles['branchFilterBody']}>
          {empty ? (
            <div className={styles['branchFilterEmpty']}>
              {localize('gitGraph.branchFilter.empty', 'No branches found.')}
            </div>
          ) : (
            <>
              {groups.local.length > 0 &&
                renderGroup(
                  localize('gitGraph.branchFilter.local', 'Local'),
                  'local',
                  groups.local,
                )}
              {groups.remote.length > 0 &&
                renderGroup(
                  localize('gitGraph.branchFilter.remote', 'Remote'),
                  'remote',
                  groups.remote,
                )}
            </>
          )}
        </div>
        <div className={styles['branchFilterFooter']}>
          <label className={styles['branchFilterLink']}>
            <input
              type="checkbox"
              checked={linkUpstream}
              onChange={toggleLinkUpstream}
              data-testid="gitGraph-branchFilter-linkUpstream"
            />
            <span>{localize('gitGraph.branchFilter.linkUpstream', 'Link upstream branches')}</span>
          </label>
          <span className={styles['branchFilterFooterActions']}>
            <button
              type="button"
              disabled={filter === null}
              data-testid="gitGraph-branchFilter-clear"
              onClick={() => onChange(null)}
            >
              {localize('gitGraph.branchFilter.clear', 'Clear')}
            </button>
            <button type="button" onClick={onDismiss}>
              {localize('common.done', 'Done')}
            </button>
          </span>
        </div>
      </div>
    </>
  )
}
