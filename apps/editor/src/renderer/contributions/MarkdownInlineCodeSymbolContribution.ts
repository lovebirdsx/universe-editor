/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Markdown inline-code symbols — a definition provider for backticked names.
 *
 *  The markdown language plugin's definition provider handles link semantics
 *  (headings, reference definitions); this renderer-side provider adds the
 *  cross-language lookup the plugin cannot do (it has no access to other
 *  extensions' workspace symbol providers). Both providers are queried by
 *  Monaco, so links keep working unchanged and F12 / Ctrl+Click on `` `Foo` ``
 *  resolves through every registered workspace symbol provider.
 *--------------------------------------------------------------------------------------------*/

import {
  CancellationTokenSource,
  Disposable,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import { ILanguageFeaturesService } from '../services/languageFeatures/LanguageFeaturesService.js'
import { findInlineCodeSpanAt } from '../services/languageFeatures/markdownInlineCodeSpan.js'
import {
  isSymbolReference,
  resolveSymbolReference,
} from '../services/languageFeatures/symbolReference.js'
import { parseCommitHashReference } from '../services/gitGraph/commitHashReference.js'
import { MonacoLoader, type monaco } from '../workbench/editor/monaco/MonacoLoader.js'

export class MarkdownInlineCodeSymbolContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor(
    @ILanguageFeaturesService private readonly _languageFeatures: ILanguageFeaturesService,
  ) {
    super()
    void MonacoLoader.ensureInitialized().then(() => {
      if (this._store.isDisposed) return
      this._register(
        this._languageFeatures.registerDefinitionProvider('markdown', {
          provideDefinition: (model, position, token) =>
            this._provideDefinition(model, position, token),
        }),
      )
    })
  }

  private async _provideDefinition(
    model: monaco.editor.ITextModel,
    position: monaco.Position,
    token: monaco.CancellationToken,
  ): Promise<monaco.languages.Location[] | null> {
    if (model.isDisposed()) return null
    const span = findInlineCodeSpanAt(model.getValue(), position.lineNumber, position.column)
    if (!span || parseCommitHashReference(span.text) !== undefined) return null
    if (!isSymbolReference(span.text)) return null
    const entries = await this._resolve(span.text, token)
    if (token.isCancellationRequested || entries.length === 0) return null
    return entries.map((entry) => ({ uri: entry.uri, range: entry.range }))
  }

  /** Monaco and platform cancel tokens are structurally incompatible, so bridge
   *  the editor's token into the platform one the lookup expects. */
  private async _resolve(text: string, token: monaco.CancellationToken) {
    const source = new CancellationTokenSource()
    if (token.isCancellationRequested) source.cancel()
    const subscription = token.onCancellationRequested(() => source.cancel())
    try {
      return await resolveSymbolReference(this._languageFeatures, text, source.token)
    } finally {
      subscription.dispose()
      source.dispose()
    }
  }
}
