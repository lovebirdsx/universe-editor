/**
 * {@link BaselineProvider} semantics for the have-revision diff baseline. W2
 * cached `p4 fstat` per `norm(localPath)` (short TTL), and W3 split
 * `getHaveContent` into a `getHaveContentResult` that surfaces *why* a read is
 * empty (fstat failed / no haveRev / print failed / success) and reports
 * per-stage timings. The highest-risk parts guarded here: a failed fstat must
 * never cache (so it retries, not stuck 15s), the negative "not under depot
 * control" result must cache (so the gutter doesn't re-fstat every tab switch),
 * and a failed print must never land in the immutable print cache (which would
 * poison the left side of every later diff forever).
 *
 * 自动文本基线（dirty-diff 的 `getHeadContent`、openChange、多文件审阅的基线侧）
 * 必须在**生产端**按原始字节硬限流：`execBinary` + `maxOutputBytes`，超限时 p4
 * 子进程被中途杀掉，绝不能先缓冲全文再判大小（244MiB 的文件曾把字符串塞进 IPC
 * 撞上限）。超限是独立的 `tooLarge` 结果，既不是「没有 have 版本」（会有调用方
 * 把它当成新建文件），也不是 p4 失败。
 */
import { MAX_REVIEW_CONTENT_BYTES } from '@universe-editor/extensions-common'
import { describe, expect, it, vi } from 'vitest'
import { BaselineProvider } from '../baselineProvider.js'
import { P4Cache, P4CacheNs, registerP4CacheNamespaces } from '../p4Cache.js'
import { norm } from '../pathUtil.js'
import type { P4BinaryExecResult, P4ExecResult, P4Service } from '../p4Service.js'

const LOCAL = '/ws/tracked.txt'
const DEPOT = '//depot/tracked.txt'
/** A controlled file at have rev 3. */
const FSTAT_RECORD = { depotFile: DEPOT, clientFile: LOCAL, haveRev: '3', headRev: '5' }

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1000
  return { now: () => t, advance: (ms) => (t += ms) }
}

function ok(records: Record<string, unknown>[]): { result: P4ExecResult; records: unknown[] } {
  return { result: { stdout: '', stderr: '', exitCode: 0 }, records }
}

function print(stdout: string, exitCode = 0): P4BinaryExecResult {
  return { stdout: Buffer.from(stdout), stderr: exitCode === 0 ? '' : 'print failed', exitCode }
}

/** `execBinary` 超限时的结果形态：stdout 为空（缓冲被丢弃）、`truncated` 置位。 */
function truncatedPrint(): P4BinaryExecResult {
  return {
    stdout: Buffer.alloc(0),
    stderr: 'p4 print output exceeded 2MB and was aborted',
    exitCode: 1,
    truncated: true,
  }
}

function makeProvider() {
  const clock = fakeClock()
  const cache = new P4Cache(clock.now)
  registerP4CacheNamespaces(cache, 4000) // fstat ttl = max(4000, 15_000) = 15_000
  const execRecords = vi.fn()
  const exec = vi.fn()
  const execBinary = vi.fn()
  const provider = new BaselineProvider(
    { execRecords, exec, execBinary } as unknown as P4Service,
    cache,
  )
  return { provider, cache, clock, execRecords, exec, execBinary }
}

describe('BaselineProvider fstat caching', () => {
  it('two getHaveContent reads of the same path issue one fstat (and one print)', async () => {
    const { provider, execRecords, execBinary } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValue(print('line1\nline2'))

    await provider.getHaveContent(LOCAL)
    await provider.getHaveContent(LOCAL)

    expect(execRecords).toHaveBeenCalledTimes(1)
    expect(execBinary).toHaveBeenCalledTimes(1)
  })

  it('re-fetches fstat after the 15s TTL window', async () => {
    const { provider, execRecords, execBinary, clock } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValue(print('content'))

    await provider.getHaveContent(LOCAL)
    clock.advance(15_001)
    await provider.getHaveContent(LOCAL)

    expect(execRecords).toHaveBeenCalledTimes(2)
    // print is immutable → not re-fetched even though fstat was.
    expect(execBinary).toHaveBeenCalledTimes(1)
  })

  it('invalidateWorkspace drops the fstat entry', async () => {
    const { provider, execRecords, execBinary, cache } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValue(print('content'))

    await provider.getFstatInfo(LOCAL)
    cache.invalidateWorkspace()
    await provider.getFstatInfo(LOCAL)

    expect(execRecords).toHaveBeenCalledTimes(2)
  })

  it('invalidateFile drops the fstat entry for that path', async () => {
    const { provider, execRecords, execBinary, cache } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValue(print('content'))

    await provider.getFstatInfo(LOCAL)
    cache.invalidateFile(norm(LOCAL))
    await provider.getFstatInfo(LOCAL)

    expect(execRecords).toHaveBeenCalledTimes(2)
  })

  it('does not cache a transient fstat failure (exitCode != 0)', async () => {
    const { provider, execRecords } = makeProvider()
    execRecords.mockResolvedValue({
      result: { stdout: '', stderr: 'no such file', exitCode: 1 },
      records: [],
    })

    await expect(provider.getFstatInfo(LOCAL)).resolves.toBeUndefined()
    await expect(provider.getFstatInfo(LOCAL)).resolves.toBeUndefined()

    expect(execRecords).toHaveBeenCalledTimes(2)
  })

  it.each(['stderr', '-Mj'])(
    'fstat %s 明确报告文件不在 depot 时，仍是无版本而不是读取失败',
    async (format) => {
      const { provider, execRecords, execBinary } = makeProvider()
      const diagnostic = `${LOCAL} - no such file(s).\n`
      const records = format === '-Mj' ? [{ data: diagnostic, generic: 17, severity: 2 }] : []
      execRecords.mockResolvedValue({
        result: {
          stdout: format === '-Mj' ? JSON.stringify(records[0]) : '',
          stderr: format === 'stderr' ? diagnostic : '',
          exitCode: 1,
        },
        records,
      })
      const result = await provider.getHaveContentResult(LOCAL)
      expect(result.error).toBeUndefined()
      expect(result.tooLarge).toBeUndefined()
      expect(result.content).toBeUndefined()
      expect(execBinary).not.toHaveBeenCalled()
    },
  )

  it('caches the negative (not under depot control) result as the sentinel', async () => {
    const { provider, execRecords } = makeProvider()
    execRecords.mockResolvedValue(ok([])) // parseFstat finds no depotFile → NOT_CONTROLLED

    await expect(provider.getFstatInfo(LOCAL)).resolves.toBeUndefined()
    await expect(provider.getFstatInfo(LOCAL)).resolves.toBeUndefined()

    expect(execRecords).toHaveBeenCalledTimes(1)
  })
})

describe('BaselineProvider getHaveContentResult', () => {
  it('distinguishes fstat failure / no haveRev / print failure / success', async () => {
    const fail = makeProvider()
    fail.execRecords.mockResolvedValue({
      result: { stdout: '', stderr: 'fstat fail', exitCode: 1 },
      records: [],
    })
    const fstatError = await fail.provider.getHaveContentResult(LOCAL)
    expect(fstatError.error).toBeDefined()
    expect(fstatError.content).toBeUndefined()

    const noHave = makeProvider()
    noHave.execRecords.mockResolvedValue(ok([{ depotFile: DEPOT }])) // no haveRev
    const noHaveRev = await noHave.provider.getHaveContentResult(LOCAL)
    expect(noHaveRev.error).toBeUndefined()
    expect(noHaveRev.content).toBeUndefined()
    expect(noHaveRev.tooLarge).toBeUndefined()

    const printFail = makeProvider()
    printFail.execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    printFail.execBinary.mockResolvedValue(print('', 1))
    const printError = await printFail.provider.getHaveContentResult(LOCAL)
    expect(printError.error).toBeDefined()
    expect(printError.content).toBeUndefined()

    const okCase = makeProvider()
    okCase.execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    okCase.execBinary.mockResolvedValue(print('content'))
    const success = await okCase.provider.getHaveContentResult(LOCAL)
    expect(success.error).toBeUndefined()
    expect(success.content).toBe('content')
  })

  it("treats haveRev 'none' (open-for-add) as no baseline and never prints #none", async () => {
    // `'none'` is a real value p4 reports (PROBE-FINDINGS §3) and it is truthy —
    // a bare falsy check would send `p4 print -q //depot/a.txt#none`, which fails
    // and turns a normal open-for-add into a toast-worthy error.
    const text = makeProvider()
    text.execRecords.mockResolvedValue(
      ok([{ depotFile: DEPOT, clientFile: LOCAL, haveRev: 'none' }]),
    )
    text.execBinary.mockResolvedValue(print('should never be fetched'))
    const res = await text.provider.getHaveContentResult(LOCAL)
    expect(res.content).toBeUndefined()
    expect(res.error).toBeUndefined()
    expect(text.execBinary).not.toHaveBeenCalled()

    const bytes = makeProvider()
    bytes.execRecords.mockResolvedValue(
      ok([{ depotFile: DEPOT, clientFile: LOCAL, haveRev: 'none' }]),
    )
    const bytesRes = await bytes.provider.getHaveContentBytesResult(LOCAL)
    expect(bytesRes.content).toBeUndefined()
    expect(bytesRes.error).toBeUndefined()
    expect(bytes.execBinary).not.toHaveBeenCalled()
  })

  it('does not cache a failed print (the immutable print cache is never poisoned)', async () => {
    const { provider, execRecords, execBinary } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValueOnce(print('', 1))
    execBinary.mockResolvedValueOnce(print('content'))

    const first = await provider.getHaveContentResult(LOCAL)
    expect(first.error).toBeDefined()

    const second = await provider.getHaveContentResult(LOCAL)
    expect(second.error).toBeUndefined()
    expect(second.content).toBe('content')

    // fstat stayed cached; the print retried on the second call.
    expect(execRecords).toHaveBeenCalledTimes(1)
    expect(execBinary).toHaveBeenCalledTimes(2)
  })

  it('reports printCached=false on a miss and true on a hit', async () => {
    const { provider, execRecords, execBinary } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValue(print('content'))

    const first = await provider.getHaveContentResult(LOCAL)
    expect(first.timings.printCached).toBe(false)

    const second = await provider.getHaveContentResult(LOCAL)
    expect(second.timings.printCached).toBe(true)
  })

  it('both concurrent readers see a print failure (no "no have rev" misread)', async () => {
    const { provider, execRecords, execBinary } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    // A slow, eventually-failing print: both callers share one in-flight fetch,
    // so the failure must reach BOTH — the second must not read "no content" as
    // "no have revision" (which would silently fall back to opening the file).
    execBinary.mockImplementation(
      () =>
        new Promise<P4BinaryExecResult>((resolve) => setTimeout(() => resolve(print('', 1)), 10)),
    )

    const [first, second] = await Promise.all([
      provider.getHaveContentResult(LOCAL),
      provider.getHaveContentResult(LOCAL),
    ])

    expect(execBinary).toHaveBeenCalledTimes(1) // one shared p4 print (in-flight dedup)
    expect(first.error).toBeDefined()
    expect(second.error).toBeDefined()
    expect(first.content).toBeUndefined()
    expect(second.content).toBeUndefined()
  })
})

describe('BaselineProvider oversized baseline (raw-byte cap at the producer)', () => {
  it('prints through execBinary with MAX_REVIEW_CONTENT_BYTES, never buffering the whole file', async () => {
    const { provider, execRecords, exec, execBinary } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValue(print('small baseline'))

    const res = await provider.getHaveContentResult(LOCAL)

    expect(res.content).toBe('small baseline')
    // 文本基线不再走无上限的 `exec`（那会先缓冲全文造出巨型字符串）。
    expect(exec).not.toHaveBeenCalled()
    expect(execBinary).toHaveBeenCalledWith(
      ['print', '-q', `${DEPOT}#3`],
      expect.objectContaining({ maxOutputBytes: MAX_REVIEW_CONTENT_BYTES }),
    )
  })

  it('同一超限版本只读一次；同步到新的空文件版本仍返回空文本', async () => {
    const { provider, execRecords, execBinary, clock } = makeProvider()
    execRecords.mockResolvedValueOnce(ok([FSTAT_RECORD]))
    execBinary.mockResolvedValueOnce(truncatedPrint())

    expect(await provider.getHaveContentResult(LOCAL)).toMatchObject({ tooLarge: true })
    expect(await provider.getHaveContentResult(LOCAL)).toMatchObject({ tooLarge: true })
    expect(execBinary).toHaveBeenCalledTimes(1)

    clock.advance(15_001)
    execRecords.mockResolvedValueOnce(ok([{ ...FSTAT_RECORD, haveRev: '4' }]))
    execBinary.mockResolvedValueOnce(print(''))
    const empty = await provider.getHaveContentResult(LOCAL)
    expect(empty.content).toBe('')
    expect(empty.tooLarge).toBeUndefined()
    expect(execBinary).toHaveBeenCalledTimes(2)
  })

  it('shares one oversized read between concurrent callers, both see tooLarge', async () => {
    const { provider, execRecords, execBinary } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    execBinary.mockImplementation(
      () =>
        new Promise<P4BinaryExecResult>((resolve) =>
          setTimeout(() => resolve(truncatedPrint()), 10),
        ),
    )

    const [first, second] = await Promise.all([
      provider.getHaveContentResult(LOCAL),
      provider.getHaveContentResult(LOCAL),
    ])

    expect(execBinary).toHaveBeenCalledTimes(1) // 在途去重：一次读取，两个读者都拿到 tooLarge
    expect(first.tooLarge).toBe(true)
    expect(second.tooLarge).toBe(true)
  })

  it('does not serve a value left in the old unbounded `print` namespace', async () => {
    const { provider, cache, execRecords, execBinary } = makeProvider()
    execRecords.mockResolvedValue(ok([FSTAT_RECORD]))
    // 旧版把基线写在 print 命名空间的原始 spec 下（跨消费者/跨会话可能超大）；
    // 限流后的读取必须走独立命名空间，不能命中旧值。
    await cache.wrap(P4CacheNs.print, `${DEPOT}#3`, async () => 'legacy baseline')
    execBinary.mockResolvedValue(print('fresh baseline'))

    const res = await provider.getHaveContentResult(LOCAL)

    expect(res.content).toBe('fresh baseline')
    expect(execBinary).toHaveBeenCalledTimes(1)
  })
})
