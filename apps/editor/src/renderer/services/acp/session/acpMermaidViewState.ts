/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  In-memory Mermaid viewing state for open ACP sessions. A session editor view
 *  is unmounted on every tab switch, so zoom/pan and expanded-viewer state live
 *  here between mounts. This is deliberately separate from AcpChatViewState:
 *  scroll persistence replaces that object wholesale and must not wipe a diagram
 *  view, and these transient reading positions never belong on disk.
 *--------------------------------------------------------------------------------------------*/

import type { MermaidSubgraphView } from '@universe-editor/mermaid-runtime'
import type { ZoomTransform } from '@universe-editor/workbench-ui'

export interface MermaidSubgraphState {
  readonly id: string
  readonly view: MermaidSubgraphView
}

export interface MermaidViewSnapshot {
  /** Original fence source; a restored view is only valid for the same source. */
  readonly source: string
  readonly inline: ZoomTransform
  readonly expanded: boolean
  /** Only present while the expanded viewer is open. */
  readonly overlay?: ZoomTransform
  readonly subgraphs: readonly MermaidSubgraphState[]
}

export interface MermaidViewStateStore {
  read(key: string, source: string): MermaidViewSnapshot | undefined
  write(key: string, snapshot: MermaidViewSnapshot): void
  delete(key: string): void
  /** True while any diagram in this editor view has its expanded viewer open. */
  hasExpandedView(): boolean
  /** Mark an expanded viewer that is actually mounted; returns its unregister handle. */
  markExpandedMounted(): () => void
  /** True while any expanded viewer is actually mounted in this editor view. */
  hasMountedExpandedView(): boolean
}

const MAX_SESSIONS = 16
const MAX_VIEWS_PER_SESSION = 8
const MAX_DIAGRAMS_PER_VIEW = 128

interface ViewRecord {
  readonly entries: Map<string, MermaidViewSnapshot>
  active: boolean
  mountedExpanded: number
}

interface SessionRecord {
  readonly views: Map<string, ViewRecord>
  active: boolean
}

function copyTransform(transform: ZoomTransform): ZoomTransform {
  return { scale: transform.scale, x: transform.x, y: transform.y }
}

function isFiniteTransform(transform: ZoomTransform | undefined): transform is ZoomTransform {
  return (
    transform !== undefined &&
    Number.isFinite(transform.scale) &&
    transform.scale > 0 &&
    Number.isFinite(transform.x) &&
    Number.isFinite(transform.y)
  )
}

function normalizeSnapshot(snapshot: MermaidViewSnapshot): MermaidViewSnapshot | undefined {
  if (typeof snapshot.source !== 'string' || !isFiniteTransform(snapshot.inline)) return undefined
  if (snapshot.expanded && snapshot.overlay !== undefined && !isFiniteTransform(snapshot.overlay)) {
    return undefined
  }
  if (snapshot.subgraphs.some((subgraph) => typeof subgraph.id !== 'string')) return undefined
  return {
    source: snapshot.source,
    inline: copyTransform(snapshot.inline),
    expanded: snapshot.expanded,
    ...(snapshot.expanded && snapshot.overlay !== undefined
      ? { overlay: copyTransform(snapshot.overlay) }
      : {}),
    subgraphs: snapshot.subgraphs.map(({ id, view }) => ({ id, view })),
  }
}

/** Move an existing entry to the MRU end without changing which record it points at. */
function touch<K, V>(map: Map<K, V>, key: K): void {
  const value = map.get(key)
  if (value === undefined) return
  map.delete(key)
  map.set(key, value)
}

export class MermaidViewStateRegistry {
  private readonly sessions = new Map<string, SessionRecord>()

  getStore(sessionId: string, presentationKey: string): MermaidViewStateStore {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = { views: new Map(), active: true }
      this.sessions.set(sessionId, session)
    } else {
      touch(this.sessions, sessionId)
    }
    let view = session.views.get(presentationKey)
    if (view === undefined) {
      view = { entries: new Map(), active: true, mountedExpanded: 0 }
      session.views.set(presentationKey, view)
    } else {
      touch(session.views, presentationKey)
    }
    this.trimSessions()
    this.trimViews(session)

    const sessionRecord = session
    const viewRecord = view
    return {
      read: (key, source) => {
        if (!sessionRecord.active || !viewRecord.active) return undefined
        this.touchView(sessionId, presentationKey, sessionRecord, viewRecord)
        const snapshot = viewRecord.entries.get(key)
        if (snapshot === undefined) return undefined
        if (snapshot.source !== source) {
          viewRecord.entries.delete(key)
          return undefined
        }
        const normalized = normalizeSnapshot(snapshot)
        if (normalized === undefined) {
          viewRecord.entries.delete(key)
          return undefined
        }
        touch(viewRecord.entries, key)
        return normalized
      },
      write: (key, snapshot) => {
        if (!sessionRecord.active || !viewRecord.active) return
        this.touchView(sessionId, presentationKey, sessionRecord, viewRecord)
        const normalized = normalizeSnapshot(snapshot)
        if (normalized === undefined) return
        viewRecord.entries.delete(key)
        viewRecord.entries.set(key, normalized)
        while (viewRecord.entries.size > MAX_DIAGRAMS_PER_VIEW) {
          const oldest = viewRecord.entries.keys().next()
          if (oldest.done) break
          viewRecord.entries.delete(oldest.value)
        }
      },
      delete: (key) => {
        if (!sessionRecord.active || !viewRecord.active) return
        this.touchView(sessionId, presentationKey, sessionRecord, viewRecord)
        viewRecord.entries.delete(key)
      },
      hasExpandedView: () => {
        if (!sessionRecord.active || !viewRecord.active) return false
        for (const snapshot of viewRecord.entries.values()) {
          if (snapshot.expanded) return true
        }
        return false
      },
      markExpandedMounted: () => {
        if (!sessionRecord.active || !viewRecord.active) return () => undefined
        this.touchView(sessionId, presentationKey, sessionRecord, viewRecord)
        viewRecord.mountedExpanded += 1
        let released = false
        return () => {
          if (released) return
          released = true
          viewRecord.mountedExpanded = Math.max(0, viewRecord.mountedExpanded - 1)
        }
      },
      hasMountedExpandedView: () =>
        sessionRecord.active && viewRecord.active && viewRecord.mountedExpanded > 0,
    }
  }

  clearSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    this.disposeSession(session)
    this.sessions.delete(sessionId)
  }

  _resetForTests(): void {
    for (const session of this.sessions.values()) this.disposeSession(session)
    this.sessions.clear()
  }

  private touchView(
    sessionId: string,
    presentationKey: string,
    session: SessionRecord,
    view: ViewRecord,
  ): void {
    if (!session.active || !view.active) return
    touch(this.sessions, sessionId)
    touch(session.views, presentationKey)
  }

  private disposeSession(session: SessionRecord): void {
    session.active = false
    for (const view of session.views.values()) {
      view.active = false
      view.mountedExpanded = 0
      view.entries.clear()
    }
    session.views.clear()
  }

  private trimSessions(): void {
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next()
      if (oldest.done) break
      const record = this.sessions.get(oldest.value)
      this.sessions.delete(oldest.value)
      if (record !== undefined) this.disposeSession(record)
    }
  }

  private trimViews(session: SessionRecord): void {
    while (session.views.size > MAX_VIEWS_PER_SESSION) {
      const oldest = session.views.keys().next()
      if (oldest.done) break
      const record = session.views.get(oldest.value)
      session.views.delete(oldest.value)
      if (record !== undefined) {
        record.active = false
        record.mountedExpanded = 0
        record.entries.clear()
      }
    }
  }
}
