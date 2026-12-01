/*---------------------------------------------------------------------------------------------
 *  In-process IWatcherTransport for tests: a real WatcherHost behind the real
 *  message protocol, minus the utility process.
 *--------------------------------------------------------------------------------------------*/

import {
  Emitter,
  type WatcherHostRequest,
  type WatcherHostResponse,
} from '@universe-editor/platform'
import { WatcherHost } from '../watcherHost.js'
import type { IWatcherTransport } from '../watcherProcessClient.js'

export interface InMemoryWatcherTransport extends IWatcherTransport {
  readonly host: WatcherHost
  /**
   * 关闭真实后端后触发 exit；旧 host 队列关闭后 resolve。
   */
  simulateCrash(code?: number): Promise<void>
}

export function createInMemoryWatcherTransport(): InMemoryWatcherTransport {
  const onMessage = new Emitter<WatcherHostResponse>()
  const onExit = new Emitter<number | undefined>()
  // WatcherHost.dispose() 会给排队请求回 error ack；模拟崩溃不能把这些变成
  // 真实订阅错误，所以先让旧 host 的输出失活，只放行下面显式的 exit。
  let active = true
  let exited = false
  const host = new WatcherHost((msg) => {
    if (active) onMessage.fire(msg)
  })
  return {
    host,
    post: (msg: WatcherHostRequest) => void host.handle(msg),
    onMessage: onMessage.event,
    onExit: onExit.event,
    kill: () => {
      active = false
      void host.dispose().finally(() => {
        onMessage.dispose()
        onExit.dispose()
      })
    },
    simulateCrash: async (code = 1) => {
      if (!active) return
      active = false
      await host.dispose()
      if (exited) return
      exited = true
      onExit.fire(code)
      onMessage.dispose()
      onExit.dispose()
    },
  }
}
