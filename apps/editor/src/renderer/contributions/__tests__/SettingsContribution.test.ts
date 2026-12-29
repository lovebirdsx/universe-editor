import { afterEach, describe, expect, it } from 'vitest'
import { ConfigurationRegistry } from '@universe-editor/platform'
import { SettingsContribution } from '../SettingsContribution.js'
import {
  DEFAULT_STARTUP_WARNING_DEVELOPMENT_THRESHOLD_MS,
  DEFAULT_STARTUP_WARNING_RELEASE_THRESHOLD_MS,
  STARTUP_WARNING_DEVELOPMENT_THRESHOLD_KEY,
  STARTUP_WARNING_ENABLED_KEY,
  STARTUP_WARNING_RELEASE_THRESHOLD_KEY,
} from '../../services/performance/startupPerformanceSettings.js'

describe('SettingsContribution', () => {
  let contribution: SettingsContribution | undefined

  afterEach(() => {
    contribution?.dispose()
    contribution = undefined
  })

  it('registers the workbench/editor/files nodes on construction', () => {
    contribution = new SettingsContribution()
    const ids = ConfigurationRegistry.getConfigurationNodes().map((n) => n.id)
    expect(ids).toContain('workbench')
    expect(ids).toContain('editor')
    expect(ids).toContain('files')
  })

  it('exposes sensible defaults via getDefaultValue', () => {
    contribution = new SettingsContribution()
    expect(ConfigurationRegistry.getDefaultValue('diffEditor.layout')).toBe('automatic')
    expect(ConfigurationRegistry.getDefaultValue('editor.fontSize')).toBe(14)
    expect(ConfigurationRegistry.getDefaultValue('editor.fontFamily')).toBe('Consolas')
    expect(ConfigurationRegistry.getDefaultValue('editor.tabSize')).toBe(4)
    expect(ConfigurationRegistry.getDefaultValue('editor.wordWrap')).toBe('off')
    expect(ConfigurationRegistry.getDefaultValue('editor.minimap.enabled')).toBe(true)
    // workbench.colorTheme's node (default 'Universe Dark') is owned by
    // ThemesContribution — it re-registers with the live theme enum.
    expect(ConfigurationRegistry.getDefaultValue('workbench.colorCustomizations')).toEqual({})
    expect(ConfigurationRegistry.getDefaultValue('workbench.fontFamily')).toBe(
      "'Roboto', system-ui, -apple-system, 'Segoe UI', sans-serif",
    )
    expect(ConfigurationRegistry.getDefaultValue('files.autoSave')).toBe('off')
    expect(ConfigurationRegistry.getDefaultValue('files.autoSaveDelay')).toBe(1000)
    expect(
      ConfigurationRegistry.getDefaultValue('terminal.integrated.autoSwitchInputMethodOnFocus'),
    ).toBe(false)
    expect(ConfigurationRegistry.getDefaultValue('files.nativeDialog.enable')).toBe(true)
    expect(ConfigurationRegistry.getDefaultValue('files.watcherExclude')).toEqual({
      '**/.git/objects/**': true,
      '**/.git/subtree-cache/**': true,
      '**/.hg/store/**': true,
    })
    expect(ConfigurationRegistry.getDefaultValue(STARTUP_WARNING_ENABLED_KEY)).toBe(
      import.meta.env.DEV,
    )
    expect(ConfigurationRegistry.getDefaultValue(STARTUP_WARNING_RELEASE_THRESHOLD_KEY)).toBe(
      DEFAULT_STARTUP_WARNING_RELEASE_THRESHOLD_MS,
    )
    expect(ConfigurationRegistry.getDefaultValue(STARTUP_WARNING_DEVELOPMENT_THRESHOLD_KEY)).toBe(
      DEFAULT_STARTUP_WARNING_DEVELOPMENT_THRESHOLD_MS,
    )
    expect(ConfigurationRegistry.getDefaultValue('performance.startupStatusBarThreshold')).toBe(
      undefined,
    )
  })

  it('dispose unregisters all nodes', () => {
    const local = new SettingsContribution()
    expect(ConfigurationRegistry.getConfigurationNodes().some((n) => n.id === 'workbench')).toBe(
      true,
    )
    local.dispose()
    const remaining = ConfigurationRegistry.getConfigurationNodes()
    expect(remaining.some((n) => n.id === 'workbench')).toBe(false)
    expect(remaining.some((n) => n.id === 'editor')).toBe(false)
    expect(remaining.some((n) => n.id === 'files')).toBe(false)
  })
})
