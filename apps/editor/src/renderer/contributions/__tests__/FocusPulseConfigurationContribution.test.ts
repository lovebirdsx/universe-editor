import { ConfigurationRegistry, type IConfigurationNode } from '@universe-editor/platform'
import { afterEach, describe, expect, it } from 'vitest'
import { FOCUS_PULSE_ENABLED_SETTING } from '../../services/focus/focusPulseSettings.js'
import { FocusPulseConfigurationContribution } from '../FocusPulseConfigurationContribution.js'

function findNode(): IConfigurationNode | undefined {
  return ConfigurationRegistry.getConfigurationNodes().find(
    (node) => node.id === 'workbench.focusPulse',
  )
}

describe('FocusPulseConfigurationContribution', () => {
  let contribution: FocusPulseConfigurationContribution | undefined

  afterEach(() => {
    contribution?.dispose()
    contribution = undefined
  })

  it('registers workbench.focusPulse.enabled as an enabled-by-default boolean', () => {
    contribution = new FocusPulseConfigurationContribution()

    const node = findNode()
    expect(node?.title).toBe('焦点高亮')
    expect(node?.properties[FOCUS_PULSE_ENABLED_SETTING]).toMatchObject({
      type: 'boolean',
      default: true,
    })
    expect(node?.properties[FOCUS_PULSE_ENABLED_SETTING]?.description?.length).toBeGreaterThan(0)
  })

  it('removes the configuration node on dispose', () => {
    contribution = new FocusPulseConfigurationContribution()
    expect(findNode()).toBeDefined()

    contribution.dispose()
    contribution = undefined
    expect(findNode()).toBeUndefined()
  })
})
