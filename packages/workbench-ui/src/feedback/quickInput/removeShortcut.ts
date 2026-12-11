type RemoveShortcutEvent = Pick<
  globalThis.KeyboardEvent,
  'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'getModifierState'
>

export function isAltRemoveShortcut(e: RemoveShortcutEvent): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.getModifierState('AltGraph')) {
    return false
  }
  // 仅为 Option+C 的 ç 兜底，不把其他布局的物理 KeyC 当成字符 c。
  const key = e.key.toLowerCase()
  return key === 'c' || (key === 'ç' && e.code === 'KeyC')
}

/**
 * Ctrl+C remove shortcut for pickers opened with the Ctrl modifier held
 * (Ctrl+Tab). Kept separate from the Alt variant because the dispatcher lets
 * Ctrl+C through as a native editing shortcut — the panel has to claim it
 * explicitly while locked.
 */
export function isCtrlRemoveShortcut(e: RemoveShortcutEvent): boolean {
  if (!e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.getModifierState('AltGraph')) {
    return false
  }
  return e.key.toLowerCase() === 'c'
}

/** The remove shortcut matching the picker's own quick-navigate modifier. */
export function isQuickNavigateRemoveShortcut(
  e: RemoveShortcutEvent,
  modifier: 'ctrl' | 'alt',
): boolean {
  return modifier === 'alt' ? isAltRemoveShortcut(e) : isCtrlRemoveShortcut(e)
}
