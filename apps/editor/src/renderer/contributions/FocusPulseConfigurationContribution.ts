/*---------------------------------------------------------------------------------------------
 *  workbench.focusPulse.* settings. BlockStartup so the Settings editor sees the
 *  schema before the first focus change can pulse.
 *--------------------------------------------------------------------------------------------*/

import {
  ConfigurationRegistry,
  Disposable,
  localize,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import { FOCUS_PULSE_ENABLED_SETTING } from '../services/focus/focusPulseSettings.js'

export class FocusPulseConfigurationContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor() {
    super()
    this._register(
      ConfigurationRegistry.registerConfiguration({
        id: 'workbench.focusPulse',
        title: localize('settings.workbench.focusPulse', '焦点高亮'),
        properties: {
          [FOCUS_PULSE_ENABLED_SETTING]: {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.workbench.focusPulse.enabled',
              'Play a brief highlight on the border of a view or editor group when it receives focus. Ignored when the system requests reduced motion.',
            ),
          },
        },
      }),
    )
  }
}
