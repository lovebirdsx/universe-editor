/**
 * Provides the "have" revision content of a file for diffs. The SCM baseline in
 * Perforce is the depot revision you last synced (`#have`), whose content lives
 * on the server — fetched with `p4 print -q <file>#have`.
 *
 * 文本基线按不可变的 depotFile#rev 单独缓存，避免普通 print 缓存绕过读取预算。
 */
import { MAX_REVIEW_CONTENT_BYTES } from '@universe-editor/extensions-common'
import {
  INTERACTIVE_CONTENT_EXEC,
  INTERACTIVE_EXEC,
  type P4ExecOptions,
  type P4ExecResult,
  type P4Service,
} from './p4Service.js'
import { parseFstat, type FstatInfo } from './fstatParser.js'
import { P4Cache, P4CacheNs } from './p4Cache.js'
import { norm } from './pathUtil.js'

/** Cached negative result: the file is not under depot control (`parseFstat`
 *  found no `depotFile`). `wrap` refuses to cache `undefined`, so the negative
 *  needs a real string; '' can't collide with a serialized {@link FstatInfo}
 *  (those always begin with '{'). */
const NOT_CONTROLLED = ''

// 单文件 fstat 对未入库路径也可能退出 1；只接受明确的未匹配诊断，不吞权限或连接错误。
function isMissingDepotFile(
  result: P4ExecResult,
  records: readonly Record<string, unknown>[],
): boolean {
  if (result.timedOut) return false
  const isNoMatch = (message: unknown) =>
    typeof message === 'string' && /^.+ - no such file\(s\)\.?$/i.test(message.trim())
  if (result.stderr.trim() && !isNoMatch(result.stderr)) return false
  if (records.length > 0) return records.every((record) => isNoMatch(record['data']))
  return !result.stdout.trim() && isNoMatch(result.stderr)
}

/** Whether an fstat reported a usable have revision. `'none'` is a real value p4
 *  reports for an open-for-add file (PROBE-FINDINGS §3) and is truthy, so a bare
 *  falsy check would build the spec `depotFile#none` and print would fail — the
 *  same guard the status bar and the merge-editor base already apply. */
function hasHaveRev(info: FstatInfo): boolean {
  return info.haveRev !== undefined && info.haveRev !== 'none'
}

/** A have-content read with its failure surfaced (`error`) and per-stage timings,
 *  so a caller can tell "no have revision" (fall back to opening the file) from
 *  "the fstat/print actually failed" (show a toast). */
export interface HaveContentResult {
  readonly content?: string
  readonly error?: P4ExecResult
  /** 基线超限不代表没有 have 版本，不能把文件误标为新增。 */
  readonly tooLarge?: true
  readonly timings: {
    readonly fstatMs: number
    readonly printMs: number
    /** True when the print content came from the cache (no new p4 round-trip). */
    readonly printCached: boolean
  }
}

// 文本统一带前缀，空字符串就能单独缓存「超限」而不会和真正的空文件冲突。
const BASELINE_TEXT_PREFIX = ':'
const OVERSIZED_BASELINE = ''

export class BaselineProvider {
  constructor(
    private readonly _p4: P4Service,
    private readonly _cache: P4Cache,
  ) {}

  /**
   * `p4 fstat` for one local file, cached under the ttl `fstat` namespace keyed
   * by `norm(localPath)` so {@link P4Cache.invalidateFile} can drop it after a
   * mutation. Transient failures (exitCode ≠ 0) are never cached; the negative
   * result (not under depot control) is cached so the dirty-diff gutter doesn't
   * re-`fstat` every non-depot file on each tab switch.
   */
  async getFstatInfo(localPath: string, exec?: P4ExecOptions): Promise<FstatInfo | undefined> {
    return (await this._getFstatInfoResult(localPath, exec)).info
  }

  /**
   * {@link getFstatInfo} with the failure surfaced instead of collapsed into
   * `undefined`, so a caller that needs to report "fstat really failed" (rather
   * than "file has no depot entry") can tell the two apart.
   */
  private async _getFstatInfoResult(
    localPath: string,
    exec?: P4ExecOptions,
  ): Promise<{
    info?: FstatInfo
    error?: P4ExecResult
  }> {
    const { value, error } = await this._cache.wrapWithError(
      P4CacheNs.fstat,
      norm(localPath),
      async () => {
        const res = await this._p4.execRecords(['fstat', localPath], exec ?? INTERACTIVE_EXEC)
        if (res.result.exitCode !== 0) {
          if (isMissingDepotFile(res.result, res.records)) return { value: NOT_CONTROLLED }
          return { error: res.result }
        }
        const info = parseFstat(res.records)[0]
        return { value: info ? JSON.stringify(info) : NOT_CONTROLLED }
      },
    )
    if (error) return { error }
    if (value === undefined || value === NOT_CONTROLLED) return {}
    return { info: JSON.parse(value) as FstatInfo }
  }

  /**
   * Content of `localPath` at its have revision, or undefined when the file has
   * no have revision (e.g. an open-for-add file that isn't in the depot yet).
   * Also undefined when the baseline is unavailable (read failed / oversized) —
   * callers that must tell those apart use {@link getHaveContentResult}.
   */
  async getHaveContent(localPath: string): Promise<string | undefined> {
    return (await this.getHaveContentResult(localPath)).content
  }

  /**
   * {@link getHaveContent} with failure + timings surfaced. An `error` means the
   * fstat or print genuinely failed (timeout, connection, permission);
   * `tooLarge` means the revision exceeds {@link MAX_REVIEW_CONTENT_BYTES} and
   * was aborted mid-stream; no `error` / `tooLarge` / `content` means the file
   * simply has no have revision (open-for-add / not under depot control), which
   * is a normal fallback, not a fault.
   */
  async getHaveContentResult(localPath: string): Promise<HaveContentResult> {
    const fstatStart = Date.now()
    const { info, error } = await this._getFstatInfoResult(localPath)
    const fstatMs = Date.now() - fstatStart
    if (error) return { error, timings: { fstatMs, printMs: 0, printCached: true } }
    if (!info || !hasHaveRev(info)) return { timings: { fstatMs, printMs: 0, printCached: true } }

    const spec = `${info.depotFile}#${info.haveRev}`
    // The print error rides the in-flight promise (not a caller closure), so a
    // second concurrent caller of the same `spec` sees the same failure instead
    // of misreading "no content" as "no have revision". `printCached` flips only
    // when the fetch runs.
    let printCached = true
    const printStart = Date.now()
    const { value, error: printError } = await this._cache.wrapWithError<P4ExecResult>(
      P4CacheNs.baselineContent,
      `${MAX_REVIEW_CONTENT_BYTES}:${spec}`,
      async () => {
        printCached = false
        const print = await this._p4.execBinary(['print', '-q', spec], {
          ...INTERACTIVE_CONTENT_EXEC,
          maxOutputBytes: MAX_REVIEW_CONTENT_BYTES,
        })
        if (print.truncated) return { value: OVERSIZED_BASELINE }
        if (print.exitCode !== 0) {
          return { error: { stdout: '', stderr: print.stderr, exitCode: print.exitCode } }
        }
        return { value: BASELINE_TEXT_PREFIX + print.stdout.toString('utf8') }
      },
    )
    const timings = { fstatMs, printMs: Date.now() - printStart, printCached }
    if (value === OVERSIZED_BASELINE) return { tooLarge: true, timings }
    if (value !== undefined) return { content: value.slice(BASELINE_TEXT_PREFIX.length), timings }
    if (printError !== undefined) return { error: printError, timings }
    return { timings }
  }

  /**
   * Have-revision content of `localPath` as raw bytes, for binary files (e.g.
   * xlsx) that a UTF-8 string baseline would corrupt. Not cached (binary blobs
   * bypass the string `print` cache); returns undefined when there is no have rev.
   */
  async getHaveContentBytes(localPath: string): Promise<Buffer | undefined> {
    return (await this.getHaveContentBytesResult(localPath)).content
  }

  /** {@link getHaveContentBytes} with failure surfaced, mirroring
   *  {@link getHaveContentResult} so the spreadsheet open path can report too. */
  async getHaveContentBytesResult(localPath: string): Promise<{
    content?: Buffer
    error?: P4ExecResult
  }> {
    const { info, error } = await this._getFstatInfoResult(localPath)
    if (error) return { error }
    if (!info || !hasHaveRev(info)) return {}
    const spec = `${info.depotFile}#${info.haveRev}`
    const print = await this._p4.execBinary(['print', '-q', spec], INTERACTIVE_CONTENT_EXEC)
    if (print.exitCode !== 0) {
      // execBinary reports raw bytes; the failure reason lives in stderr, so hand
      // notifyP4Failure a text-shaped result (a Buffer stdout would break the
      // trim() in p4ErrorText).
      return { error: { stdout: '', stderr: print.stderr, exitCode: print.exitCode } }
    }
    return { content: print.stdout }
  }
}
