/*---------------------------------------------------------------------------------------------
 *  FocusPulseContribution — binds the focus-pulse controller to the workbench.
 *
 *  Every workbench document gets focusin/focusout listeners (main + auxiliary
 *  windows are separate documents); every window gets a native focus listener so
 *  Alt+Tab and auxiliary-window switches replay the pulse even when the
 *  document's activeElement never changes. The startup seed covers focus that
 *  was restored before this contribution was constructed.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  IConfigurationService,
  markAsSingleton,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import {
  createWebAnimationsPulseAnimator,
  FocusPulseController,
  prefersReducedMotion,
} from '../services/focus/focusPulse.js'
import { FOCUS_PULSE_ENABLED_SETTING } from '../services/focus/focusPulseSettings.js'
import {
  getWorkbenchDocuments,
  onDidAddWorkbenchDocument,
  onDidRemoveWorkbenchDocument,
} from '../services/windows/workbenchDocuments.js'
import {
  IWorkbenchWindowService,
  type IWorkbenchWindow,
} from '../services/windows/workbenchWindowService.js'

interface WindowFocusBinding {
  readonly dispose: () => void
}

export class FocusPulseContribution extends Disposable implements IWorkbenchContribution {
  private readonly _controller: FocusPulseController
  private readonly _documents = new Set<Document>()
  private readonly _windowBindings = new Map<number, WindowFocusBinding>()

  private readonly _onFocusIn = (event: FocusEvent): void => {
    const doc = event.currentTarget
    if (isDocument(doc)) this._controller.handleFocusIn(doc, event.target)
  }

  private readonly _onFocusOut = (event: FocusEvent): void => {
    const doc = event.currentTarget
    if (isDocument(doc)) this._controller.handleFocusOut(doc)
  }

  constructor(
    @IConfigurationService configurationService: IConfigurationService,
    @IWorkbenchWindowService workbenchWindows: IWorkbenchWindowService,
  ) {
    super()
    this._controller = new FocusPulseController({
      animator: createWebAnimationsPulseAnimator(),
      isEnabled: () =>
        configurationService.get<boolean>(FOCUS_PULSE_ENABLED_SETTING, true) !== false,
      prefersReducedMotion,
    })

    // The global document is the fallback owner before the window registry
    // publishes it (and keeps unit-test/early-startup paths alive).
    this._attachDocument(document)
    for (const doc of getWorkbenchDocuments()) this._attachDocument(doc)
    this._register(markAsSingleton(onDidAddWorkbenchDocument((doc) => this._attachDocument(doc))))
    this._register(
      markAsSingleton(onDidRemoveWorkbenchDocument((doc) => this._detachDocument(doc))),
    )

    for (const win of workbenchWindows.windows) this._attachWindow(win)
    this._register(
      markAsSingleton(workbenchWindows.onDidAddWindow((win) => this._attachWindow(win))),
    )
    this._register(
      markAsSingleton(workbenchWindows.onDidRemoveWindow((win) => this._detachWindow(win))),
    )

    this._register({
      dispose: () => this._controller.dispose(),
    })
  }

  private _attachDocument(doc: Document): void {
    if (this._documents.has(doc)) return
    this._documents.add(doc)
    doc.addEventListener('focusin', this._onFocusIn, true)
    doc.addEventListener('focusout', this._onFocusOut, true)
    this._controller.scheduleSeed(doc)
  }

  private _detachDocument(doc: Document): void {
    if (!this._documents.delete(doc)) return
    doc.removeEventListener('focusin', this._onFocusIn, true)
    doc.removeEventListener('focusout', this._onFocusOut, true)
    this._controller.forgetDocument(doc)
  }

  private _attachWindow(win: IWorkbenchWindow): void {
    if (this._windowBindings.has(win.id)) return
    const onFocus = (): void => this._controller.handleWindowFocus(win.document)
    win.window.addEventListener('focus', onFocus)
    this._windowBindings.set(win.id, {
      dispose: () => win.window.removeEventListener('focus', onFocus),
    })
  }

  private _detachWindow(win: IWorkbenchWindow): void {
    const binding = this._windowBindings.get(win.id)
    if (binding === undefined) return
    binding.dispose()
    this._windowBindings.delete(win.id)
  }

  override dispose(): void {
    for (const binding of this._windowBindings.values()) binding.dispose()
    this._windowBindings.clear()
    for (const doc of this._documents) {
      doc.removeEventListener('focusin', this._onFocusIn, true)
      doc.removeEventListener('focusout', this._onFocusOut, true)
    }
    this._documents.clear()
    super.dispose()
  }
}

function isDocument(value: EventTarget | null): value is Document {
  if (value === null) return false
  const candidate = value as { nodeType?: unknown; defaultView?: unknown; body?: unknown }
  return candidate.nodeType === 9 && candidate.body !== undefined
}
