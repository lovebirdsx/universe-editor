/** The restricted surface the renderer injects into a trusted-view component. */
import type { ReactNode } from 'react'

export type TrustedViewLocation = 'view' | 'editor'

/** Why the editor asked the extension to close the tab. */
export type TrustedViewCloseReason = 'shutdown' | 'user'

/** Why a session was disposed. Hidden tabs are not disposed. */
export type TrustedViewDisposeReason =
  | 'close'
  | 'extension-host-restart'
  | 'provider-unregistered'
  | 'shutdown'

export interface TrustedViewContext {
  readonly extensionId: string
  readonly viewId: string
  readonly sessionId: string
  readonly location: TrustedViewLocation
  /** Editor: the state passed to `openTrustedEditor`; view: `undefined`. */
  readonly state: unknown
  /** Ask the extension's host-side provider (`handleRequest`). */
  request<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  /** Receive `TrustedViewSession.postEvent` from the provider. */
  onEvent(listener: (name: string, data: unknown) => void): { dispose(): void }
  /** Update the editor tab label. Ignored for `location === 'view'`. */
  setTitle(title: string): void
  /**
   * Mark the editor tab dirty (tab dot, Save All, close confirmation). Ignored
   * for `location === 'view'`. The host never clears it on its own: clear it
   * after a successful save or revert via `setDirty(false)`.
   */
  setDirty(dirty: boolean): void
  /** False while the tab is hidden. Hidden tabs stay mounted (editor only). */
  readonly visible: boolean
  /** Fires when the tab is shown / hidden. Hidden is not a dispose. */
  onDidChangeVisibility(listener: (visible: boolean) => void): { dispose(): void }
  /** Ctrl+S / Save All. Return false (or throw) to keep the tab dirty. */
  onDidRequestSave(listener: () => boolean | Promise<boolean>): { dispose(): void }
  /** Revert the in-memory edits to the persisted state. */
  onDidRequestRevert(listener: () => void | Promise<void>): { dispose(): void }
  /**
   * Close requested (tab × / Ctrl+W / window quit). Resolve `false` to veto;
   * the tab stays open while the promise is pending. Editor only.
   */
  onBeforeClose(listener: (reason: TrustedViewCloseReason) => boolean | Promise<boolean>): {
    dispose(): void
  }
  /**
   * Close this editor tab without asking again. Used once the backing document
   * has already been closed elsewhere (e.g. a surface received `closed`).
   * Ignored for `location === 'view'`.
   */
  close(): void
  /** Inject a `<style>` shared by the view; removed automatically on unmount. */
  addStyleSheet(css: string): { dispose(): void }
  readonly log: {
    info(message: string): void
    warn(message: string): void
    error(message: string): void
  }
}

export interface TrustedViewComponentProps {
  readonly context: TrustedViewContext
}

/** Default export shape of a trusted-view browser ESM entry. */
export type TrustedViewComponent = (props: TrustedViewComponentProps) => ReactNode
