/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Per-row control for the settings editor, dispatched on the JSON-schema
 *  shape: enum → themed Select, boolean → Checkbox, number/string → Input.
 *  All controls commit "write the default = reset" (undefined) so the key is
 *  deleted from the layer instead of pinning a copy of the default value.
 *--------------------------------------------------------------------------------------------*/

import { memo, useEffect, useState, type JSX } from 'react'
import { localize, type IConfigurationPropertySchema } from '@universe-editor/platform'
import { Checkbox, Input, Select } from '@universe-editor/workbench-ui'

interface ControlProps {
  configKey: string
  schema: IConfigurationPropertySchema
  value: unknown
  /**
   * Effective default (schema default, possibly overridden at build time).
   * Compared against on commit so typing the default resets the key instead of
   * pinning a copy of it — must not be read off `schema.default`, which ignores
   * product overrides.
   */
  defaultValue: unknown
  /**
   * Whether selecting the default may delete this layer's key: true only when
   * the value inherited from lower layers is already the default. Otherwise a
   * reset would leave a lower-scope override in effect, so the default must be
   * written explicitly to override it.
   */
  canResetToDefault?: boolean
  onCommit: (value: unknown) => void
}

function EnumControl({
  schema,
  value,
  defaultValue,
  canResetToDefault = true,
  onCommit,
}: ControlProps): JSX.Element {
  const options = (schema.enum ?? []).map((opt) => {
    const str = String(opt)
    const label = schema.enumItemLabels?.[str] ?? str
    return {
      value: str,
      label:
        opt === defaultValue ? `${label} (${localize('settings.defaultBadge', 'default')})` : label,
      text: str,
    }
  })
  return (
    <Select
      value={String(value ?? '')}
      options={options}
      onChange={(v) => onCommit(canResetToDefault && v === String(defaultValue) ? undefined : v)}
      aria-label={localize('settings.control.ariaLabel', 'Setting value')}
    />
  )
}

function BooleanControl({
  value,
  defaultValue,
  canResetToDefault = true,
  onCommit,
}: ControlProps): JSX.Element {
  return (
    <Checkbox
      checked={Boolean(value)}
      onChange={(checked) =>
        onCommit(canResetToDefault && checked === defaultValue ? undefined : checked)
      }
    />
  )
}

function NumberControl({
  value,
  schema,
  defaultValue,
  canResetToDefault = true,
  onCommit,
}: ControlProps): JSX.Element {
  // Draft state so typing intermediates ('', '1.') never commit garbage; the
  // committed value flows back in as a normal render prop. An empty draft is
  // held until blur — committing the reset immediately would snap the field
  // back to the default while the user is mid-edit.
  const [draft, setDraft] = useState<string | undefined>(undefined)
  useEffect(() => {
    setDraft(undefined)
  }, [value])

  return (
    <Input
      type="number"
      value={draft ?? String(value ?? '')}
      {...(schema.minimum !== undefined ? { min: schema.minimum } : {})}
      {...(schema.maximum !== undefined ? { max: schema.maximum } : {})}
      onChange={(e) => {
        const raw = e.target.value
        setDraft(raw)
        if (raw === '') return
        const n = Number(raw)
        if (!Number.isNaN(n)) {
          onCommit(canResetToDefault && n === defaultValue ? undefined : n)
        }
      }}
      onBlur={() => {
        if (draft === '') onCommit(canResetToDefault ? undefined : defaultValue)
      }}
    />
  )
}

function StringControl({
  value,
  defaultValue,
  canResetToDefault = true,
  onCommit,
}: ControlProps): JSX.Element {
  const [draft, setDraft] = useState<string | undefined>(undefined)
  useEffect(() => {
    setDraft(undefined)
  }, [value])

  return (
    <Input
      type="text"
      value={draft ?? String(value ?? '')}
      onChange={(e) => {
        const raw = e.target.value
        setDraft(raw)
        onCommit(canResetToDefault && raw === String(defaultValue ?? '') ? undefined : raw)
      }}
    />
  )
}

export const SettingsRowControl = memo(function SettingsRowControl(props: ControlProps) {
  const { configKey, schema } = props
  return (
    <div data-testid={`setting-control-${configKey}`}>
      {Array.isArray(schema.enum) && schema.enum.length > 0 ? (
        <EnumControl {...props} />
      ) : schema.type === 'boolean' ? (
        <BooleanControl {...props} />
      ) : schema.type === 'number' || schema.type === 'integer' ? (
        <NumberControl {...props} />
      ) : schema.type === 'string' ? (
        <StringControl {...props} />
      ) : (
        <span>{localize('settings.readonly', 'Not editable in form view')}</span>
      )}
    </div>
  )
})
