/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SearchView — workspace-wide find / replace panel hosted in the Search container.
 *
 *  Composes:
 *    • useSearchEngine  — search lifecycle (debounce / abort / stale / status bar)
 *    • useSearchActions — open match / replace operations
 *    • SearchInputBar   — query + options + filter form
 *    • SearchResultsTree — virtualised file/match tree
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IEditorService,
  IUriIdentityService,
  IWorkspaceService,
  localize,
  URI,
  type IEditorInput,
} from '@universe-editor/platform'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { UntitledEditorInput } from '../../services/editor/UntitledEditorInput.js'
import { IEditorViewTargetService } from '../../services/editor/EditorViewTargetService.js'
import { SearchInputBar } from './SearchInputBar.js'
import { SearchResultsTree, type SearchResultsTreeHandle } from './SearchResultsTree.js'
import { useSearchEngine, type ISearchQuery } from './useSearchEngine.js'
import { useSearchActions } from './useSearchActions.js'
import { searchViewState } from './searchViewState.js'
import { searchSession, clearSearchFocusMemory } from './searchSession.js'
import { useViewFocusable } from '../useViewFocusable.js'
import { useObservable, useService } from '../useService.js'
import styles from './SearchView.module.css'

function splitGlobs(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

export function SearchView() {
  const [pattern, setPattern] = useState(searchSession.pattern)
  const [replacePattern, setReplacePattern] = useState(searchSession.replacePattern)
  const [includesText, setIncludesText] = useState(searchSession.includesText)
  const [excludesText, setExcludesText] = useState(searchSession.excludesText)
  const [isRegex, setIsRegex] = useState(searchSession.isRegex)
  const [matchCase, setMatchCase] = useState(searchSession.matchCase)
  const [matchWholeWord, setMatchWholeWord] = useState(searchSession.matchWholeWord)
  const [replaceVisible, setReplaceVisible] = useState(searchSession.replaceVisible)
  const [filtersVisible, setFiltersVisible] = useState(searchSession.filtersVisible)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const treeRef = useRef<SearchResultsTreeHandle>(null)

  const useExcludeSettings = useObservable(searchViewState.useExcludeSettings)
  const history = useObservable(searchViewState.history)

  const query = useMemo<ISearchQuery>(
    () => ({
      pattern,
      isRegex,
      matchCase,
      matchWholeWord,
      includes: splitGlobs(includesText),
      excludes: splitGlobs(excludesText),
      useExcludeSettings,
    }),
    [pattern, isRegex, matchCase, matchWholeWord, includesText, excludesText, useExcludeSettings],
  )

  const { results, setResults, progress, isSearching, regexError, isStale, rerun, submit } =
    useSearchEngine(query, searchSession.results)
  const { onActivateMatch, onReplaceFile, onReplaceMatch, replaceAll, dismissMatch, dismissFile } =
    useSearchActions(results, setResults, replacePattern)

  const workspaceService = useService(IWorkspaceService)
  const rootUri = workspaceService.current?.folder ?? null

  const editorService = useService(IEditorService)
  const viewTarget = useService(IEditorViewTargetService)
  const uriIdentity = useService(IUriIdentityService)
  // Read latest results from a ref so the focusable getter can stay stable.
  const resultsRef = useRef(results)
  resultsRef.current = results
  // The remembered row is only replayed under the query it was captured in.
  const queryKey = useMemo(() => JSON.stringify(query), [query])
  const queryKeyRef = useRef(queryKey)
  queryKeyRef.current = queryKey

  // Focus the result file backing `input`, if present. Uses the *result's* URI
  // spelling for the node id (case/encoding can differ from the editor's).
  const focusEditorResult = useCallback(
    (input: IEditorInput | null | undefined): HTMLElement | null => {
      const resource =
        input instanceof FileEditorInput || input instanceof UntitledEditorInput
          ? input.resource
          : null
      if (!resource || resultsRef.current.length === 0) return null
      for (const fm of resultsRef.current) {
        const fileUri = URI.revive(fm.resource) as URI
        if (!uriIdentity.isEqual(fileUri, resource)) continue
        return treeRef.current?.focusResource(fileUri, null) ?? null
      }
      return null
    },
    [uriIdentity],
  )

  // Focus target for FindInFilesAction / Go Back: restore the last focused
  // result row, then the file opened in the last-used editor surface (the open
  // target — auxiliary windows are kept apart from the focused main window's
  // active editor), and only then the query input. Handing back the element
  // that actually got focus keeps FocusableRegistry from falling back to the
  // ViewBody wrapper and stealing focus from the tree again.
  useViewFocusable(
    'workbench.view.search.results',
    useCallback(() => {
      const tree = treeRef.current
      const memory = searchSession.lastFocusedResult
      if (tree && memory && memory.queryKey === queryKeyRef.current) {
        const focused = tree.focusNode(
          memory.nodeId,
          memory.kind === 'match' ? (memory.lineNumber ?? null) : null,
        )
        if (focused) return focused
        // Positional match ids drift across result refreshes; the file row is
        // the stable fallback.
        if (memory.resource) {
          const current = resultsRef.current
          for (const fm of current) {
            const fileUri = URI.revive(fm.resource) as URI
            if (!uriIdentity.isEqual(fileUri, memory.resource)) continue
            const fileFocused = tree.focusResource(fileUri, null)
            if (fileFocused) return fileFocused
            break
          }
        }
      }
      const fromTarget = focusEditorResult(viewTarget.targetEditor.get())
      if (fromTarget) return fromTarget
      // Compatibility fallback: layouts without an auxiliary window keep
      // activeEditor equal to the open target.
      const fromActive = focusEditorResult(editorService.activeEditor.get())
      if (fromActive) return fromActive
      return inputRef.current
    }, [editorService, focusEditorResult, uriIdentity, viewTarget]),
  )

  // A new query invalidates the remembered row (results are about to change).
  const seenQueryKey = useRef(queryKey)
  useEffect(() => {
    if (seenQueryKey.current === queryKey) return
    seenQueryKey.current = queryKey
    clearSearchFocusMemory()
  }, [queryKey])

  // Persist transient state so switching sidebars away and back restores it.
  useEffect(() => {
    searchSession.pattern = pattern
    searchSession.replacePattern = replacePattern
    searchSession.includesText = includesText
    searchSession.excludesText = excludesText
    searchSession.isRegex = isRegex
    searchSession.matchCase = matchCase
    searchSession.matchWholeWord = matchWholeWord
    searchSession.replaceVisible = replaceVisible
    searchSession.filtersVisible = filtersVisible
  }, [
    pattern,
    replacePattern,
    includesText,
    excludesText,
    isRegex,
    matchCase,
    matchWholeWord,
    replaceVisible,
    filtersVisible,
  ])
  useEffect(() => {
    searchSession.results = results
    searchSession.resultsWorkspaceKey = workspaceService.current?.folder.toString() ?? null
  }, [results, workspaceService])

  // Mirror result presence to the title toolbar; reset on unmount.
  useEffect(() => {
    searchViewState.setHasResults(results.length > 0)
  }, [results])
  useEffect(() => () => searchViewState.setHasResults(false), [])

  // Mirror query presence so Refresh/Clear stay usable with an empty result set.
  useEffect(() => {
    searchViewState.setHasQuery(pattern.length > 0)
  }, [pattern])
  useEffect(() => () => searchViewState.setHasQuery(false), [])

  // Toolbar "Clear Search Results": empty the query and drop results immediately.
  const clearSignal = useObservable(searchViewState.clearSignal)
  const seenClear = useRef(clearSignal)
  useEffect(() => {
    if (clearSignal === seenClear.current) return
    seenClear.current = clearSignal
    clearSearchFocusMemory()
    setPattern('')
    setReplacePattern('')
    setIncludesText('')
    setExcludesText('')
    setResults([])
  }, [clearSignal, setResults])

  // Toolbar "Refresh": re-run the current query.
  const refreshSignal = useObservable(searchViewState.refreshSignal)
  const seenRefresh = useRef(refreshSignal)
  useEffect(() => {
    if (refreshSignal === seenRefresh.current) return
    seenRefresh.current = refreshSignal
    rerun()
  }, [refreshSignal, rerun])

  // Seed from the active editor selection (set by FindInFilesAction). Consume on
  // mount and on every seed signal, since the view stays mounted across invocations.
  const seedSignal = useObservable(searchViewState.seedSignal)
  const consumeSeed = useCallback(() => {
    const seed = searchSession.seedPattern
    if (seed === undefined) return
    delete searchSession.seedPattern
    // FindInFiles focuses the view in the same turn; clear synchronously so the
    // previous query's remembered row cannot be replayed.
    clearSearchFocusMemory()
    setPattern(seed)
    searchViewState.addHistory(seed)
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])
  useEffect(() => {
    consumeSeed()
  }, [seedSignal, consumeSeed])

  // Prefilled "files to include" from FindInFolderAction. Same consume pattern as
  // the query seed; the filters section is forced open so the entry is visible.
  const seedIncludesSignal = useObservable(searchViewState.seedIncludesSignal)
  const consumeSeedIncludes = useCallback(() => {
    const seed = searchSession.seedIncludes
    if (seed === undefined) return
    delete searchSession.seedIncludes
    clearSearchFocusMemory()
    setIncludesText(seed)
    setFiltersVisible(true)
    inputRef.current?.focus()
  }, [])
  useEffect(() => {
    consumeSeedIncludes()
  }, [seedIncludesSignal, consumeSeedIncludes])

  const rerunSearch = useCallback(() => {
    rerun()
  }, [rerun])

  const totals = useMemo(
    () => ({
      files: results.length,
      matches: results.reduce(
        (n, fm) => n + fm.matches.reduce((m, mm) => m + mm.ranges.length, 0),
        0,
      ),
    }),
    [results],
  )

  return (
    <div className={styles['search']} data-testid="search-view">
      <SearchInputBar
        ref={inputRef}
        pattern={pattern}
        replacePattern={replacePattern}
        includes={includesText}
        excludes={excludesText}
        isRegex={isRegex}
        matchCase={matchCase}
        matchWholeWord={matchWholeWord}
        replaceVisible={replaceVisible}
        filtersVisible={filtersVisible}
        useExcludeSettings={useExcludeSettings}
        history={history}
        onPattern={setPattern}
        onReplace={setReplacePattern}
        onIncludes={setIncludesText}
        onExcludes={setExcludesText}
        onToggleRegex={() => setIsRegex((v) => !v)}
        onToggleCase={() => setMatchCase((v) => !v)}
        onToggleWord={() => setMatchWholeWord((v) => !v)}
        onToggleReplace={() => setReplaceVisible((v) => !v)}
        onToggleFilters={() => setFiltersVisible((v) => !v)}
        onToggleUseExclude={() => searchViewState.setUseExcludeSettings(!useExcludeSettings)}
        onSubmit={() => {
          searchViewState.addHistory(pattern)
          submit()
        }}
        onTabToResults={() => treeRef.current?.focusFirst()}
      />
      {regexError && <p className={styles['error']}>{regexError}</p>}
      {isStale && results.length > 0 && (
        <div className={styles['staleBanner']} data-testid="search-stale">
          <span>{localize('search.staleBanner', 'Results may be outdated')}</span>
          <button
            type="button"
            className={styles['rerunBtn']}
            onClick={rerunSearch}
            data-testid="search-rerun"
          >
            {localize('search.rerun', 'Search Again')}
          </button>
        </div>
      )}
      {pattern.length > 0 && (
        <div className={styles['summaryRow']}>
          <p className={styles['summary']} data-testid="search-summary">
            {isSearching
              ? progress
                ? localize('search.searchingProgress', 'Searching… {matched}/{scanned} files', {
                    matched: progress.filesMatched,
                    scanned: progress.filesScanned,
                  })
                : localize('search.searching', 'Searching…')
              : results.length === 0
                ? localize('search.noResults', 'No results found')
                : localize('search.summary', '{matches} matches in {files} files', {
                    matches: totals.matches,
                    files: totals.files,
                  })}
          </p>
          {replaceVisible && results.length > 0 && (
            <button
              type="button"
              className={styles['replaceAllBtn']}
              onClick={() => void replaceAll()}
            >
              {localize('search.replaceAll', 'Replace All')}
            </button>
          )}
        </div>
      )}
      <SearchResultsTree
        ref={treeRef}
        results={results}
        rootUri={rootUri}
        focusMemoryKey={queryKey}
        onActivateMatch={onActivateMatch}
        onReplaceFile={onReplaceFile}
        onReplaceMatch={onReplaceMatch}
        onDismissMatch={dismissMatch}
        onDismissFile={dismissFile}
        replaceVisible={replaceVisible}
        replacePattern={replacePattern}
        onShiftTab={() => inputRef.current?.focus()}
      />
    </div>
  )
}
