/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  searchSession — module-level cache of the Search view's transient state.
 *
 *  The SideBar only mounts the active container's view, so switching to Explorer
 *  and back unmounts SearchView and would otherwise drop its query, options and
 *  results. Holding that state here (outside the component, like IScmService does
 *  for SCM) lets a remount restore it instantly. Cached results are tagged with
 *  the workspace they were searched in (resultsWorkspaceKey) so a remount after a
 *  workspace switch re-runs the query instead of showing stale matches.
 *--------------------------------------------------------------------------------------------*/

import type { IFileMatch, URI } from '@universe-editor/platform'

/**
 * The result row the user last focused (or opened). Only valid for the query it
 * was captured under: match ids are positional, so both the node id and the line
 * must still line up when it is replayed after a result refresh.
 */
export interface SearchFocusMemory {
  readonly queryKey: string
  readonly nodeId: string
  readonly kind: 'file' | 'match' | 'folder'
  readonly resource?: URI
  readonly lineNumber?: number
}

export interface SearchSessionState {
  pattern: string
  replacePattern: string
  includesText: string
  excludesText: string
  isRegex: boolean
  matchCase: boolean
  matchWholeWord: boolean
  replaceVisible: boolean
  filtersVisible: boolean
  results: readonly IFileMatch[]
  /** Workspace folder URI string the cached results belong to; null when searched without a folder. */
  resultsWorkspaceKey: string | null
  /**
   * Nodes the user expanded or collapsed by hand, as a diff against whatever
   * `search.collapseResults` would have chosen. Storing the deviation rather
   * than the raw collapsed set keeps an auto-collapsed file from being mistaken
   * for a deliberate collapse when the setting later changes.
   */
  treeExpansionOverrides: ReadonlyMap<string, boolean>
  /** The result row last focused or opened, for a re-focus to target it. */
  lastFocusedResult?: SearchFocusMemory
  /**
   * Set by FindInFilesAction from the active editor's selection. SearchView reads
   * and clears it on mount so opening the panel seeds the query with selected text.
   */
  seedPattern?: string
  /**
   * Set by FindInFolderAction: the `files to include` text to apply. SearchView
   * reads and clears it on mount and on every seed-includes signal, so a mounted
   * view picks it up too. '' is meaningful (folder = workspace root).
   */
  seedIncludes?: string
}

function emptyState(): SearchSessionState {
  return {
    pattern: '',
    replacePattern: '',
    includesText: '',
    excludesText: '',
    isRegex: false,
    matchCase: false,
    matchWholeWord: false,
    replaceVisible: false,
    filtersVisible: false,
    results: [],
    resultsWorkspaceKey: null,
    treeExpansionOverrides: new Map<string, boolean>(),
  }
}

export const searchSession: SearchSessionState = emptyState()

export function resetSearchSession(): void {
  Object.assign(searchSession, emptyState())
  // Optional fields aren't part of emptyState (exactOptionalPropertyTypes), so
  // clear any carried-over value explicitly.
  delete searchSession.lastFocusedResult
  delete searchSession.seedPattern
  delete searchSession.seedIncludes
}

export function rememberSearchFocus(memory: SearchFocusMemory): void {
  searchSession.lastFocusedResult = memory
}

export function clearSearchFocusMemory(): void {
  delete searchSession.lastFocusedResult
}
