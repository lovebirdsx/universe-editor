/**
 * Maps parsed git status into SCM resource states + file decorations. Pure
 * transforms (status → rows) split out of repository.ts; no git I/O here.
 */
import { join } from 'node:path'
import type { SourceControlResourceState } from '@universe-editor/extension-api'
import type { GitFileStatus } from './statusParser.js'

interface Decoration {
  readonly color: string
  readonly tooltip: string
}

const DECORATIONS: Record<string, Decoration> = {
  M: { color: '#e2c08d', tooltip: 'Modified' },
  A: { color: '#73c991', tooltip: 'Added' },
  D: { color: '#c74e39', tooltip: 'Deleted' },
  R: { color: '#e2c08d', tooltip: 'Renamed' },
  C: { color: '#e2c08d', tooltip: 'Copied' },
  U: { color: '#c74e39', tooltip: 'Conflict' },
  '?': { color: '#73c991', tooltip: 'Untracked' },
}

function toResourceState(
  root: string,
  path: string,
  letter: string,
  mergeEditor: boolean,
  groupId: 'index' | 'workingTree' | 'baseline',
  origPath: string | undefined,
): SourceControlResourceState {
  const decoration = DECORATIONS[letter] ?? { color: '#cccccc', tooltip: letter }
  const resourceUri = join(root, path)
  const command =
    letter === 'U' && mergeEditor
      ? { command: 'git.openMergeEditor', title: 'Resolve in Merge Editor' }
      : {
          command: 'git.openChange',
          title: 'Open Changes',
          arguments: [{ resourceUri, groupId, ...(origPath !== undefined ? { origPath } : {}) }],
        }
  return {
    resourceUri,
    contextValue: letter,
    decorations: { tooltip: decoration.tooltip, color: decoration.color },
    command,
  }
}

export function stagedStates(
  root: string,
  files: readonly GitFileStatus[],
  mergeEditor: boolean,
): SourceControlResourceState[] {
  return files
    .filter((f) => f.kind === 'tracked' && f.index !== '.')
    .map((f) => toResourceState(root, f.path, f.index, mergeEditor, 'index', f.origPath))
}

export function workingStates(
  root: string,
  files: readonly GitFileStatus[],
  mergeEditor: boolean,
): SourceControlResourceState[] {
  return files
    .filter((f) => f.workingTree !== '.')
    .map((f) =>
      toResourceState(root, f.path, f.workingTree, mergeEditor, 'workingTree', f.origPath),
    )
}

export interface BaselineDiffStates {
  readonly states: SourceControlResourceState[]
  readonly renamedOrigByPath: Map<string, string>
}

/**
 * Build the baseline group's rows from `git diff --name-status --find-renames -z
 * <baseline>` plus the untracked / unmerged entries `git diff` never lists.
 */
export function baselineStates(
  root: string,
  files: readonly GitFileStatus[],
  nameStatusZ: string,
  mergeEditor: boolean,
): BaselineDiffStates {
  const states: SourceControlResourceState[] = []
  const seen = new Set<string>()
  const renamedOrigByPath = new Map<string, string>()
  const unmerged = new Set(files.filter((f) => f.kind === 'unmerged').map((f) => f.path))
  const tokens = nameStatusZ.split('\0')
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) {
      i++
      continue
    }
    const letter = token.charAt(0)
    if (letter === 'R' || letter === 'C') {
      const origPath = tokens[i + 1] ?? ''
      const path = tokens[i + 2] ?? ''
      i += 3
      if (!path) continue
      seen.add(path)
      if (letter === 'R' && origPath) renamedOrigByPath.set(path, origPath)
      const shown = unmerged.has(path) ? 'U' : letter
      states.push(
        toResourceState(root, path, shown, mergeEditor, 'baseline', origPath || undefined),
      )
    } else {
      const path = tokens[i + 1] ?? ''
      i += 2
      if (!path) continue
      seen.add(path)
      const shown = unmerged.has(path) ? 'U' : letter
      states.push(toResourceState(root, path, shown, mergeEditor, 'baseline', undefined))
    }
  }
  for (const f of files) {
    if (seen.has(f.path)) continue
    if (f.kind === 'untracked') {
      seen.add(f.path)
      states.push(toResourceState(root, f.path, '?', mergeEditor, 'baseline', undefined))
    } else if (f.kind === 'unmerged') {
      seen.add(f.path)
      states.push(toResourceState(root, f.path, 'U', mergeEditor, 'baseline', undefined))
    }
  }
  return { states, renamedOrigByPath }
}
