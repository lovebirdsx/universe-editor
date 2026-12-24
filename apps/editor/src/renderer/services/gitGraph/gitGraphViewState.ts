/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Renderer-side, in-memory view state for the Git Graph editor. The editor
 *  component is unmounted whenever its tab is deactivated (only the active
 *  editor renders), which would otherwise discard the loaded commits, selection
 *  and scroll position and force a full reload on every return. This module-level
 *  singleton survives unmount so the view rehydrates instantly.
 *
 *  Module-level (rather than DI) mirrors the existing renderer registries
 *  (`editorComponentMap`, `EditorRegistry`); there is only ever one Git Graph
 *  editor (its resource is fixed), so a single store object suffices.
 *--------------------------------------------------------------------------------------------*/

import { observableValue, type ISettableObservable } from '@universe-editor/platform'
import type {
  GitGraphCommitBatchDto,
  GitGraphLoadResult,
  GitGraphRepoDto,
} from '@universe-editor/extensions-common'

/** How the currently loaded commit list was produced. */
export type GitGraphLoadMode = 'paged' | 'full' | 'partial'

/** User-tunable view options, surfaced through the settings popover. */
export interface GitGraphSettings {
  /** Commit ordering passed to `git log`. */
  order: 'date' | 'author-date' | 'topo'
  /** Include remote-tracking branches as graph roots. */
  includeRemotes: boolean
  /** Draw only first-parent lines (collapses merged-in branch lanes). */
  onlyFollowFirstParent: boolean
}

/** Selected branches restricting the graph's commit range. */
export interface GitGraphBranchFilter {
  /** Full refnames (`refs/heads/x`, `refs/remotes/origin/x`). */
  refs: string[]
  /** Also show each selected local branch's upstream. */
  linkUpstream: boolean
}

/** Draggable widths (px) of the fixed-width columns. */
export interface GitGraphColumnWidths {
  author: number
  date: number
}

/** A commit the graph must show, optionally in a specific repository. */
export interface GitGraphRevealTarget {
  readonly hash: string
  readonly repoRoot?: string
}

export interface GitGraphViewState {
  /** Callback registered by the mounted editor to focus the search input. */
  focusSearch: (() => void) | null
  /** Callback registered by the mounted editor to focus the row list, used by
   *  GitGraphEditorInput.focus() so opening/activating the tab lands keyboard
   *  focus on the commits (arrow keys work without a prior mouse click).
   *  Returns whether the listbox is actually mounted and focused. */
  focusRows: (() => boolean) | null
  /** Same callback per owning group: the same graph can be restored into more
   *  than one window, and focus must land in the group that asked for it. */
  focusRowsByGroup: Map<number, () => boolean>
  /** Callback registered by the mounted editor to toggle remote-branch visibility. */
  toggleRemoteBranches: (() => void) | null
  /** Callback registered by the mounted editor to reload the graph (toolbar ↺). */
  refresh: (() => void) | null
  /** Callback registered by the mounted editor to stream every commit. */
  loadAll: (() => void) | null
  /** Callback registered by the mounted editor to stop an in-flight stream. */
  cancelLoadAll: (() => void) | null
  /** Batch sink registered by the mounted editor; resolves false when the view
   *  is gone, which tells the extension to stop streaming. */
  commitBatch: ((batch: GitGraphCommitBatchDto) => Promise<boolean>) | null
  /** Callback registered by the mounted editor to select + scroll to a commit,
   *  paging in more history until the commit is loaded. */
  revealCommit: ((target: string | GitGraphRevealTarget) => void) | null
  /** Commit to reveal, consumed reactively by the mounted editor. Observable
   *  (rather than a plain field) so a reveal issued by `_workbench.openGitGraph`
   *  in the same tick as the tab switch is picked up by the NEWLY mounted
   *  editor instance — a direct revealCommit call could otherwise land on the
   *  about-to-unmount instance, losing the selection/highlight with it. */
  pendingReveal: ISettableObservable<GitGraphRevealTarget | null>
  /** When set, queries load this commit and its ancestors instead of all refs. */
  scopeCommit: string | null
  /** When set, queries load only history reachable from these branches. */
  branchFilter: GitGraphBranchFilter | null
  /** Last loaded commit list, or null if never loaded. */
  result: GitGraphLoadResult | null
  /** Selected commit hash(es): one shown in the Commit Changes view, two to compare. */
  selection: string[]
  /** Vertical scroll offset of the graph body, restored on remount. */
  scrollTop: number
  /** Free-text filter over the loaded commits (message / author / hash). */
  searchQuery: string
  /** View options (order / remotes / first-parent). */
  settings: GitGraphSettings
  /** Upper bound on commits to load; raised by "Load more". */
  limit: number
  /** Whether `result` came from paged loading or the streaming Load all. */
  loadMode: GitGraphLoadMode
  /** Column widths, adjusted by dragging the header dividers. */
  columnWidths: GitGraphColumnWidths
  /** Repositories the view can switch between (main repo + submodules). */
  repos: GitGraphRepoDto[]
  /** Root of the currently targeted repository, or null for the default. */
  selectedRepo: string | null
  /** Test-only hook: restore every field to its initial value so specs that
   *  touch this module-level singleton do not leak state into each other. */
  _resetForTests(): void
}

/** Page size for the initial load and each "Load more". */
export const GIT_GRAPH_PAGE_SIZE = 500

export const gitGraphViewState: GitGraphViewState = {
  focusSearch: null,
  focusRows: null,
  focusRowsByGroup: new Map(),
  toggleRemoteBranches: null,
  refresh: null,
  loadAll: null,
  cancelLoadAll: null,
  commitBatch: null,
  revealCommit: null,
  pendingReveal: observableValue<GitGraphRevealTarget | null>('gitGraph.pendingReveal', null),
  scopeCommit: null,
  branchFilter: null,
  result: null,
  selection: [],
  scrollTop: 0,
  searchQuery: '',
  settings: {
    order: 'date',
    includeRemotes: true,
    onlyFollowFirstParent: false,
  },
  limit: GIT_GRAPH_PAGE_SIZE,
  loadMode: 'paged',
  columnWidths: {
    author: 140,
    date: 160,
  },
  repos: [],
  selectedRepo: null,
  _resetForTests(): void {
    this.focusSearch = null
    this.focusRows = null
    this.focusRowsByGroup.clear()
    this.toggleRemoteBranches = null
    this.refresh = null
    this.loadAll = null
    this.cancelLoadAll = null
    this.commitBatch = null
    this.revealCommit = null
    this.pendingReveal.set(null, undefined)
    this.scopeCommit = null
    this.branchFilter = null
    this.result = null
    this.selection = []
    this.scrollTop = 0
    this.searchQuery = ''
    this.settings = { order: 'date', includeRemotes: true, onlyFollowFirstParent: false }
    this.limit = GIT_GRAPH_PAGE_SIZE
    this.loadMode = 'paged'
    this.columnWidths = { author: 140, date: 160 }
    this.repos = []
    this.selectedRepo = null
  },
}
