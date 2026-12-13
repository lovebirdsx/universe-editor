/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Filtering Quick Picks (file / command / symbol / path input) default to
 *  English while free-text input boxes keep whatever IME the user had. The
 *  switch is a borrow, not a lock: Shift still switches to Chinese and closing
 *  the picker restores the input method active before it opened.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  IConfigurationService,
  IQuickInputService,
  IWorkbenchContribution,
} from '@universe-editor/platform'
import { IVimInputMethodService } from '../../shared/ipc/vimInputMethodService.js'
import { QuickInputService } from '../services/quickInput/QuickInputService.js'
import { borrowInputMethod, returnInputMethod } from '../services/inputMethod/vimInputMethod.js'

const AUTO_SWITCH_SETTING = 'quickInput.autoSwitchInputMethod'

export class QuickInputImeContribution extends Disposable implements IWorkbenchContribution {
  private readonly _owner = {}
  private _borrowed = false

  constructor(
    @IQuickInputService quickInput: IQuickInputService,
    @IVimInputMethodService private readonly _inputMethod: IVimInputMethodService,
    @IConfigurationService private readonly _config: IConfigurationService,
  ) {
    super()
    // `onDidChangeState` lives on the implementation, not the platform
    // interface; the portal subscribes the same way.
    const service = quickInput as QuickInputService
    this._register(service.onDidChangeState(() => this._sync(service)))
    this._register(
      this._config.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(AUTO_SWITCH_SETTING)) this._sync(service)
      }),
    )
    this._sync(service)
  }

  private _sync(service: QuickInputService): void {
    const wantsEnglish =
      service.currentState?.type === 'pick' &&
      this._config.get<boolean>(AUTO_SWITCH_SETTING) !== false
    if (wantsEnglish) {
      if (this._borrowed) return
      this._borrowed = true
      borrowInputMethod(this._owner, this._inputMethod)
      return
    }
    if (!this._borrowed) return
    this._borrowed = false
    returnInputMethod(this._owner, this._inputMethod)
  }

  override dispose(): void {
    if (this._borrowed) {
      this._borrowed = false
      returnInputMethod(this._owner, this._inputMethod)
    }
    super.dispose()
  }
}
