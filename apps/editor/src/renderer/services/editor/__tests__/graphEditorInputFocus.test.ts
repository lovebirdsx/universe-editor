/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Graph editor inputs route focus() into the mounted editor's row list via
 *  the view-state callback, so opening/activating the tab lands keyboard focus
 *  on the commits; without a mounted editor they queue the request for the
 *  component that mounts later, and decline so focusEditorInput can fall back
 *  to the group body in the meantime.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { gitGraphViewState } from '../../gitGraph/gitGraphViewState.js'
import { perforceGraphViewState } from '../../perforceGraph/perforceGraphViewState.js'
import { GitGraphEditorInput } from '../GitGraphEditorInput.js'
import { PerforceGraphEditorInput } from '../PerforceGraphEditorInput.js'
import { takeGraphRowsFocusRequest } from '../graphRowsFocus.js'

afterEach(() => {
  gitGraphViewState.focusRows = null
  gitGraphViewState.focusRowsByGroup.clear()
  perforceGraphViewState.focusRows = null
  perforceGraphViewState.focusRowsByGroup.clear()
})

describe('graph editor input focus()', () => {
  it('declines and queues when no editor is mounted', () => {
    const git = new GitGraphEditorInput()
    const p4 = new PerforceGraphEditorInput()
    expect(git.focus(7)).toBe(false)
    expect(p4.focus(7)).toBe(false)
    // The mounted component consumes this exactly once.
    expect(takeGraphRowsFocusRequest(git, 7)).toBe(true)
    expect(takeGraphRowsFocusRequest(git, 7)).toBe(false)
    expect(takeGraphRowsFocusRequest(p4, 7)).toBe(true)
    expect(takeGraphRowsFocusRequest(p4, 7)).toBe(false)
  })

  it('returns the callback outcome instead of claiming success', () => {
    const gitFocus = vi.fn(() => true)
    const p4Focus = vi.fn(() => false)
    gitGraphViewState.focusRows = gitFocus
    perforceGraphViewState.focusRows = p4Focus

    expect(new GitGraphEditorInput().focus()).toBe(true)
    expect(gitFocus).toHaveBeenCalledTimes(1)
    expect(new PerforceGraphEditorInput().focus()).toBe(false)
    expect(p4Focus).toHaveBeenCalledTimes(1)
  })

  it('prefers the requesting group’s mounted editor over the last registration', () => {
    const mainGit = vi.fn(() => true)
    const auxGit = vi.fn(() => true)
    const mainP4 = vi.fn(() => true)
    const auxP4 = vi.fn(() => true)
    // The main window remounted last; a group-less read would pick these.
    gitGraphViewState.focusRowsByGroup.set(1, mainGit)
    gitGraphViewState.focusRowsByGroup.set(2, auxGit)
    gitGraphViewState.focusRows = mainGit
    perforceGraphViewState.focusRowsByGroup.set(1, mainP4)
    perforceGraphViewState.focusRowsByGroup.set(2, auxP4)
    perforceGraphViewState.focusRows = mainP4

    expect(new GitGraphEditorInput().focus(2)).toBe(true)
    expect(auxGit).toHaveBeenCalledTimes(1)
    expect(mainGit).not.toHaveBeenCalled()
    expect(new PerforceGraphEditorInput().focus(2)).toBe(true)
    expect(auxP4).toHaveBeenCalledTimes(1)
    expect(mainP4).not.toHaveBeenCalled()
  })

  it('never falls back to another group’s callback', () => {
    const otherGit = vi.fn(() => true)
    const otherP4 = vi.fn(() => true)
    gitGraphViewState.focusRowsByGroup.set(8, otherGit)
    gitGraphViewState.focusRows = otherGit
    perforceGraphViewState.focusRowsByGroup.set(8, otherP4)
    perforceGraphViewState.focusRows = otherP4

    const git = new GitGraphEditorInput()
    const p4 = new PerforceGraphEditorInput()
    expect(git.focus(7)).toBe(false)
    expect(p4.focus(7)).toBe(false)
    expect(otherGit).not.toHaveBeenCalled()
    expect(otherP4).not.toHaveBeenCalled()
    expect(takeGraphRowsFocusRequest(git, 7)).toBe(true)
    expect(takeGraphRowsFocusRequest(p4, 7)).toBe(true)
  })
})
