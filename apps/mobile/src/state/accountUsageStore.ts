import {
  accountUsageKey,
  type MobileAccountUsageEntry,
  type MobileAccountUsageResult,
  type MobileAccountUsageWindow,
} from '@universe-editor/mobile-protocol'
import { Store } from './store.js'

export interface AccountUsageState {
  readonly result: MobileAccountUsageResult | undefined
  readonly loading: boolean
  readonly failed: boolean
}

export function findAccountUsageEntry(
  result: MobileAccountUsageResult | undefined,
  key: string,
): MobileAccountUsageEntry | undefined {
  return result?.entries.find((entry) => accountUsageKey(entry.agentId, entry.authority) === key)
}

export function hasAccountUsageWindowReset(window: MobileAccountUsageWindow, now: number): boolean {
  return window.resetsAt !== undefined && window.resetsAt <= now
}

const EMPTY: AccountUsageState = { result: undefined, loading: false, failed: false }

export class AccountUsageStore extends Store<AccountUsageState> {
  constructor() {
    super(EMPTY)
  }

  start(): void {
    this.setState({ ...this.getState(), loading: true, failed: false })
  }

  apply(result: MobileAccountUsageResult): void {
    this.setState({ result, loading: false, failed: false })
  }

  fail(): void {
    this.setState({ ...this.getState(), loading: false, failed: true })
  }

  reset(): void {
    this.setState(EMPTY)
  }
}
