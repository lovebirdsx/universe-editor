import { validateLayerCwd, type AgentConfigLayerTarget } from '@universe-editor/node-services'

/**
 * Validates a project/local agent-config target coming over IPC. Shares the
 * path rules with the remote server: local callers use host filesystem
 * semantics, remote callers are POSIX-only.
 */
export function requireLayerTarget(
  target: AgentConfigLayerTarget,
  host: 'local' | 'remote',
): AgentConfigLayerTarget {
  const cwd = validateLayerCwd(target.cwd, host === 'local' ? 'local' : 'posix')
  return cwd === target.cwd ? target : { ...target, cwd }
}
