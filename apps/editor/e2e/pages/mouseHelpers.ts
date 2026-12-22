import type { CDPSession } from '@playwright/test'

export async function pressSideButton(
  cdp: CDPSession,
  x: number,
  y: number,
  button: 'back' | 'forward',
  downModifiers: number,
  upModifiers: number,
): Promise<void> {
  const buttons = button === 'back' ? 8 : 16
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: downModifiers })
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button,
    buttons,
    clickCount: 1,
    modifiers: downModifiers,
  })
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button,
    buttons: 0,
    clickCount: 1,
    modifiers: upModifiers,
  })
}
