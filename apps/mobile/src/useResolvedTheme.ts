import { useEffect, useState } from 'react'
import type { ResolvedTheme } from './theme.js'

function readResolvedTheme(): ResolvedTheme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
}

/** Tracks the `data-theme` attribute that `theme.ts` keeps in sync (settings + system). */
export function useResolvedTheme(): ResolvedTheme {
  const [theme, setTheme] = useState(readResolvedTheme)

  useEffect(() => {
    setTheme(readResolvedTheme())
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setTheme(readResolvedTheme()))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [])

  return theme
}
