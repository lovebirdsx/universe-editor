/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Registers the markdown.* settings: the preview's YAML frontmatter toggle,
 *  typography, LaTeX math rendering, the inline Mermaid diagram height cap, and
 *  the Mermaid render cache budget.
 *--------------------------------------------------------------------------------------------*/

import {
  ConfigurationRegistry,
  Disposable,
  IConfigurationService,
  IWorkbenchContribution,
  localize,
} from '@universe-editor/platform'
import {
  MERMAID_RENDER_CACHE_DEFAULT_MAX_MB,
  MERMAID_RENDER_CACHE_MAX_MAX_MB,
  MermaidRenderCache,
  resolveMermaidRenderCacheMaxSizeBytes,
} from '../workbench/markdown/mermaidRenderCache.js'

export const MERMAID_CACHE_MAX_SIZE_SETTING = 'markdown.mermaid.cacheMaxSizeMB'

export class MarkdownConfigurationContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor(@IConfigurationService private readonly _configuration: IConfigurationService) {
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
          [MERMAID_CACHE_MAX_SIZE_SETTING]: {
            type: 'number',
            default: MERMAID_RENDER_CACHE_DEFAULT_MAX_MB,
            minimum: 0,
            maximum: MERMAID_RENDER_CACHE_MAX_MAX_MB,
            description: localize(
              'settings.markdown.mermaid.cacheMaxSizeMB',
              'Maximum memory (in MB) for cached rendered Mermaid diagrams so switching tabs or scrolling back reuses them without re-rendering. Set to 0 to disable the cache.',
            ),
          },
          'markdown.preview.fontFamily': {
            type: 'string',
            default: '',
            description: localize(
              'settings.markdown.preview.fontFamily',
              'Controls the font family of the markdown preview. Leave empty to inherit `workbench.fontFamily`.',
            ),
          },
          'markdown.preview.fontSize': {
            type: 'number',
            default: 14,
            minimum: 8,
            maximum: 100,
            description: localize(
              'settings.markdown.preview.fontSize',
              'Controls the font size of the markdown preview in pixels.',
            ),
          },
          'markdown.preview.lineHeight': {
            type: 'number',
            default: 1.6,
            minimum: 0.6,
            maximum: 10,
            description: localize(
              'settings.markdown.preview.lineHeight',
              'Controls the line height of the markdown preview. This number is relative to the font size.',
            ),
          },
        },
      }),
    )
    this._applyMermaidRenderCacheMaxSize()
    this._register(
      this._configuration.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(MERMAID_CACHE_MAX_SIZE_SETTING)) {
          this._applyMermaidRenderCacheMaxSize()
        }
      }),
    )
  }

  private _applyMermaidRenderCacheMaxSize(): void {
    const raw = this._configuration.get<unknown>(MERMAID_CACHE_MAX_SIZE_SETTING)
    MermaidRenderCache.setMaxIdleBytes(resolveMermaidRenderCacheMaxSizeBytes(raw))
  }
}
