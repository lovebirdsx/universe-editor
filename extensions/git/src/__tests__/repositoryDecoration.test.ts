import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { baselineStates, stagedStates, workingStates } from '../repositoryDecoration.js'
import type { GitFileStatus } from '../statusParser.js'

const tracked = (over: Partial<GitFileStatus>): GitFileStatus => ({
  path: 'a.ts',
  index: '.',
  workingTree: '.',
  kind: 'tracked',
  ...over,
})

describe('repositoryDecoration', () => {
  it('stagedStates picks tracked files with an index change', () => {
    const files = [
      tracked({ path: 'staged.ts', index: 'M', workingTree: '.' }),
      tracked({ path: 'workingonly.ts', index: '.', workingTree: 'M' }),
      { path: 'new.ts', index: '?', workingTree: '?', kind: 'untracked' } as GitFileStatus,
    ]
    const states = stagedStates('/repo', files, true)
    expect(states.map((s) => s.resourceUri)).toEqual([join('/repo', 'staged.ts')])
    expect(states[0]?.contextValue).toBe('M')
  })

  it('workingStates picks any file with a working-tree change', () => {
    const files = [
      tracked({ path: 'staged.ts', index: 'M', workingTree: '.' }),
      tracked({ path: 'dirty.ts', index: '.', workingTree: 'M' }),
    ]
    const states = workingStates('/repo', files, true)
    expect(states.map((s) => s.resourceUri)).toEqual([join('/repo', 'dirty.ts')])
  })

  it('routes a conflicted file to the merge editor only when enabled', () => {
    const files = [tracked({ path: 'conflict.ts', index: 'U', workingTree: 'U' })]
    const withMerge = workingStates('/repo', files, true)
    expect(withMerge[0]?.command?.command).toBe('git.openMergeEditor')

    const withoutMerge = workingStates('/repo', files, false)
    expect(withoutMerge[0]?.command?.command).toBe('git.openChange')
  })

  it('falls back to a neutral decoration for unknown status letters', () => {
    const files = [tracked({ path: 'weird.ts', index: '.', workingTree: 'X' })]
    const states = workingStates('/repo', files, true)
    expect(states[0]?.decorations?.tooltip).toBe('X')
    expect(states[0]?.decorations?.color).toBe('#cccccc')
  })

  it('passes SCM groupId and optional origPath to git.openChange', () => {
    const files = [
      tracked({ path: 'staged.ts', index: 'M', workingTree: '.' }),
      tracked({ path: 'new.ts', index: 'R', workingTree: '.', origPath: 'old.ts' }),
    ]
    const states = stagedStates('/repo', files, true)
    expect(states[0]?.command?.arguments).toEqual([
      { resourceUri: join('/repo', 'staged.ts'), groupId: 'index' },
    ])
    expect(states[1]?.command?.arguments).toEqual([
      { resourceUri: join('/repo', 'new.ts'), groupId: 'index', origPath: 'old.ts' },
    ])
  })

  it('builds baseline rows from name-status, renames, unmerged and untracked entries', () => {
    const files = [
      tracked({ path: 'conflict.ts', index: 'U', workingTree: 'U', kind: 'unmerged' }),
      { path: 'new.ts', index: '?', workingTree: '?', kind: 'untracked' } as GitFileStatus,
    ]
    const nameStatus = 'M\0a.ts\0R100\0old.ts\0renamed.ts\0D\0gone.ts\0M\0conflict.ts\0'
    const result = baselineStates('/repo', files, nameStatus, true)

    expect(result.states.map((s) => [s.resourceUri, s.contextValue])).toEqual([
      [join('/repo', 'a.ts'), 'M'],
      [join('/repo', 'renamed.ts'), 'R'],
      [join('/repo', 'gone.ts'), 'D'],
      [join('/repo', 'conflict.ts'), 'U'],
      [join('/repo', 'new.ts'), '?'],
    ])
    expect(result.renamedOrigByPath.get('renamed.ts')).toBe('old.ts')
    expect(result.states[1]?.command?.arguments).toEqual([
      { resourceUri: join('/repo', 'renamed.ts'), groupId: 'baseline', origPath: 'old.ts' },
    ])
    // Unmerged entries route to the merge editor when it is enabled.
    expect(result.states[3]?.command?.command).toBe('git.openMergeEditor')
  })

  it('does not duplicate a path listed by both the diff and status, and tolerates empty name-status', () => {
    const files = [tracked({ path: 'a.ts', index: 'M', workingTree: 'M' })]
    const result = baselineStates('/repo', files, 'M\0a.ts\0', true)
    expect(result.states.map((s) => s.resourceUri)).toEqual([join('/repo', 'a.ts')])
    expect(baselineStates('/repo', [], '', true).states).toEqual([])
  })
})
