/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Registers the html.preview.* font settings. Unlike the markdown preview,
 *  these only override a page that does not set its own font: the injected
 *  styles live in a low-priority cascade layer.
 *--------------------------------------------------------------------------------------------*/

import {
  ConfigurationRegistry,
  Disposable,
  IWorkbenchContribution,
  localize,
} from '@universe-editor/platform'

export class HtmlConfigurationContribution extends Disposable implements IWorkbenchContribution {
  constructor() {
    super()
    this._register(
      ConfigurationRegistry.registerConfiguration({
        id: 'html',
        title: localize('settings.html', 'HTML'),
        properties: {
          'html.preview.fontFamily': {
            type: 'string',
            default: '',
            description: localize(
              'settings.html.preview.fontFamily',
              "Controls the font family of the HTML preview. Leave empty to keep the page's own font.",
            ),
          },
          'html.preview.fontSize': {
            type: 'number',
            default: 0,
            minimum: 0,
            maximum: 100,
            description: localize(
              'settings.html.preview.fontSize',
              "Controls the font size of the HTML preview in pixels. `0` keeps the page's own font size.",
            ),
          },
          'html.preview.lineHeight': {
            type: 'number',
            default: 0,
            minimum: 0,
            maximum: 10,
            description: localize(
              'settings.html.preview.lineHeight',
              "Controls the line height of the HTML preview, relative to the font size. `0` keeps the page's own line height.",
            ),
          },
        },
      }),
    )
  }
}
