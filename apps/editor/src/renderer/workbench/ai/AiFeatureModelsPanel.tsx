/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AiFeatureModelsPanel — the "Feature models" category of the AI settings editor.
 *  Lists each AI feature (chat / inline completion / commit message / session
 *  title) with the model it uses. Every row edits the layer selected in the
 *  scope bar (global, workspace, local); a row without a value in that layer
 *  reports what it inherits and which layer supplies the effective value.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, GitCommitHorizontal, Heading, WandSparkles, X, type LucideIcon } from 'lucide-react'
import {
  bareModelName,
  IAiModelService,
  IQuickInputService,
  localize,
  parseModelRef,
  type AiActiveModelKind,
  type AiConfigLayer,
  type AiLayerSettings,
  type AiModelMetadata,
} from '@universe-editor/platform'
import { Badge, IconButton } from '@universe-editor/workbench-ui'
import { useService } from '../useService.js'
import { buildModelPickItems } from '../../actions/aiModelPickItems.js'
import {
  AiConfigScopeBar,
  aiConfigLayerLabel,
  settingsTargetFor,
  useAiConfigScope,
} from './AiConfigScopeBar.js'
import styles from './AiSettingsEditor.module.css'

interface FeatureDef {
  readonly id: string
  readonly kind: AiActiveModelKind
  readonly icon: LucideIcon
  readonly label: string
  readonly description: string
}

const LAYER_ORDER: Readonly<Record<AiConfigLayer, number>> = {
  global: 0,
  workspace: 1,
  local: 2,
}

const FEATURES: readonly FeatureDef[] = [
  {
    id: 'chat',
    kind: 'chat',
    icon: Bot,
    label: localize('aiFeatures.chat', 'Chat'),
    description: localize(
      'aiFeatures.chat.desc',
      'Model used by agent sessions and chat completions.',
    ),
  },
  {
    id: 'inline',
    kind: 'inlineCompletion',
    icon: WandSparkles,
    label: localize('aiFeatures.inline', 'Inline Completion'),
    description: localize(
      'aiFeatures.inline.desc',
      'Model used for editor ghost-text suggestions (may be smaller / faster).',
    ),
  },
  {
    id: 'commit',
    kind: 'commit',
    icon: GitCommitHorizontal,
    label: localize('aiFeatures.commit', 'Commit Message'),
    description: localize('aiFeatures.commit.desc', 'Model used to generate Git commit messages.'),
  },
  {
    id: 'sessionTitle',
    kind: 'sessionTitle',
    icon: Heading,
    label: localize('aiFeatures.sessionTitle', 'Session Title'),
    description: localize(
      'aiFeatures.sessionTitle.desc',
      'Model used to generate friendly titles for agent sessions.',
    ),
  },
]

function findModel(
  models: readonly AiModelMetadata[],
  id: string | undefined,
): AiModelMetadata | undefined {
  if (!id) return undefined
  return models.find((m) => m.id === id)
}

/**
 * What a feature row shows on the right. Only a genuinely empty slot is "unset":
 * an id we can't resolve yet (enumeration still in flight) or can't resolve at
 * all (offline gateway, deleted model) is still a configuration, so the id is
 * decomposed back into its wire name rather than reported as missing.
 */
type FeatureValue =
  | { readonly kind: 'unset' }
  | {
      readonly kind: 'resolved' | 'pending' | 'unavailable'
      readonly name: string
      readonly providerId: string | undefined
    }

function resolveFeatureValue(
  id: string | undefined,
  models: readonly AiModelMetadata[],
  modelsLoading: boolean,
): FeatureValue {
  if (!id) return { kind: 'unset' }
  const model = findModel(models, id)
  if (model) return { kind: 'resolved', name: model.name, providerId: model.providerId }
  const ref = parseModelRef(id)
  return {
    kind: modelsLoading ? 'pending' : 'unavailable',
    name: ref ? bareModelName(id, ref.providerId, ref.protocol) : id,
    providerId: ref?.providerId,
  }
}

function featureName(
  id: string | undefined,
  models: readonly AiModelMetadata[],
  modelsLoading: boolean,
): string | undefined {
  const value = resolveFeatureValue(id, models, modelsLoading)
  return value.kind === 'unset' ? undefined : value.name
}

export function AiFeatureModelsPanel() {
  const aiModel = useService(IAiModelService)
  const quickInput = useService(IQuickInputService)
  const scope = useAiConfigScope()
  const scopeKey = `${scope.layer}|${scope.context?.authority ?? ''}|${scope.context?.cwd ?? ''}`

  const [models, setModels] = useState<readonly AiModelMetadata[]>([])
  const [layerSettings, setLayerSettings] = useState<
    { readonly key: string; readonly settings: AiLayerSettings } | undefined
  >(undefined)
  /**
   * True while a model enumeration is in flight. Rows use it to tell "we don't
   * know this model's name yet" apart from "this model is gone" — a hung
   * /v1/models can hold it for the full request timeout.
   */
  const [modelsLoading, setModelsLoading] = useState(true)

  /** Monotonic guard shared by the layer read and model enumeration of one reload. */
  const reloadTokenRef = useRef(0)
  /** Set on unmount; async reload continuations skip setState once it flips. */
  const disposedRef = useRef(false)

  useEffect(() => {
    disposedRef.current = false
    return () => {
      disposedRef.current = true
      reloadTokenRef.current++
    }
  }, [])

  const reload = useCallback(() => {
    const token = ++reloadTokenRef.current
    const key = scopeKey
    setModelsLoading(true)
    void aiModel
      .getLayerSettings(scope.layer, scope.context)
      .then((next) => {
        if (disposedRef.current || token !== reloadTokenRef.current) return
        setLayerSettings({ key, settings: next })
      })
      .catch((error) => {
        console.debug('aiFeatureModels: layer settings read failed', error)
      })
    void aiModel
      .getModels()
      .then((nextModels) => {
        if (disposedRef.current || token !== reloadTokenRef.current) return
        setModels(nextModels)
        setModelsLoading(false)
      })
      .catch((error) => {
        console.debug('aiFeatureModels: model enumeration failed', error)
        // A stale answer must not clear the flag: a newer reload is in flight.
        if (!disposedRef.current && token === reloadTokenRef.current) setModelsLoading(false)
      })
  }, [aiModel, scope.layer, scope.context, scopeKey])

  useEffect(() => {
    reload()
    const disposables = [
      aiModel.onDidChangeModels(() => void reload()),
      aiModel.onDidChangeActiveModel(() => void reload()),
      aiModel.onDidChangeInlineCompletionModel(() => void reload()),
      aiModel.onDidChangeCommitModel(() => void reload()),
      aiModel.onDidChangeSessionTitleModel(() => void reload()),
      aiModel.onDidChangeLayer(() => void reload()),
    ]
    return () => disposables.forEach((d) => d.dispose())
  }, [aiModel, reload])

  const pick = useCallback(
    async (feature: FeatureDef) => {
      try {
        const [available, current] = await Promise.all([
          aiModel.getModels(),
          aiModel.getLayerSettings(scope.layer, scope.context),
        ])
        if (disposedRef.current) return
        const currentId =
          current.activeModels[feature.kind] ?? current.effectiveActiveModels[feature.kind]?.modelId
        const picked = await quickInput.pick(buildModelPickItems(available, currentId), {
          id: `ai.features.pickModel.${feature.kind}`,
          placeholder: localize(
            'aiFeatures.pick.placeholder',
            'Select the {feature} model ({layer})',
            { feature: feature.label, layer: aiConfigLayerLabel(scope.layer) },
          ),
          matchOnDescription: true,
        })
        if (picked?.modelId === undefined) return
        await aiModel.setActiveModel(feature.kind, picked.modelId, settingsTargetFor(scope))
        reload()
      } catch (error) {
        console.debug('aiFeatureModels: pick failed', error)
      }
    },
    [aiModel, quickInput, scope, reload],
  )

  const clearOverride = useCallback(
    async (feature: FeatureDef) => {
      try {
        await aiModel.setActiveModel(feature.kind, undefined, settingsTargetFor(scope))
        reload()
      } catch (error) {
        console.debug('aiFeatureModels: clear override failed', error)
      }
    },
    [aiModel, scope, reload],
  )

  const currentSettings = layerSettings?.key === scopeKey ? layerSettings.settings : undefined

  return (
    <div className={styles['panel']} data-testid="ai-feature-models-panel">
      <AiConfigScopeBar scope={scope} />
      <ul className={styles['featureList']}>
        {FEATURES.map((feature) => {
          const rawId = currentSettings?.activeModels[feature.kind]
          const fullEffective = currentSettings?.effectiveActiveModels[feature.kind]
          const scopedEffective =
            fullEffective !== undefined &&
            LAYER_ORDER[fullEffective.source] <= LAYER_ORDER[scope.layer]
              ? fullEffective
              : undefined
          const effective =
            rawId !== undefined
              ? (scopedEffective ?? { modelId: rawId, source: scope.layer })
              : scopedEffective
          const rawValue = resolveFeatureValue(rawId, models, modelsLoading)
          const Icon = feature.icon
          const inheritedName =
            rawId === undefined && effective !== undefined
              ? featureName(effective.modelId, models, modelsLoading)
              : undefined
          return (
            <li key={feature.id} className={styles['featureItem']}>
              <div className={styles['featureRow']}>
                <button
                  type="button"
                  className={styles['featurePick'] ?? ''}
                  data-testid={`ai-feature-row-${feature.id}`}
                  onClick={() => void pick(feature)}
                >
                  <Icon size={18} strokeWidth={1.75} className={styles['featureIcon']} />
                  <div className={styles['featureMeta']}>
                    <span className={styles['featureName']}>{feature.label}</span>
                    <span className={styles['featureDesc']}>{feature.description}</span>
                  </div>
                  <div className={styles['featureValue']}>
                    {rawId !== undefined ? (
                      rawValue.kind === 'unset' ? null : (
                        <>
                          <span className={styles['featureModelName']}>{rawValue.name}</span>
                          {rawValue.providerId !== undefined && (
                            <Badge>{rawValue.providerId}</Badge>
                          )}
                          {rawValue.kind === 'unavailable' && (
                            <span className={styles['featureUnavailable']}>
                              {localize('aiFeatures.unavailable', 'Unavailable')}
                            </span>
                          )}
                        </>
                      )
                    ) : effective !== undefined ? (
                      <span className={styles['featureInherited']}>
                        {effective.source === 'global'
                          ? localize('aiFeatures.inheritGlobal', 'Inherited from Global: {model}', {
                              model: inheritedName ?? effective.modelId,
                            })
                          : localize(
                              'aiFeatures.inheritedFrom',
                              'Inherited from {source}: {model}',
                              {
                                source: aiConfigLayerLabel(effective.source),
                                model: inheritedName ?? effective.modelId,
                              },
                            )}
                      </span>
                    ) : (
                      <span className={styles['featureUnset']}>
                        {localize('aiFeatures.unset', 'Not set')}
                      </span>
                    )}
                    {effective !== undefined && (
                      <Badge>
                        <span data-testid={`ai-feature-source-${feature.id}`}>
                          {localize('aiFeatures.source', 'Effective: {source}', {
                            source: aiConfigLayerLabel(effective.source),
                          })}
                        </span>
                      </Badge>
                    )}
                  </div>
                </button>
                {scope.layer !== 'global' && rawId !== undefined && (
                  <IconButton
                    label={localize('aiFeatures.clearOverride', 'Clear layer override')}
                    data-testid={`ai-feature-clear-${feature.id}`}
                    onClick={() => void clearOverride(feature)}
                  >
                    <X size={15} strokeWidth={1.75} />
                  </IconButton>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
