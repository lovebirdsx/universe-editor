import { afterEach, describe, expect, it } from 'vitest'
import { ConfigurationService, ConfigurationTarget } from '@universe-editor/platform'
import {
  MERMAID_RENDER_CACHE_DEFAULT_MAX_MB,
  MERMAID_RENDER_POOL_LIMITS,
  MermaidRenderCache,
} from '../../workbench/markdown/mermaidRenderCache.js'
import {
  MERMAID_CACHE_MAX_SIZE_SETTING,
  MarkdownConfigurationContribution,
} from '../MarkdownConfigurationContribution.js'

const MIB = 1024 * 1024
const DEFAULT_BYTES = MERMAID_RENDER_CACHE_DEFAULT_MAX_MB * MIB

afterEach(() => {
  MermaidRenderCache.setMaxIdleBytes(MERMAID_RENDER_POOL_LIMITS.maxIdleBytes)
})

describe('MarkdownConfigurationContribution', () => {
  it('registers the setting with a 64 MB default', () => {
    const config = new ConfigurationService()
    const contribution = new MarkdownConfigurationContribution(config)

    expect(config.get(MERMAID_CACHE_MAX_SIZE_SETTING)).toBe(64)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(DEFAULT_BYTES)

    contribution.dispose()
  })

  it('applies configured cache sizes and follows setting changes', () => {
    const config = new ConfigurationService()
    const contribution = new MarkdownConfigurationContribution(config)

    config.update(MERMAID_CACHE_MAX_SIZE_SETTING, 8, ConfigurationTarget.User)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(8 * MIB)

    config.update(MERMAID_CACHE_MAX_SIZE_SETTING, 0, ConfigurationTarget.User)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(0)

    config.update(MERMAID_CACHE_MAX_SIZE_SETTING, undefined, ConfigurationTarget.User)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(DEFAULT_BYTES)

    contribution.dispose()
  })

  it('falls back to the default for invalid values and clamps oversized ones', () => {
    const config = new ConfigurationService()
    const contribution = new MarkdownConfigurationContribution(config)

    config.update(MERMAID_CACHE_MAX_SIZE_SETTING, 'huge', ConfigurationTarget.User)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(DEFAULT_BYTES)

    config.update(MERMAID_CACHE_MAX_SIZE_SETTING, -5, ConfigurationTarget.User)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(DEFAULT_BYTES)

    config.update(MERMAID_CACHE_MAX_SIZE_SETTING, 999999, ConfigurationTarget.User)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(1024 * MIB)

    contribution.dispose()
  })

  it('stops reacting to settings changes after dispose', () => {
    const config = new ConfigurationService()
    const contribution = new MarkdownConfigurationContribution(config)
    contribution.dispose()

    config.update(MERMAID_CACHE_MAX_SIZE_SETTING, 1, ConfigurationTarget.User)
    expect(MermaidRenderCache.limits().maxIdleBytes).toBe(DEFAULT_BYTES)
  })
})
