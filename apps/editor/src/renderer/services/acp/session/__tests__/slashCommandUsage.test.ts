/*---------------------------------------------------------------------------------------------
 *  Tests for slashCommandUsage.ts — parsing, recording, ranking and sent-command
 *  matching for the PC prompt input's recently-used slash commands.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { AvailableCommand } from '@agentclientprotocol/sdk'
import {
  MAX_SLASH_COMMAND_USAGE_ENTRIES,
  matchSentSlashCommand,
  normalizeSlashCommandName,
  orderSlashCommandsByUsage,
  parseSlashCommandUsage,
  recordSlashCommandUsage,
} from '../slashCommandUsage.js'

const commands: readonly AvailableCommand[] = [
  { name: 'help', description: 'help' },
  { name: 'diff', description: 'show diff' },
  { name: 'clear', description: 'reset' },
]

describe('normalizeSlashCommandName', () => {
  it('trims and strips leading slashes while preserving the `$` skill prefix', () => {
    expect(normalizeSlashCommandName(' /diff ')).toBe('diff')
    expect(normalizeSlashCommandName('//$build')).toBe('$build')
  })
})

describe('parseSlashCommandUsage', () => {
  it('returns an empty list for malformed values', () => {
    expect(parseSlashCommandUsage(undefined)).toEqual([])
    expect(parseSlashCommandUsage(null)).toEqual([])
    expect(parseSlashCommandUsage('not-an-array')).toEqual([])
    expect(parseSlashCommandUsage({ length: 1 })).toEqual([])
  })

  it('filters non-strings and empty names, dedupes case-insensitively and preserves order', () => {
    expect(parseSlashCommandUsage(['/Diff', 42, '', '  ', '$build', 'diff', 'help'])).toEqual([
      'Diff',
      '$build',
      'help',
    ])
  })

  it('caps the list at the maximum entry count', () => {
    const raw = Array.from({ length: 80 }, (_, index) => `cmd-${index}`)
    expect(parseSlashCommandUsage(raw)).toHaveLength(MAX_SLASH_COMMAND_USAGE_ENTRIES)
  })
})

describe('recordSlashCommandUsage', () => {
  it('moves the command to the front and dedupes case-insensitively', () => {
    expect(recordSlashCommandUsage(['help', 'diff', 'clear'], '/DIFF')).toEqual([
      'DIFF',
      'help',
      'clear',
    ])
  })

  it('keeps `$` skill names intact and ignores empty names', () => {
    expect(recordSlashCommandUsage([], ' /$build ')).toEqual(['$build'])
    expect(recordSlashCommandUsage(['help'], ' / ')).toEqual(['help'])
  })

  it('caps the list at the maximum entry count', () => {
    let usage = recordSlashCommandUsage([], 'first')
    for (let index = 0; index < 60; index++) usage = recordSlashCommandUsage(usage, `cmd-${index}`)
    expect(usage).toHaveLength(MAX_SLASH_COMMAND_USAGE_ENTRIES)
    expect(usage[0]).toBe('cmd-59')
  })
})

describe('orderSlashCommandsByUsage', () => {
  it('returns the original array when nothing matches', () => {
    expect(orderSlashCommandsByUsage(commands, ['unknown'])).toBe(commands)
    expect(orderSlashCommandsByUsage(commands, [])).toBe(commands)
  })

  it('places recently used commands first and keeps the remaining agent order', () => {
    const ordered = orderSlashCommandsByUsage(commands, ['clear', 'help'])
    expect(ordered.map((command) => command.name)).toEqual(['clear', 'help', 'diff'])
  })

  it('matches names case-insensitively and with or without a leading slash', () => {
    const ordered = orderSlashCommandsByUsage(commands, ['/CLEAR'])
    expect(ordered.map((command) => command.name)).toEqual(['clear', 'help', 'diff'])
  })
})

describe('matchSentSlashCommand', () => {
  it('matches the first token with arguments, case-insensitively, preserving `$` skills', () => {
    expect(matchSentSlashCommand('/DIFF src/a.ts', commands)?.name).toBe('diff')
    const skills: readonly AvailableCommand[] = [{ name: '$build', description: 'build skill' }]
    expect(matchSentSlashCommand('/$build now', skills)?.name).toBe('$build')
  })

  it('returns undefined for non-commands, empty commands and unadvertised names', () => {
    expect(matchSentSlashCommand('hello', commands)).toBeUndefined()
    expect(matchSentSlashCommand('/diff', commands)?.name).toBe('diff')
    expect(matchSentSlashCommand('/', commands)).toBeUndefined()
    expect(matchSentSlashCommand('/nope now', commands)).toBeUndefined()
  })
})
