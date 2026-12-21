/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Stable occurrence path for Mermaid viewing state inside one session editor
 *  view. Only the ACP chat installs a store; markdown previews and release
 *  notes traverse this context with no store and therefore keep their current
 *  (non-restored) behaviour.
 *--------------------------------------------------------------------------------------------*/

import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { MermaidViewStateStore } from '../../services/acp/session/acpMermaidViewState.js'

export interface MermaidViewStateScopeValue {
  readonly store: MermaidViewStateStore
  readonly path: readonly (string | number)[]
}

const MermaidViewStateScopeContext = createContext<MermaidViewStateScopeValue | null>(null)
const MermaidOverlayAutoFocusContext = createContext(true)

const EMPTY_PATH: readonly (string | number)[] = []

export function MermaidOverlayAutoFocusProvider({
  value,
  children,
}: {
  readonly value: boolean
  readonly children: ReactNode
}) {
  return (
    <MermaidOverlayAutoFocusContext.Provider value={value}>
      {children}
    </MermaidOverlayAutoFocusContext.Provider>
  )
}

export function useMermaidOverlayAutoFocus(): boolean {
  return useContext(MermaidOverlayAutoFocusContext)
}

export function MermaidViewStateScope({
  store,
  segment,
  children,
}: {
  readonly store?: MermaidViewStateStore | undefined
  readonly segment?: string | number | undefined
  readonly children: ReactNode
}) {
  const parent = useContext(MermaidViewStateScopeContext)
  const value = useMemo<MermaidViewStateScopeValue | null>(() => {
    const resolvedStore = store ?? parent?.store
    if (resolvedStore === undefined) return null
    const base =
      store === undefined || parent?.store === store ? (parent?.path ?? EMPTY_PATH) : EMPTY_PATH
    if (segment === undefined) {
      return parent !== null && parent.store === resolvedStore && base === parent.path
        ? parent
        : { store: resolvedStore, path: base }
    }
    return { store: resolvedStore, path: [...base, segment] }
  }, [parent, segment, store])

  if (value === null) return <>{children}</>
  return (
    <MermaidViewStateScopeContext.Provider value={value}>
      {children}
    </MermaidViewStateScopeContext.Provider>
  )
}

export function useMermaidViewStateScope(): MermaidViewStateScopeValue | null {
  return useContext(MermaidViewStateScopeContext)
}

export function mermaidViewStateKey(path: readonly (string | number)[]): string {
  return JSON.stringify(path)
}
