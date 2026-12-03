import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AccountUsageDetails,
  SubscriptionUsageDetails,
  UsageDetailsActionRow,
  UsageDetailsNote,
  UsageDetailsSurface,
  type UsageResetLabels,
} from '../usage/UsageDetails.js'

const resetLabels: UsageResetLabels = {
  now: '正在重置',
  minutes: (minutes) => `${minutes} 分钟后重置`,
  hours: (hours) => `${hours} 小时后重置`,
  hoursMinutes: (hours, minutes) => `${hours} 小时 ${minutes} 分后重置`,
  absolute: (time) => `${time} 重置`,
}

const amountLabels = {
  used: (value: string) => `已用：${value}`,
  limit: (value: string) => `额度上限：${value}`,
  remaining: (value: string) => `剩余：${value}`,
}

describe('UsageDetails', () => {
  afterEach(cleanup)

  it('uses the primary amount and shows only fields reported by the provider', () => {
    const onAction = vi.fn()
    render(
      <UsageDetailsSurface label="账号额度详情">
        <AccountUsageDetails
          title="配额"
          amounts={{ currency: 'CNY', used: 497.13, remaining: 0 }}
          labels={amountLabels}
          now={1}
          resetLabels={resetLabels}
          footer={
            <UsageDetailsActionRow action="刷新" onAction={onAction} testId="refresh" icon={null}>
              更新于 14:22
            </UsageDetailsActionRow>
          }
        />
      </UsageDetailsSurface>,
    )
    const dialog = screen.getByRole('dialog', { name: '账号额度详情' })
    expect(dialog.textContent).toBe('配额¥0.00已用：¥497.13剩余：¥0.00更新于 14:22刷新')
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }))
    expect(onAction).toHaveBeenCalledTimes(1)
  })

  it('shows the subscription windows and drops the stale value after a reset', () => {
    render(
      <UsageDetailsSurface label="订阅用量详情">
        <SubscriptionUsageDetails
          title="订阅用量 · Plus"
          windows={[
            { label: '每周', usedPercent: 76, resetsAt: 1_000 },
            { label: '5 小时', usedPercent: 38, resetsAt: 721_000 },
          ]}
          now={1_000}
          resetLabels={resetLabels}
          empty="暂无周期"
          footer={<UsageDetailsNote>更新于 14:22</UsageDetailsNote>}
        />
      </UsageDetailsSurface>,
    )
    const [weekly, short] = screen.getAllByTestId('acp-usage-window')
    expect(weekly?.textContent).toBe('每周—正在重置')
    expect(short?.textContent).toBe('5 小时62%12 分钟后重置')
    expect(screen.queryByRole('button')).toBeNull()
  })
})
