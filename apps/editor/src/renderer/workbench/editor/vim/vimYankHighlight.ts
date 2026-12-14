/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Brief highlight of the range a yank just copied. It answers "what did I copy?" without
 *  keeping a permanent diagnostic: the decorations are cleared on their own timer, and the
 *  CSS fade is purely cosmetic (the timer still clears when Monaco skips the animation).
 *--------------------------------------------------------------------------------------------*/

import type { VimEditor } from './vimTypes.js'
import type { VimYankEvent } from './vimYank.js'
import './vimYank.css'

const CLEAR_MS = 320

export interface VimYankHighlight {
  show(event: VimYankEvent): void
  dispose(): void
}

export function createVimYankHighlight(editor: VimEditor): VimYankHighlight {
  let collection: ReturnType<VimEditor['createDecorationsCollection']> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const clear = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    collection?.clear()
  }

  return {
    show(event) {
      if (disposed || event.ranges.length === 0) return
      clear()
      collection ??= editor.createDecorationsCollection()
      collection.set(
        event.ranges.map((range) => ({
          range,
          options: { inlineClassName: 'vim-yank-highlight' },
        })),
      )
      timer = setTimeout(() => {
        timer = undefined
        collection?.clear()
      }, CLEAR_MS)
    },
    dispose() {
      if (disposed) return
      disposed = true
      clear()
      collection = undefined
    },
  }
}
