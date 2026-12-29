/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Filtering Quick Picks (file / command / symbol / path input) default to
 *  English while free-text input boxes keep whatever IME the user had. The
 *  switch is a borrow, not a lock: Shift still switches to Chinese and closing
 *  the picker restores the input method active before it opened.
 *
 *  When Vim's Quick Pick dual state is active, browsing (normal) is read-only
 *  list navigation and must stay English regardless of what the user picked in
 *  filter mode or `quickInput.autoSwitchInputMethod`. That layer is a temporary
 *  override on top of the borrow: leaving browse only removes the override and
 *  returns to the borrow policy, while closing the picker releases the override
 *  first and then restores what was active before it opened.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  IConfigurationService,
  IQuickInputService,
  IWorkbenchContribution,
  type Event as PlatformEvent,
} from '@universe-editor/platform'
import { IVimInputMethodService } from '../../shared/ipc/vimInputMethodService.js'
import { QuickInputService } from '../services/quickInput/QuickInputService.js'
import { IQuickPickVimService } from '../services/quickInput/quickPickVimService.js'
import {
  acquireEnglishOverride,
  borrowInputMethod,
  releaseEnglishOverride,
  returnInputMethod,
} from '../services/inputMethod/vimInputMethod.js'
import {
  getWorkbenchDocuments,
  onDidAddWorkbenchDocument,
  onDidRemoveWorkbenchDocument,
} from '../services/windows/workbenchDocuments.js'

const AUTO_SWITCH_SETTING = 'quickInput.autoSwitchInputMethod'

/** The workbench windows whose focus gates the browse English lock. */
export interface IQuickInputImeWindowSource {
  getDocuments(): readonly Document[]
  readonly onDidAddDocument: PlatformEvent<Document>
  readonly onDidRemoveDocument: PlatformEvent<Document>
}

const workbenchWindows: IQuickInputImeWindowSource = {
  getDocuments: getWorkbenchDocuments,
  onDidAddDocument: onDidAddWorkbenchDocument,
  onDidRemoveDocument: onDidRemoveWorkbenchDocument,
}

export class QuickInputImeContribution extends Disposable implements IWorkbenchContribution {
  private readonly _borrowOwner = {}
  private readonly _overrideOwner = {}
  private _borrowed = false
  private _overridden = false
  private _disposed = false
  private readonly _service: QuickInputService
  private readonly _documents = new Map<Document, { focused: boolean; dispose(): void }>()

  constructor(
    @IQuickInputService quickInput: IQuickInputService,
    @IQuickPickVimService private readonly _quickPickVim: IQuickPickVimService,
    @IVimInputMethodService private readonly _inputMethod: IVimInputMethodService,
    @IConfigurationService private readonly _config: IConfigurationService,
    windows: IQuickInputImeWindowSource = workbenchWindows,
  ) {
    super()
    // `onDidChangeState` lives on the implementation, not the platform
    // interface; the portal subscribes the same way.
    const service = (this._service = quickInput as QuickInputService)
    this._register(service.onDidChangeState(() => this._sync()))
    this._register(this._quickPickVim.onDidChangeBrowsing(() => this._sync()))
    this._register(
      this._config.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(AUTO_SWITCH_SETTING)) this._sync()
      }),
    )
    for (const doc of windows.getDocuments()) this._trackDocument(doc)
    this._register(windows.onDidAddDocument((doc) => this._trackDocument(doc)))
    this._register(windows.onDidRemoveDocument((doc) => this._untrackDocument(doc)))
    this._sync()
  }

  private _trackDocument(doc: Document): void {
    if (this._disposed || this._documents.has(doc)) return
    const win = doc.defaultView
    if (win === null) return
    const entry = { focused: doc.hasFocus(), dispose: () => {} }
    const onBlur = (): void => {
      entry.focused = false
      this._sync()
    }
    const onFocus = (): void => {
      entry.focused = true
      this._sync()
    }
    win.addEventListener('blur', onBlur)
    win.addEventListener('focus', onFocus)
    entry.dispose = () => {
      win.removeEventListener('blur', onBlur)
      win.removeEventListener('focus', onFocus)
    }
    this._documents.set(doc, entry)
    this._sync()
  }

  private _untrackDocument(doc: Document): void {
    const entry = this._documents.get(doc)
    if (entry === undefined) return
    this._documents.delete(doc)
    entry.dispose()
    this._sync()
  }

  /** Before any workbench document registers there is nothing to gate on. */
  private _windowFocused(): boolean {
    if (this._documents.size === 0) return true
    for (const entry of this._documents.values()) if (entry.focused) return true
    return false
  }

  private _sync(): void {
    if (this._disposed) return
    const state = this._service.currentState
    const pickerOpen = state?.type === 'pick'
    const browsing = pickerOpen && this._quickPickVim.isBrowsing()
    const wantsBorrow = pickerOpen && this._config.get<boolean>(AUTO_SWITCH_SETTING) !== false
    const wantsOverride = browsing && this._windowFocused()

    // Borrow is the base layer. Establish it before the override so leaving
    // browse lands back on the borrow session (not on the pre-picker state).
    if (!this._overridden && wantsBorrow && !this._borrowed) {
      this._borrowed = true
      borrowInputMethod(this._borrowOwner, this._inputMethod)
    }

    if (wantsOverride) {
      if (!this._overridden) {
        this._overridden = true
        acquireEnglishOverride(this._overrideOwner, this._inputMethod)
      }
    } else if (this._overridden) {
      this._overridden = false
      releaseEnglishOverride(this._overrideOwner, this._inputMethod)
    }

    // Changes to the borrow layer are deferred while an override sits on top
    // (setting up / returning a borrow would suspend or steal English under
    // browse). Once the override is released — or on blur, which releases it —
    // reconcile the base in the same pass, after releasing the override so a
    // picker close restores the pre-open method.
    if (this._overridden) return
    if (wantsBorrow) {
      if (!this._borrowed) {
        this._borrowed = true
        borrowInputMethod(this._borrowOwner, this._inputMethod)
      }
    } else if (this._borrowed) {
      this._borrowed = false
      returnInputMethod(this._borrowOwner, this._inputMethod)
    }
  }

  override dispose(): void {
    this._disposed = true
    for (const entry of this._documents.values()) entry.dispose()
    this._documents.clear()
    if (this._overridden) {
      this._overridden = false
      releaseEnglishOverride(this._overrideOwner, this._inputMethod)
    }
    if (this._borrowed) {
      this._borrowed = false
      returnInputMethod(this._borrowOwner, this._inputMethod)
    }
    super.dispose()
  }
}
