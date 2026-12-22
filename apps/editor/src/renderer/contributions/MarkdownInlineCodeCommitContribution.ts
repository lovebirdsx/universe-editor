/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Markdown inline-code commit hashes — a definition provider for backticked
 *  hashes (e.g. `f66a21592`). Returning a synthetic Git Graph target lets
 *  Monaco's F12 / Ctrl+Click flow hand off to EditorOpenerContribution, which
 *  opens the graph at that commit.
 *--------------------------------------------------------------------------------------------*/

import {
  ICommandService,
  IUriIdentityService,
  Disposable,
  URI,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import { ILanguageFeaturesService } from '../services/languageFeatures/LanguageFeaturesService.js'
import { findInlineCodeSpanAt } from '../services/languageFeatures/markdownInlineCodeSpan.js'
import {
  gitGraphCommitTargetUri,
  parseCommitHashReference,
} from '../services/gitGraph/commitHashReference.js'
import { resolveCommitReference } from '../services/gitGraph/resolveCommitReference.js'
import { IScmService } from '../services/extensions/ScmService.js'
import { MonacoLoader, type monaco } from '../workbench/editor/monaco/MonacoLoader.js'

export class MarkdownInlineCodeCommitContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor(
    @ILanguageFeaturesService private readonly _languageFeatures: ILanguageFeaturesService,
    @ICommandService private readonly _commands: ICommandService,
    @IScmService private readonly _scm: IScmService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
  ) {
    super()
    void MonacoLoader.ensureInitialized().then((monacoNs) => {
      if (this._store.isDisposed) return
      this._register(
        this._languageFeatures.registerDefinitionProvider('markdown', {
          provideDefinition: (model, position) =>
            this._provideDefinition(monacoNs, model, position),
        }),
      )
    })
  }

  private async _provideDefinition(
    monacoNs: typeof monaco,
    model: monaco.editor.ITextModel,
    position: monaco.Position,
  ): Promise<monaco.languages.Location[] | null> {
    if (model.isDisposed()) return null
    const span = findInlineCodeSpanAt(model.getValue(), position.lineNumber, position.column)
    if (!span) return null
    const ref = parseCommitHashReference(span.text)
    if (!ref) return null
    const resolution = await resolveCommitReference(
      { commands: this._commands, scm: this._scm, uriIdentity: this._uriIdentity },
      URI.parse(model.uri.toString()),
      ref,
    )
    if (resolution.status !== 'ok') return null
    return [
      {
        uri: monacoNs.Uri.parse(
          gitGraphCommitTargetUri(resolution.hash, resolution.repoRoot).toString(),
        ),
        range: {
          startLineNumber: span.lineNumber,
          startColumn: span.startColumn,
          endLineNumber: span.lineNumber,
          endColumn: span.endColumn,
        },
      },
    ]
  }
}
