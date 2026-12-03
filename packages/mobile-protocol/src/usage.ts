export const MAX_ACCOUNT_USAGE_ENTRIES = 64
export const MAX_ACCOUNT_USAGE_WINDOWS = 24
export const MAX_ACCOUNT_USAGE_LABEL_LENGTH = 128
export const MAX_ACCOUNT_USAGE_KEY_LENGTH = 256

export interface GetAccountUsagePayload {
  readonly force?: boolean
}

export interface MobileAccountUsageWindow {
  readonly label: string
  readonly usedPercent: number
  readonly resetsAt?: number
}

interface MobileAccountUsageIdentity {
  readonly agentId: string
  readonly agentName: string
  readonly authority?: string
}

export type MobileAccountUsageEntry = MobileAccountUsageIdentity &
  (
    | { readonly kind: 'unavailable' }
    | ((
        | { readonly source: 'official'; readonly kind: 'subscription' }
        | { readonly source: 'provider'; readonly kind: 'subscription' | 'quota' | 'balance' }
      ) & {
        readonly fetchedAt: number
        readonly staleAt: number
        readonly planLabel?: string
        readonly currency?: 'USD' | 'CNY'
        readonly used?: number
        readonly limit?: number
        readonly remaining?: number
        readonly windows: readonly MobileAccountUsageWindow[]
      })
  )

export interface MobileAccountUsageResult {
  readonly entries: readonly MobileAccountUsageEntry[]
  /** All windows registered when this read began answered before it returned. */
  readonly complete: boolean
}

export function accountUsageKey(agentId: string, authority?: string): string {
  return `${agentId}\0${authority ?? ''}`
}
