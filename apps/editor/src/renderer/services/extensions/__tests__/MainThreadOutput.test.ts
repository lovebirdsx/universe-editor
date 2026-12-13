/*---------------------------------------------------------------------------------------------
 *  Tests for MainThreadOutput: bridging the host's OutputChannel RPC to the
 *  editor's output service + panel layout.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  type ILayoutService,
  type IOutputChannel,
  type IOutputService,
  type IViewsService,
} from '@universe-editor/platform'
import { MainThreadOutput } from '../MainThreadOutput.js'
import { OUTPUT_VIEW_ID } from '../../output/revealOutputPanel.js'

function fakeOutputService(): {
  service: IOutputService
  channels: Map<string, IOutputChannel>
  activeChannel: string | undefined
  setActiveChannel: ReturnType<typeof vi.fn>
} {
  const channels = new Map<string, IOutputChannel>()
  const state = { activeChannel: undefined as string | undefined }
  const setActiveChannel = vi.fn((name: string) => {
    state.activeChannel = name
  })
  const service = {
    createChannel(name: string): IOutputChannel {
      const channel = { name } as unknown as IOutputChannel
      channels.set(name, channel)
      return channel
    },
    setActiveChannel,
  } as unknown as IOutputService
  return {
    service,
    channels,
    get activeChannel() {
      return state.activeChannel
    },
    setActiveChannel,
  }
}

function fakeLayoutService(): {
  service: ILayoutService
  setVisible: ReturnType<typeof vi.fn>
  focusView: ReturnType<typeof vi.fn>
} {
  const focusView = vi.fn().mockResolvedValue(true)
  const setVisible = vi.fn()
  const service = {
    setVisible,
    focusView,
    getPart: () => ({ focus: vi.fn() }),
  } as unknown as ILayoutService
  return { service, setVisible, focusView }
}

function fakeViewsService(): {
  service: IViewsService
  openViewContainerForView: ReturnType<typeof vi.fn>
} {
  const openViewContainerForView = vi.fn(() => 'workbench.view.output')
  const service = { openViewContainerForView } as unknown as IViewsService
  return { service, openViewContainerForView }
}

describe('MainThreadOutput', () => {
  it('$showOutputChannel reveals the output panel, not just switch the active channel', async () => {
    const output = fakeOutputService()
    const layout = fakeLayoutService()
    const views = fakeViewsService()
    const mt = new MainThreadOutput(output.service, layout.service, views.service)

    await mt.$registerOutputChannel(0, 'Git')
    await mt.$showOutputChannel(0)

    expect(output.setActiveChannel).toHaveBeenCalledWith('Git')
    // The bug: previously only setActiveChannel ran, so the panel never opened
    // when it was hidden. show() must also reveal the panel.
    expect(views.openViewContainerForView).toHaveBeenCalledWith(OUTPUT_VIEW_ID)
    expect(layout.focusView).toHaveBeenCalledWith(OUTPUT_VIEW_ID, { source: 'restore' })
    expect(layout.setVisible).not.toHaveBeenCalled()
  })

  it('$showOutputChannel on an unknown handle does nothing', async () => {
    const output = fakeOutputService()
    const layout = fakeLayoutService()
    const views = fakeViewsService()
    const mt = new MainThreadOutput(output.service, layout.service, views.service)

    await mt.$showOutputChannel(42)

    expect(output.setActiveChannel).not.toHaveBeenCalled()
    expect(views.openViewContainerForView).not.toHaveBeenCalled()
    expect(layout.setVisible).not.toHaveBeenCalled()
  })

  it('$disposeOutputChannel removes the channel from a real OutputService', async () => {
    const { OutputService } = await import('../../output/OutputService.js')
    const storage = {
      _serviceBrand: undefined,
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      onDidChangeWorkspaceScope: () => ({ dispose: () => {} }),
    }
    const output = new OutputService(storage as never)
    const layout = fakeLayoutService()
    const views = fakeViewsService()
    const mt = new MainThreadOutput(output, layout.service, views.service)

    await mt.$registerOutputChannel(0, 'Git')
    expect(output.getChannel('Git')).toBeDefined()

    await mt.$disposeOutputChannel(0)
    expect(output.getChannel('Git')).toBeUndefined()
    expect(output.channelNames.get()).toEqual([])
  })

  it('$append stamps each new line and threads the line-start state across appends', async () => {
    const { OutputService } = await import('../../output/OutputService.js')
    const storage = {
      _serviceBrand: undefined,
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      onDidChangeWorkspaceScope: () => ({ dispose: () => {} }),
    }
    const output = new OutputService(storage as never)
    const layout = fakeLayoutService()
    const views = fakeViewsService()
    const mt = new MainThreadOutput(output, layout.service, views.service)

    await mt.$registerOutputChannel(0, 'Ext')
    await mt.$append(0, 'hello')
    await mt.$append(0, ' world\n')
    await mt.$append(0, 'next')

    const text = output.getChannel('Ext')?.getText() ?? ''
    expect(text).toMatch(
      /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] hello world\n\[\d{2}:\d{2}:\d{2}\.\d{3}\] next$/,
    )
  })

  it('$append keeps line-start state independent across handles and resets on clear', async () => {
    const { OutputService } = await import('../../output/OutputService.js')
    const storage = {
      _serviceBrand: undefined,
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      onDidChangeWorkspaceScope: () => ({ dispose: () => {} }),
    }
    const output = new OutputService(storage as never)
    const layout = fakeLayoutService()
    const views = fakeViewsService()
    const mt = new MainThreadOutput(output, layout.service, views.service)

    await mt.$registerOutputChannel(0, 'A')
    await mt.$registerOutputChannel(1, 'B')
    await mt.$append(0, 'x')
    await mt.$append(1, 'y')

    expect(output.getChannel('A')?.getText() ?? '').toMatch(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] x$/)
    expect(output.getChannel('B')?.getText() ?? '').toMatch(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] y$/)

    await mt.$append(0, 'tail')
    await mt.$clearOutputChannel(0)
    await mt.$append(0, 'fresh')

    expect(output.getChannel('A')?.getText() ?? '').toMatch(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] fresh$/)
  })
})
