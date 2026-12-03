/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Registers the markdown.* settings: the preview's YAML frontmatter toggle,
 *  LaTeX math rendering, and the inline Mermaid diagram height cap.
 *--------------------------------------------------------------------------------------------*/

import {
  ConfigurationRegistry,
  Disposable,
  IWorkbenchContribution,
  localize,
} from '@universe-editor/platform'

export class MarkdownConfigurationContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor() {
    super()
    this._register(
      ConfigurationRegistry.registerConfiguration({
        id: 'markdown',
        title: localize('settings.markdown', 'Markdown'),
        properties: {
          'markdown.preview.renderYamlFrontmatter': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.markdown.preview.renderYamlFrontmatter',
              'Render YAML frontmatter (the `---` block at the top of a file) as a table in the markdown preview. When off, the frontmatter is hidden.',
            ),
          },
          'markdown.math.enabled': {
            type: 'boolean',
            default: true,
            description: localize(
              'settings.markdown.math.enabled',
              'Render LaTeX math (`$…$`, `$$…$$` and ```math fences) in the markdown preview.',
            ),
          },
          'markdown.math.macros': {
            type: 'object',
            default: {},
            additionalProperties: { type: 'string' },
            description: localize(
              'settings.markdown.math.macros',
              'Custom KaTeX macros available to every formula, keyed by macro name (e.g. { "\\RR": "\\mathbb{R}" }).',
            ),
          },
          'markdown.mermaid.maxHeight': {
            type: 'string',
            default: '',
            description: localize(
              'settings.markdown.mermaid.maxHeight',
              'Maximum height of an inline Mermaid diagram (e.g. "400px", "40vh"). Leave empty for no limit. Applies to the markdown preview and AI chat; the expanded full-screen view is unaffected.',
            ),
          },
        },
      }),
    )
  }
}
