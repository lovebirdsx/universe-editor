import { describe, expect, it } from 'vitest'
import { readCodexLocalConfigMeta, withCodexLocalConfigMeta } from '../acpExtMethods.js'

describe('acpExtMethods codex localConfig meta', () => {
  it('reads only a plain-object _meta.codex.localConfig', () => {
    const local = { model: 'local-model' }
    expect(readCodexLocalConfigMeta({ codex: { localConfig: local } })).toBe(local)
    expect(readCodexLocalConfigMeta(undefined)).toBeUndefined()
    expect(readCodexLocalConfigMeta(null)).toBeUndefined()
    expect(readCodexLocalConfigMeta([])).toBeUndefined()
    expect(readCodexLocalConfigMeta({ codex: null })).toBeUndefined()
    expect(readCodexLocalConfigMeta({ codex: [] })).toBeUndefined()
    expect(readCodexLocalConfigMeta({ codex: { localConfig: null } })).toBeUndefined()
    expect(readCodexLocalConfigMeta({ codex: { localConfig: [] } })).toBeUndefined()
    expect(readCodexLocalConfigMeta({ codex: { localConfig: 'bad' } })).toBeUndefined()
  })

  it('stamps localConfig while preserving other meta fields', () => {
    const meta = { claudeCode: { disableSessionTitles: true }, extraModels: ['m1'] }
    const local = { model: 'local-model' }
    expect(withCodexLocalConfigMeta(meta, local)).toEqual({
      claudeCode: { disableSessionTitles: true },
      extraModels: ['m1'],
      codex: { localConfig: local },
    })
  })

  it('keeps an explicit caller-provided localConfig and existing codex keys', () => {
    const explicit = { model: 'caller-model' }
    const meta = { codex: { localConfig: explicit, modelKnownInCatalog: true } }
    const result = withCodexLocalConfigMeta(meta, { model: 'disk-model' })
    expect(result).toBe(meta)
    expect(result['codex']).toEqual({ localConfig: explicit, modelKnownInCatalog: true })
  })

  it('ignores empty and malformed payloads', () => {
    const meta = { extraModels: ['m1'] }
    for (const bad of [undefined, null, [], 'bad', 42, {}]) {
      expect(withCodexLocalConfigMeta(meta, bad)).toBe(meta)
    }
  })
})
