/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Slash command usage — pure helpers for ranking recently sent agent commands.
 *--------------------------------------------------------------------------------------------*/

import type { AvailableCommand } from '@agentclientprotocol/sdk'

export const MAX_SLASH_COMMAND_USAGE_ENTRIES = 50

/** Wire names may or may not carry a leading slash; skills keep their `$` prefix. */
export function normalizeSlashCommandName(name: string): string {
  return name.trim().replace(/^\/+/, '')
}

function usageKey(name: string): string {
  return normalizeSlashCommandName(name).toLowerCase()
}

/** Stored newest-first: array order is the recency rank. */
export function parseSlashCommandUsage(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  const names: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const name = normalizeSlashCommandName(entry)
    const key = name.toLowerCase()
    if (name.length === 0 || seen.has(key)) continue
    seen.add(key)
    names.push(name)
    if (names.length >= MAX_SLASH_COMMAND_USAGE_ENTRIES) break
  }
  return names
}

/** Moves the just-sent command to the front, deduping case-insensitively. */
export function recordSlashCommandUsage(usage: readonly string[], name: string): readonly string[] {
  const normalized = normalizeSlashCommandName(name)
  if (normalized.length === 0) return usage
  const key = normalized.toLowerCase()
  const rest = usage.filter((entry) => usageKey(entry) !== key)
  return [normalized, ...rest].slice(0, MAX_SLASH_COMMAND_USAGE_ENTRIES)
}

/**
 * Recently sent commands first; untouched commands keep the agent order. A
 * finite rank for unused entries keeps the comparator free of `Infinity - Infinity`.
 */
export function orderSlashCommandsByUsage(
  commands: readonly AvailableCommand[],
  usage: readonly string[],
): readonly AvailableCommand[] {
  if (usage.length === 0 || commands.length < 2) return commands
  const rank = new Map<string, number>()
  for (const name of usage) {
    const key = usageKey(name)
    if (key.length > 0 && !rank.has(key)) rank.set(key, rank.size)
  }
  if (rank.size === 0) return commands
  const unusedRank = rank.size
  const entries = commands.map((command, index) => ({
    command,
    index,
    rank: rank.get(usageKey(command.name)) ?? unusedRank,
  }))
  if (entries.every((entry) => entry.rank === unusedRank)) return commands
  entries.sort((left, right) => left.rank - right.rank || left.index - right.index)
  return entries.map((entry) => entry.command)
}

/**
 * The command a prompt would execute: the first token of a prompt that starts
 * with `/`, matched exactly (case-insensitively) against an advertised name.
 * Skill names may start with `$`; the token stays opaque.
 */
export function matchSentSlashCommand(
  text: string,
  commands: readonly AvailableCommand[],
): AvailableCommand | undefined {
  if (!text.startsWith('/')) return undefined
  let end = 1
  while (end < text.length && !/\s/.test(text[end]!)) end++
  const key = text.slice(1, end).toLowerCase()
  if (key.length === 0) return undefined
  return commands.find((command) => normalizeSlashCommandName(command.name).toLowerCase() === key)
}
