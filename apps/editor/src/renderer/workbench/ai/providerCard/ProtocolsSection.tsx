/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ProtocolsSection — the editable view of `protocolMap`, the field that decides
 *  what a provider actually serves. One block per declared protocol, each in one
 *  of the two useful states: "discover from endpoint" (`[]`) or an explicit list.
 *  Undeclared protocols are not blocks at all — they live in the "Add protocol"
 *  picker, which is what an absent key means.
 *
 *  The declared list and the resolved models are shown as *one* list, not two.
 *  A separate read-only "here is what resolved" table would leave the user to
 *  guess how a line in the file relates to a row in the UI; instead each declared
 *  ref carries the metadata it resolved to (name, family, rate), and rows that
 *  resolved to nothing simply show the bare wire name — the normal state for a
 *  model the knowledge base has never heard of.
 *
 *  `protocolMap` is replaced wholesale by `extends`, never merged, so the first
 *  edit on an inheriting entry writes the whole effective map down locally. That
 *  is the same thing the resolver would have computed, made explicit.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings2,
  Trash2,
  X,
} from 'lucide-react'
import {
  AI_WIRE_PROTOCOLS,
  composeModelId,
  localize,
  type AiConfigLayer,
  type AiModelConfiguration,
  type AiModelConfigurationValue,
  type AiModelKnowledge,
  type AiModelMetadata,
  type AiModelPricing,
  type AiProtocolMap,
  type AiProtocolModelRef,
  type AiProviderEntry,
  type AiWireProtocol,
  type IAiModelService,
  type IDialogService,
} from '@universe-editor/platform'
import { Badge, Button, Checkbox, IconButton, Input, Select } from '@universe-editor/workbench-ui'
import {
  appendModelNames,
  declaredProtocols,
  mergeProbedSelection,
  refKnowledgeKey,
  refWireName,
  removeProtocol,
  setProtocolRefs,
  staticFirstProtocols,
} from '../../../../shared/ai/protocolMapEdit.js'
import { effectiveConnection, findInherited } from '../../../../shared/ai/providerInheritance.js'
import { aiConfigLayerLabel } from '../AiConfigScopeBar.js'
import { InheritanceNote } from './ConnectionFields.js'
import { ModelRefEditor } from './ModelRefEditor.js'
import { ProbeModelsDialog } from './ProbeModelsDialog.js'
import styles from '../AiSettingsEditor.module.css'

type ProtocolMode = 'discover' | 'static'

/**
 * What the model-configuration form shows: the effective value resolved through
 * the selected layer (schema defaults + lower layers + this layer), the raw
 * values actually stored in this layer, and the layer that supplied each key.
 */
export interface ModelConfigurationView {
  readonly effective: AiModelConfiguration
  readonly raw: AiModelConfiguration
  readonly sources: Readonly<Record<string, AiConfigLayer>>
}

interface ProtocolsSectionProps {
  readonly aiModel: IAiModelService
  readonly dialog: IDialogService
  readonly provider: AiProviderEntry
  readonly allProviders: readonly AiProviderEntry[]
  /** Every resolved model of this provider, unfiltered. */
  readonly models: readonly AiModelMetadata[]
  /**
   * True while the background endpoint enumeration is in flight. Discover blocks
   * show "fetching" instead of "none resolved" then; static blocks ignore it.
   */
  readonly modelsLoading: boolean
  readonly knowledge: Readonly<Record<string, AiModelKnowledge>>
  readonly filter: string
  readonly onChange: (map: AiProtocolMap | undefined) => void
  readonly onConfigure: (modelId: string, config: AiModelConfiguration) => Promise<void>
  readonly getConfiguration: (modelId: string) => Promise<ModelConfigurationView>
  /** Scope/target identity; changing it remounts model rows so drafts never leak across layers. */
  readonly configurationKey?: string
  /** True when this protocol block is collapsed; keyed per provider+protocol by the panel. */
  readonly isCollapsed: (protocol: AiWireProtocol) => boolean
  readonly onToggleCollapsed: (protocol: AiWireProtocol) => void
}

/**
 * Stable identity per declared model row: the wire name, with an occurrence
 * counter appended only when the same name is declared twice (a hand-edited
 * file). This doubles as the React key and as the `editing` identity, so an
 * index-shaped id would both remount every row below a removed one and move the
 * open editor to whichever row slid into that slot.
 */
export function protocolRowIds(
  protocol: AiWireProtocol,
  refs: readonly AiProtocolModelRef[],
): readonly string[] {
  const seen = new Map<string, number>()
  return refs.map((ref) => {
    const wire = refWireName(ref)
    const nth = seen.get(wire) ?? 0
    seen.set(wire, nth + 1)
    return `${protocol}#${wire}#${nth}`
  })
}

export function ProtocolsSection({
  aiModel,
  dialog,
  provider,
  allProviders,
  models,
  modelsLoading,
  knowledge,
  filter,
  onChange,
  onConfigure,
  getConfiguration,
  configurationKey,
  isCollapsed,
  onToggleCollapsed,
}: ProtocolsSectionProps) {
  const inherited = useMemo(
    () => findInherited(provider, allProviders, 'protocolMap'),
    [provider, allProviders],
  )
  // Stable identity matters: every commit callback closes over this, and the
  // `?? {}` fallback would otherwise mint a new object on each render.
  const effective: AiProtocolMap = useMemo(
    () => provider.protocolMap ?? inherited?.value ?? {},
    [provider.protocolMap, inherited],
  )
  const declared = useMemo(() => declaredProtocols(effective), [effective])
  // Display-only: static lists first, discover entries below — `declared`
  // keeps its own order for the last-protocol gate and the add picker.
  const ordered = useMemo(() => staticFirstProtocols(effective), [effective])
  const [probing, setProbing] = useState<AiWireProtocol | undefined>(undefined)
  const [adding, setAdding] = useState<AiWireProtocol | undefined>(undefined)
  const [addDraft, setAddDraft] = useState('')
  const [editing, setEditing] = useState<string | undefined>(undefined)

  const modelsByProtocol = useMemo(() => {
    const map = new Map<string, AiModelMetadata[]>()
    for (const model of models) {
      const list = map.get(model.protocol) ?? []
      list.push(model)
      map.set(model.protocol, list)
    }
    return map
  }, [models])

  const commit = useCallback(
    (next: AiProtocolMap) => {
      // An empty map on an inheriting entry is a meaningful override ("speak
      // nothing, whatever the parent says"); on a root entry it is just noise.
      const empty = Object.keys(next).length === 0
      onChange(empty && provider.extends === undefined ? undefined : next)
    },
    [onChange, provider.extends],
  )

  const setRefs = useCallback(
    (protocol: AiWireProtocol, refs: readonly AiProtocolModelRef[]) => {
      console.debug('aiModels: protocol refs', {
        provider: provider.id,
        protocol,
        count: refs.length,
      })
      commit(setProtocolRefs(effective, protocol, refs))
    },
    [commit, effective, provider.id],
  )

  const addProtocol = useCallback(
    (protocol: AiWireProtocol) => {
      commit(setProtocolRefs(effective, protocol, []))
    },
    [commit, effective],
  )

  const dropProtocol = useCallback(
    async (protocol: AiWireProtocol) => {
      if (declared.length === 1) {
        const { confirmed } = await dialog.confirm({
          message: localize(
            'aiModels.protocol.removeLastConfirm',
            'Remove the last protocol from {name}? The provider will serve no models until another protocol is added.',
            { name: provider.id },
          ),
          primaryButton: localize('aiModels.protocol.remove', 'Remove'),
          type: 'warning',
        })
        if (!confirmed) return
      }
      commit(removeProtocol(effective, protocol))
    },
    [commit, declared.length, dialog, effective, provider.id],
  )

  const setMode = useCallback(
    (protocol: AiWireProtocol, mode: ProtocolMode) => {
      if (mode === 'discover') {
        setRefs(protocol, [])
        return
      }
      // Switching to a static list with nothing to put in it is the exact moment
      // the endpoint should be asked, so the probe opens instead of an empty box.
      const current = effective[protocol] ?? []
      if (current.length === 0) setProbing(protocol)
    },
    [effective, setRefs],
  )

  const pinDiscovered = useCallback(
    (protocol: AiWireProtocol) => {
      const names = (modelsByProtocol.get(protocol) ?? []).map((m) => m.channelModel)
      if (names.length === 0) return
      setRefs(protocol, names)
    },
    [modelsByProtocol, setRefs],
  )

  const undeclared = AI_WIRE_PROTOCOLS.filter((p) => !declared.includes(p))
  const query = filter.trim().toLowerCase()

  const connection = useMemo(
    () => effectiveConnection(provider, allProviders),
    [provider, allProviders],
  )
  // The probe dialog re-runs its request whenever this changes, so it may not be
  // rebuilt on every render — only when the declared list for that protocol does.
  const probeDeclared = useMemo(
    () => (probing === undefined ? [] : (effective[probing] ?? []).map(refWireName)),
    [effective, probing],
  )

  /**
   * Offered in both modes on purpose. Typing a name while in discover mode is the
   * only way to reach a static list without a reachable endpoint — an offline or
   * key-less gateway would otherwise have no path out of "ask every launch".
   */
  const addModelControl = (protocol: AiWireProtocol, refs: readonly AiProtocolModelRef[]) =>
    adding === protocol ? (
      <Input
        autoFocus
        className={styles['modelFilter']}
        value={addDraft}
        placeholder={localize('aiModels.protocol.addModel.placeholder', 'Wire model name…')}
        aria-label={localize('aiModels.protocol.addModel', 'Add model')}
        onChange={(e) => setAddDraft(e.target.value)}
        onBlur={() => {
          setAdding(undefined)
          setAddDraft('')
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            const next = appendModelNames(refs, [addDraft])
            setAddDraft('')
            if (next !== refs) setRefs(protocol, next)
          } else if (e.key === 'Escape') {
            setAddDraft('')
            e.currentTarget.blur()
          }
        }}
      />
    ) : (
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setAddDraft('')
          setAdding(protocol)
        }}
      >
        <Plus size={14} strokeWidth={2} className={styles['btnIcon'] ?? ''} />
        {localize('aiModels.protocol.addModel', 'Add model')}
      </Button>
    )

  return (
    <div className={styles['field']} data-testid="ai-protocols-section">
      <InheritanceNote
        own={provider.protocolMap !== undefined}
        inheritedFrom={inherited?.from}
        onRevert={() => onChange(undefined)}
      />

      {declared.length === 0 ? (
        <div className={styles['noModels']}>
          {localize(
            'aiModels.protocols.empty',
            'No protocol declared — this provider serves no models. Add one below.',
          )}
        </div>
      ) : (
        ordered.map((protocol) => {
          const refs = effective[protocol] ?? []
          const rowIds = protocolRowIds(protocol, refs)
          const mode: ProtocolMode = refs.length === 0 ? 'discover' : 'static'
          const resolved = modelsByProtocol.get(protocol) ?? []
          const collapsed = isCollapsed(protocol)
          const summaryCount = mode === 'discover' ? resolved.length : refs.length
          return (
            <div
              key={protocol}
              className={styles['protocolBlock']}
              data-testid={`ai-protocol-${protocol}`}
            >
              <div className={styles['protocolHeaderRow']}>
                <button
                  type="button"
                  className={styles['protocolToggle']}
                  data-testid={`ai-protocol-toggle-${protocol}`}
                  aria-expanded={!collapsed}
                  aria-label={localize('aiModels.protocol.toggle', 'Toggle {protocol} models', {
                    protocol,
                  })}
                  onClick={() => onToggleCollapsed(protocol)}
                >
                  {collapsed ? (
                    <ChevronRight size={14} strokeWidth={1.75} className={styles['cardIcon']} />
                  ) : (
                    <ChevronDown size={14} strokeWidth={1.75} className={styles['cardIcon']} />
                  )}
                  <span className={styles['protocolName']}>{protocol}</span>
                  {protocol === 'openai-responses' && (
                    <span className={styles['agentOnlyBadge']}>
                      {localize('aiModels.entry.agentOnly', 'Agent-only')}
                    </span>
                  )}
                  {summaryCount > 0 && (
                    <span className={styles['protocolSummary']}>
                      {localize('aiModels.protocol.modelCount', '{count} models', {
                        count: summaryCount,
                      })}
                    </span>
                  )}
                </button>
                <Select
                  className={styles['protocolMode'] ?? ''}
                  value={mode}
                  aria-label={localize('aiModels.protocol.mode', 'Model list mode')}
                  data-testid={`ai-protocol-mode-${protocol}`}
                  options={[
                    {
                      value: 'discover',
                      label: localize('aiModels.protocol.discover', 'Discover from endpoint'),
                    },
                    {
                      value: 'static',
                      label: localize('aiModels.protocol.static', 'Static list'),
                    },
                  ]}
                  onChange={(next) => setMode(protocol, next as ProtocolMode)}
                />
                <IconButton
                  label={localize('aiModels.protocol.removeLabel', 'Remove protocol {protocol}', {
                    protocol,
                  })}
                  onClick={() => void dropProtocol(protocol)}
                >
                  <Trash2 size={14} strokeWidth={1.75} />
                </IconButton>
              </div>

              {!collapsed &&
                (mode === 'discover' ? (
                  <>
                    <div className={styles['protocolHint']}>
                      {localize(
                        'aiModels.protocol.discover.hint',
                        'The endpoint is asked for its model list every launch. Pin it to keep working offline and to review changes.',
                      )}
                    </div>
                    <ModelList>
                      {resolved
                        .filter((m) => matches(m.channelModel, m.name, m.family, query))
                        .map((model) => (
                          <ModelRow
                            key={`${model.id}|${configurationKey ?? ''}`}
                            wireName={model.channelModel}
                            model={model}
                            onConfigure={onConfigure}
                            getConfiguration={getConfiguration}
                          />
                        ))}
                    </ModelList>
                    {resolved.length === 0 && (
                      <div className={styles['noModels']}>
                        {modelsLoading
                          ? localize(
                              'aiModels.protocol.discover.loading',
                              'Fetching the model list from the endpoint…',
                            )
                          : localize(
                              'aiModels.entry.noModels',
                              'No models resolved for this protocol.',
                            )}
                      </div>
                    )}
                    <div className={styles['protocolActions']}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={resolved.length === 0}
                        onClick={() => pinDiscovered(protocol)}
                      >
                        <Pin size={14} strokeWidth={1.75} className={styles['btnIcon'] ?? ''} />
                        {resolved.length === 0 && modelsLoading
                          ? localize('aiModels.protocol.pin.loading', 'Pin models to a static list')
                          : localize(
                              'aiModels.protocol.pin',
                              'Pin {count} models to a static list',
                              { count: resolved.length },
                            )}
                      </Button>
                      {addModelControl(protocol, refs)}
                    </div>
                  </>
                ) : (
                  <>
                    <ModelList>
                      {refs.map((ref, index) => {
                        const wire = refWireName(ref)
                        const key = refKnowledgeKey(ref)
                        const model = models.find(
                          (m) => m.id === composeModelId(provider.id, protocol, wire),
                        )
                        const rowId = rowIds[index] ?? `${protocol}#${wire}`
                        if (!matches(wire, model?.name, model?.family, query)) return null
                        if (editing === rowId) {
                          return (
                            <li key={rowId} className={styles['modelRow']}>
                              <ModelRefEditor
                                value={ref}
                                knowledge={knowledge}
                                onCancel={() => setEditing(undefined)}
                                onCommit={(next) => {
                                  setEditing(undefined)
                                  setRefs(
                                    protocol,
                                    refs.map((r, i) => (i === index ? next : r)),
                                  )
                                }}
                              />
                            </li>
                          )
                        }
                        return (
                          <ModelRow
                            key={`${rowId}|${configurationKey ?? ''}`}
                            wireName={wire}
                            knowledgeRef={key !== wire ? key : undefined}
                            model={model}
                            onEdit={() => setEditing(rowId)}
                            onRemove={() =>
                              setRefs(
                                protocol,
                                refs.filter((_, i) => i !== index),
                              )
                            }
                            onConfigure={onConfigure}
                            getConfiguration={getConfiguration}
                          />
                        )
                      })}
                    </ModelList>
                    <div className={styles['protocolActions']}>
                      {addModelControl(protocol, refs)}
                      <Button size="sm" variant="ghost" onClick={() => setProbing(protocol)}>
                        <Search size={14} strokeWidth={1.75} className={styles['btnIcon'] ?? ''} />
                        {localize('aiModels.protocol.probe', 'Probe endpoint…')}
                      </Button>
                    </div>
                  </>
                ))}
            </div>
          )
        })
      )}

      {undeclared.length > 0 && (
        <div className={styles['protocolActions']}>
          <Select
            className={styles['protocolMode'] ?? ''}
            value=""
            aria-label={localize('aiModels.protocol.add', 'Add protocol')}
            data-testid="ai-add-protocol"
            options={[
              { value: '', label: localize('aiModels.protocol.add', 'Add protocol') },
              ...undeclared.map((p) => ({ value: p, label: p })),
            ]}
            onChange={(next) => {
              if (next !== '') addProtocol(next as AiWireProtocol)
            }}
          />
        </div>
      )}

      {probing !== undefined && (
        <ProbeModelsDialog
          aiModel={aiModel}
          provider={provider}
          protocol={probing}
          connection={connection}
          declared={probeDeclared}
          onClose={() => setProbing(undefined)}
          onConfirm={(names, offered) => {
            const protocol = probing
            setProbing(undefined)
            setRefs(protocol, mergeProbedSelection(effective[protocol] ?? [], offered, names))
          }}
        />
      )}
    </div>
  )
}

function matches(
  wireName: string,
  name: string | undefined,
  family: string | undefined,
  query: string,
): boolean {
  if (query === '') return true
  return (
    wireName.toLowerCase().includes(query) ||
    (name?.toLowerCase().includes(query) ?? false) ||
    (family?.toLowerCase().includes(query) ?? false)
  )
}

function ModelList({ children }: { readonly children: ReactNode }) {
  return <ul className={styles['modelList']}>{children}</ul>
}

/** Schema-driven form controls edit scalars only; nested values stay in the raw layer. */
function scalarDraft(config: AiModelConfiguration): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
    }
  }
  return out
}

interface ModelRowProps {
  readonly wireName: string
  readonly knowledgeRef?: string | undefined
  readonly model: AiModelMetadata | undefined
  readonly onEdit?: (() => void) | undefined
  readonly onRemove?: (() => void) | undefined
  readonly onConfigure: (modelId: string, config: AiModelConfiguration) => Promise<void>
  readonly getConfiguration: (modelId: string) => Promise<ModelConfigurationView>
}

function ModelRow({
  wireName,
  knowledgeRef,
  model,
  onEdit,
  onRemove,
  onConfigure,
  getConfiguration,
}: ModelRowProps) {
  const [expanded, setExpanded] = useState(false)
  const [view, setView] = useState<ModelConfigurationView | undefined>(undefined)
  const [draft, setDraft] = useState<Record<string, string | number | boolean>>({})
  const requestRef = useRef(0)
  const aliveRef = useRef(true)
  const schema = model?.configurationSchema
  const hasSchema = schema !== undefined && Object.keys(schema).length > 0

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      requestRef.current++
    }
  }, [])

  const toggleConfigure = useCallback(async () => {
    if (model === undefined) return
    if (expanded) {
      setExpanded(false)
      return
    }
    const seq = ++requestRef.current
    try {
      const next = await getConfiguration(model.id)
      if (!aliveRef.current || seq !== requestRef.current) return
      setView(next)
      setDraft(scalarDraft(next.effective))
      setExpanded(true)
    } catch (error) {
      console.debug('aiModels: model configuration read failed', error)
    }
  }, [expanded, getConfiguration, model])

  const setField = useCallback((key: string, value: string | number | boolean) => {
    setDraft((current) => ({ ...current, [key]: value }))
  }, [])

  const save = useCallback(() => {
    if (model === undefined || view === undefined) return
    const cleaned: Record<string, AiModelConfigurationValue> = {}
    for (const [key, value] of Object.entries(view.raw)) {
      if (value !== '') cleaned[key] = value
    }
    for (const [key, value] of Object.entries(draft)) {
      if (Object.is(value, view.effective[key])) continue
      if (value === '') delete cleaned[key]
      else cleaned[key] = value
    }
    void onConfigure(model.id, cleaned).then(
      () => {
        if (aliveRef.current) setExpanded(false)
      },
      (error) => {
        console.debug('aiModels: model configuration save failed', error)
      },
    )
  }, [draft, model, onConfigure, view])

  return (
    <li className={styles['modelRow']}>
      <div className={styles['modelMain']}>
        <span className={styles['modelName']}>{model?.name ?? wireName}</span>
        {model !== undefined && model.name !== wireName && (
          <span className={styles['modelWire']}>{wireName}</span>
        )}
        {knowledgeRef !== undefined && (
          <span className={styles['modelWire']}>
            {localize('aiModels.model.viaRef', '→ {ref}', { ref: knowledgeRef })}
          </span>
        )}
        {model !== undefined && <span className={styles['modelFamily']}>{model.family}</span>}
        {model === undefined ? (
          <Badge
            data-tooltip={localize(
              'aiModels.model.unknownTooltip',
              'Declared here but not in the knowledge base — it still works, just without metadata.',
            )}
          >
            {localize('aiModels.model.unknown', 'No metadata')}
          </Badge>
        ) : (
          <RateBadge pricing={model.pricing} />
        )}
        <span className={styles['spacer']} />
        {hasSchema && (
          <IconButton
            label={localize('aiModels.configure', 'Configure model')}
            active={expanded}
            onClick={() => void toggleConfigure()}
          >
            <Settings2 size={15} strokeWidth={1.75} />
          </IconButton>
        )}
        {onEdit !== undefined && (
          <IconButton
            label={localize('aiModels.model.edit', 'Edit model declaration')}
            onClick={onEdit}
          >
            <Pencil size={15} strokeWidth={1.75} />
          </IconButton>
        )}
        {onRemove !== undefined && (
          <IconButton
            label={localize('aiModels.model.remove', 'Remove model from the list')}
            onClick={onRemove}
          >
            <X size={15} strokeWidth={1.75} />
          </IconButton>
        )}
      </div>

      {expanded && model !== undefined && schema !== undefined && view !== undefined && (
        <div className={styles['configForm']}>
          {Object.entries(schema).map(([key, prop]) => {
            const value = draft[key]
            const source = view.sources[key]
            const inherited =
              view.raw[key] === undefined &&
              source !== undefined &&
              Object.is(value, view.effective[key])
            let control: JSX.Element
            if (prop.type === 'enum' && prop.enum) {
              control = (
                <Select
                  value={String(value ?? '')}
                  aria-label={key}
                  options={[
                    { value: '', label: localize('aiModels.config.unset', '(default)') },
                    ...prop.enum.map((opt) => ({ value: opt, label: opt })),
                  ]}
                  onChange={(next) => setField(key, next)}
                />
              )
            } else if (prop.type === 'boolean') {
              control = (
                <Checkbox
                  checked={Boolean(value)}
                  aria-label={key}
                  onChange={(checked) => setField(key, checked)}
                />
              )
            } else if (prop.type === 'number') {
              control = (
                <Input
                  type="number"
                  value={value === undefined ? '' : String(value)}
                  aria-label={key}
                  onChange={(e) => {
                    const raw = e.target.value
                    const n = Number(raw)
                    setField(key, raw === '' || Number.isNaN(n) ? '' : n)
                  }}
                />
              )
            } else {
              control = (
                <Input
                  value={value === undefined ? '' : String(value)}
                  aria-label={key}
                  onChange={(e) => setField(key, e.target.value)}
                />
              )
            }
            return (
              <div key={key} className={styles['configRow']}>
                <div className={styles['configMeta']}>
                  <span className={styles['configKey']}>{key}</span>
                  {inherited && (
                    <span
                      className={styles['configInherited']}
                      data-testid={`ai-model-config-inherited-${key}`}
                    >
                      {localize('aiModels.config.inherited', 'Inherited: {value} ({layer})', {
                        value: String(view.effective[key] ?? ''),
                        layer: aiConfigLayerLabel(source),
                      })}
                    </span>
                  )}
                  {prop.description && (
                    <span className={styles['configDesc']}>{prop.description}</span>
                  )}
                </div>
                <div className={styles['configControl']}>{control}</div>
              </div>
            )
          })}
          <div className={styles['configActions']}>
            <Button size="sm" onClick={save}>
              {localize('aiModels.config.save', 'Save')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setExpanded(false)}>
              {localize('aiModels.config.cancel', 'Cancel')}
            </Button>
          </div>
        </div>
      )}
    </li>
  )
}

function RateBadge({ pricing }: { readonly pricing: AiModelPricing | undefined }) {
  if (pricing !== undefined) {
    const symbol = pricing.currency === 'CNY' ? '¥' : '$'
    return <Badge tone="accent">{`${symbol}${pricing.input} / ${symbol}${pricing.output}`}</Badge>
  }
  return (
    <Badge
      data-tooltip={localize(
        'aiModels.rate.unknownTooltip',
        'No pricing source is configured for this provider (or this model is not in it).',
      )}
    >
      {localize('aiModels.rate.unknown', 'Rate unknown')}
    </Badge>
  )
}
