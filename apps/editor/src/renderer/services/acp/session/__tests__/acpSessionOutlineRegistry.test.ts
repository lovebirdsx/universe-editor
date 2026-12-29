/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/acp/session/acpSessionOutlineRegistry.ts
 *--------------------------------------------------------------------------------------------*/

import { Emitter, observableValue, type IObservable } from '@universe-editor/platform'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AcpSessionOutlineRegistry,
  type IAcpSessionOutlineController,
} from '../acpSessionOutlineRegistry.js'

const EMPTY_TIMELINE: IObservable<readonly never[]> = observableValue('test.timeline', [])

function makeController(visible: boolean): IAcpSessionOutlineController {
  const onDidChangeActive = new Emitter<void>()
  return {
    timeline: EMPTY_TIMELINE,
    scrollToKey() {},
    getActiveKey: () => undefined,
    focus() {},
    isVisible: () => visible,
    onDidChangeActive: onDidChangeActive.event,
  }
}

describe('AcpSessionOutlineRegistry', () => {
  afterEach(() => {
    AcpSessionOutlineRegistry._resetForTests()
  })

  it('prefers the latest visible controller when a hidden keep-alive copy is registered last', () => {
    const visible = makeController(true)
    const hidden = makeController(false)
    AcpSessionOutlineRegistry.register('s1', visible)
    AcpSessionOutlineRegistry.register('s1', hidden)

    expect(AcpSessionOutlineRegistry.get('s1')).toBe(visible)
  })

  it('keeps registration order among visible controllers', () => {
    const older = makeController(true)
    const newer = makeController(true)
    AcpSessionOutlineRegistry.register('s1', older)
    AcpSessionOutlineRegistry.register('s1', newer)

    expect(AcpSessionOutlineRegistry.get('s1')).toBe(newer)
  })

  it('falls back to the last controller when every copy reports hidden', () => {
    const hiddenA = makeController(false)
    const hiddenB = makeController(false)
    AcpSessionOutlineRegistry.register('s1', hiddenA)
    AcpSessionOutlineRegistry.register('s1', hiddenB)

    expect(AcpSessionOutlineRegistry.get('s1')).toBe(hiddenB)
  })

  it('treats controllers without isVisible as visible', () => {
    const legacy: IAcpSessionOutlineController = {
      timeline: EMPTY_TIMELINE,
      scrollToKey() {},
      getActiveKey: () => undefined,
      focus() {},
      onDidChangeActive: new Emitter<void>().event,
    }
    const hidden = makeController(false)
    AcpSessionOutlineRegistry.register('s1', legacy)
    AcpSessionOutlineRegistry.register('s1', hidden)

    expect(AcpSessionOutlineRegistry.get('s1')).toBe(legacy)
  })
})
