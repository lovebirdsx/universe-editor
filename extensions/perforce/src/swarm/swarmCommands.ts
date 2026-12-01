/**
 * Swarm command registration. Called from the perforce extension's `activate`
 * unconditionally (toggling `perforce.swarm.enabled` must take effect without a
 * reload); every handler re-reads the config at call time and no-ops with a
 * friendly toast when Swarm is off or unconfigured. Builds a {@link SwarmClient}
 * lazily from config + the active PerforceClient (for the p4 connection /
 * ticket), and registers every `perforce.swarm.*` command the renderer calls
 * over the contributed-command boundary.
 *
 * All handlers live here (extension host), so these command ids are safe to
 * declare in package.json `commands` (they are not renderer Action2 — see the
 * shadowing guardrail in skill `create-extension`).
 */
import { commands, window, workspace, type Disposable } from '@universe-editor/extension-api'
import { markExpectedCommandFailure } from '@universe-editor/extensions-common/expected-command-failure'
import type {
  ChangeSideContent,
  SwarmCommandId,
  SwarmFileContentResult,
} from '@universe-editor/extensions-common'
import type { ClientManager } from '../clientManager.js'
import { changelistIdFromGroupId } from '../changelist.js'
import { SwarmClient, type SwarmReviewFilter } from './swarmClient.js'
import { SwarmError, SwarmErrorCode } from './swarmApi.js'
import { SwarmStatusBarController } from './swarmStatusBar.js'
import { SwarmNotificationPoller, resolveSwarmPollIntervalMs } from './swarmNotificationPoller.js'
import type { SwarmLogger } from './swarmLog.js'
import { buildReviewPicks } from './swarmReviewPick.js'
import { registerSwarmChatProvider } from '../chatContext.js'
import { localize } from '../nls.js'
import { normalizeStreamSpec } from '../streamMapping.js'

/** Command ids. The wire-facing ids are declared canonically in extensions-common's
 *  `SwarmCommands`; the literal is kept here (not imported) because that constant
 *  lives in the barrel alongside platform-dependent modules and importing the
 *  *value* would pull platform into this esbuild bundle. Drift is instead caught at
 *  compile time by the type guard below — a wire-id rename in extensions-common
 *  makes `Cmd` no longer cover `SwarmCommandId` and fails typecheck. `requestReview`
 *  is extension-internal (SCM changelist group header, never called by the renderer
 *  over the contributed-command boundary) so it is not part of the wire contract. */
const Cmd = {
  ping: 'perforce.swarm.ping',
  requestReview: 'perforce.swarm.requestReview',
  listReviews: 'perforce.swarm.listReviews',
  dashboard: 'perforce.swarm.dashboard',
  getReview: 'perforce.swarm.getReview',
  getTransitions: 'perforce.swarm.getTransitions',
  createReview: 'perforce.swarm.createReview',
  vote: 'perforce.swarm.vote',
  transition: 'perforce.swarm.transition',
  obliterateReview: 'perforce.swarm.obliterateReview',
  addChange: 'perforce.swarm.addChange',
  updateReview: 'perforce.swarm.updateReview',
  updateReviewFromChangelist: 'perforce.swarm.updateReviewFromChangelist',
  listComments: 'perforce.swarm.listComments',
  addComment: 'perforce.swarm.addComment',
  setTaskState: 'perforce.swarm.setTaskState',
  getFileContent: 'perforce.swarm.getFileContent',
  getFileContentBytes: 'perforce.swarm.getFileContentBytes',
  describeVersion: 'perforce.swarm.describeVersion',
  applyToLocal: 'perforce.swarm.applyToLocal',
  setStatusCount: 'perforce.swarm.setStatusCount',
  setBackgroundPoll: 'perforce.swarm.setBackgroundPoll',
} as const

/** Compile-time drift guard (see {@link Cmd}): fails if the wire contract gains or
 *  renames a command id the local literal no longer covers. Type-only — no runtime. */
type _AssertCoversWireIds = SwarmCommandId extends (typeof Cmd)[keyof typeof Cmd] ? true : never
const _swarmWireIdCoverage: _AssertCoversWireIds = true
void _swarmWireIdCoverage

/** Project one classified review side onto the Swarm file-content result. */
function toSwarmFileContentResult(side: ChangeSideContent): SwarmFileContentResult {
  switch (side.kind) {
    case 'text':
      return { content: side.text }
    case 'binary':
      return { content: '', binary: true }
    case 'too-large':
      return { content: '', tooLarge: true }
    case 'unavailable':
      return side.reason === undefined
        ? { content: '', error: 'p4 print failed' }
        : { content: '', error: side.reason }
    case 'missing':
      return { content: '' }
  }
}

/** Normalize the applyToLocal file list: the current `files[{depotFile,status}]`
 *  shape, the legacy `depotFiles: string[]`, and the two deduped by depot path. */
function parseApplyFiles(
  files: unknown,
  depotFiles: unknown,
): { depotFile: string; status: string }[] {
  const seen = new Set<string>()
  const out: { depotFile: string; status: string }[] = []
  const push = (depotFile: unknown, status: unknown): void => {
    if (typeof depotFile !== 'string' || !depotFile || seen.has(depotFile)) return
    seen.add(depotFile)
    out.push({ depotFile, status: typeof status === 'string' && status ? status : 'M' })
  }
  if (Array.isArray(files)) {
    for (const entry of files) {
      if (typeof entry === 'string') {
        push(entry, 'M')
      } else if (typeof entry === 'object' && entry !== null) {
        const record = entry as { depotFile?: unknown; status?: unknown }
        push(record.depotFile, record.status)
      }
    }
  } else if (Array.isArray(depotFiles)) {
    for (const entry of depotFiles) push(entry, 'M')
  }
  return out
}

export interface SwarmConfig {
  readonly url: string
  readonly apiVersion: string
  readonly authMode: 'ticket' | 'token'
}

async function readSwarmConfig(): Promise<SwarmConfig | undefined> {
  const cfg = workspace.getConfiguration('perforce')
  // Every host-side config read is a renderer-answered RPC (extensionService
  // routes getConfiguration through `_workbench.getConfiguration`), and a
  // backgrounded window answers late — so the four reads go out in ONE parallel
  // round instead of four serial ones (activation used to stall minutes on this).
  const [enabled, urlRaw, apiVersionRaw, authMode] = await Promise.all([
    cfg.get('swarm.enabled', true),
    cfg.get('swarm.url', ''),
    cfg.get('swarm.apiVersion', 'v9'),
    cfg.get<'ticket' | 'token'>('swarm.authMode', 'ticket'),
  ])
  if (!enabled) return undefined
  const url = urlRaw.trim()
  if (!url) return undefined
  return { url, apiVersion: apiVersionRaw.trim() || 'v9', authMode }
}

/** The persisted `perforce.swarm.needsActionAuthors` set. Drives an extra
 *  server-side `author=` query in the dashboard so reviews the user is only
 *  linked to through a Swarm project/group (not an individual reviewer) still
 *  surface in Needs My Action. Empty = participants-only behavior. */
async function readNeedsActionAuthors(): Promise<string[]> {
  const cfg = workspace.getConfiguration('perforce')
  const raw = await cfg.get<unknown>('swarm.needsActionAuthors', [])
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
}

/** The persisted `perforce.swarm.reviewWindowDays` (default 7). Limits the review
 *  lists to those updated within the last N days; 0 = no time limit. Swarm has no
 *  server-side "updated since" filter, so the window is applied client-side in
 *  {@link SwarmClient.dashboard}. */
async function readReviewWindowDays(): Promise<number> {
  const cfg = workspace.getConfiguration('perforce')
  const raw = (await cfg.get('swarm.reviewWindowDays', 7)) as number
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0
}

/**
 * Registers Swarm commands. Returns a Disposable that tears down every command +
 * the SwarmClient. `getManager` yields the active PerforceClient for connection
 * coordinates. The SwarmClient is (re)built lazily whenever config or the active
 * client changes, so switching workspaces / editing the URL takes effect without
 * a reload.
 */
export function registerSwarmCommands(
  mgr: ClientManager,
  logger: SwarmLogger,
  cacheEnabled = true,
): Disposable {
  let client: SwarmClient | undefined
  let signature = ''
  /** Host-side cache of "is Swarm configured", read SYNCHRONOUSLY by the
   *  notification poller on every tick — it must never await a renderer RPC
   *  there (a backgrounded window answers late and once stalled the whole
   *  driver). Fed by the activation fallback below and by the renderer's
   *  setBackgroundPoll pushes (which read the same IConfigurationService, so
   *  the two sides cannot diverge). `undefined` = not populated yet; the poller
   *  fails open on it. */
  let swarmConfiguredCache: boolean | undefined

  const swarm = async (): Promise<SwarmClient | undefined> => {
    const config = await readSwarmConfig()
    if (!config) {
      client?.dispose()
      client = undefined
      signature = ''
      return undefined
    }
    const active = mgr.active
    const user = active?.user
    const sig = `${config.url}|${config.apiVersion}|${config.authMode}|${user ?? ''}`
    if (!client || sig !== signature) {
      if (!active) return undefined
      client?.dispose()
      logger.info(
        'client',
        `(re)building SwarmClient: url=${config.url} api=${config.apiVersion} auth=${config.authMode} user=${user ?? '(unknown)'}`,
      )
      client = new SwarmClient(
        active.p4Service,
        { baseUrl: config.url, apiVersion: config.apiVersion, user },
        logger,
        { enabled: cacheEnabled },
      )
      signature = sig
    }
    return client
  }

  /** Run a Swarm operation, mapping a missing-config / unauthorized failure to a
   *  friendly toast and returning a fallback. Auth failures trigger a p4 login.
   *  `label` names the operation so the panel reads as an action trace.
   *
   *  `silent` (default false): the caller is poll/background-driven (the notification
   *  poller's dashboard). Failures only hit the log and RETHROW — never a UI prompt,
   *  never a swallowed fallback:
   *  - A modal "Login?" confirm only settles on a user click, impossible while the
   *    window sits in the background; awaiting it would hang the renderer's
   *    serialized refresh() latch forever and no further tick would ever run (the
   *    overnight-notification bug).
   *  - An error toast per failed poll tick is pure noise for a background poller.
   *  - A swallowed EMPTY dashboard reads as "zero reviews" to the renderer, wiping
   *    its notified baseline — the next healthy tick would re-fire every review as
   *    "new". The renderer's poll catch already swallows rethrown errors quietly.
   *  - The rethrown error carries ExpectedCommandFailure so the renderer logs it at
   *    warn instead of error; otherwise every routine background timeout would trip
   *    the Output panel's error auto-reveal. */
  const guard = async <T>(
    label: string,
    op: (c: SwarmClient) => Promise<T>,
    fallback: T,
    opts?: { silent?: boolean },
  ): Promise<T> => {
    const c = await swarm()
    if (!c) {
      logger.warn(
        'cmd',
        `${label}: not configured (perforce.swarm.enabled/url) or no active client`,
      )
      return fallback
    }
    logger.debug('cmd', `${label}: start`)
    const startedAt = Date.now()
    try {
      const result = await op(c)
      logger.debug('cmd', `${label}: ok in ${Date.now() - startedAt}ms`)
      return result
    } catch (err) {
      if (err instanceof SwarmError && err.code === SwarmErrorCode.Unauthorized) {
        // The cached ticket died mid-TTL (expired / revoked) — drop it so the next
        // request re-probes p4 for a renewed one instead of replaying the corpse.
        c.invalidateCredential()
        if (opts?.silent) {
          logger.warn('cmd', `${label}: unauthorized → skipping (poll-driven, silent)`)
          throw markExpectedCommandFailure(err)
        }
        logger.warn('cmd', `${label}: unauthorized → prompting p4 login`)
        const picked = await window.showErrorMessage(
          localize(
            'perforce.swarm.error.unauthorized',
            'Swarm authentication failed. Log in to Perforce and retry.',
          ),
          localize('perforce.swarm.btn.login', 'Login'),
        )
        if (picked) await commands.executeCommand('perforce.login')
        return fallback
      }
      const message = err instanceof Error ? err.message : String(err)
      // Tag silent (poll-driven) failures so a background-tick failure is visibly
      // distinct from a user-triggered one in the panel. Silent failures are
      // expected background noise: warn (not error) and mark them so the renderer
      // does not treat them as unexpected errors.
      if (opts?.silent) {
        logger.warn('cmd', `${label}: failed in ${Date.now() - startedAt}ms (silent): ${message}`)
        throw markExpectedCommandFailure(err)
      }
      logger.error('cmd', `${label}: failed in ${Date.now() - startedAt}ms: ${message}`)
      await window.showErrorMessage(
        localize('perforce.swarm.error.generic', 'Swarm request failed: {0}', { 0: message }),
      )
      return fallback
    }
  }

  const subs: Disposable[] = [
    // Connectivity self-check (command palette): GET /reviews?max=1.
    commands.registerCommand(Cmd.ping, async () => {
      const config = await readSwarmConfig()
      if (!config) {
        await window.showWarningMessage(
          localize(
            'perforce.swarm.notConfigured',
            'Swarm is not configured. Set perforce.swarm.enabled and perforce.swarm.url.',
          ),
        )
        return { ok: false, count: 0 }
      }
      return guard(
        'ping',
        async (c) => {
          const res = await c.ping()
          await window.showInformationMessage(
            localize('perforce.swarm.ping.ok', 'Connected to Swarm at {0}.', { 0: config.url }),
          )
          return res
        },
        { ok: false, count: 0 },
      )
    }),

    // Request a Swarm review for a changelist. Entry points: SCM changelist group
    // header (arg carries `scmResourceGroupId`), Perforce Graph node, or the
    // command palette. Ensures the CL is numbered + shelved, prompts for optional
    // reviewers, POSTs /reviews, then opens the review detail tab.
    commands.registerCommand(Cmd.requestReview, async (arg: unknown) => {
      const active = mgr.resolveClient(arg) ?? mgr.active
      if (!active) return
      const config = await readSwarmConfig()
      if (!config) {
        await window.showWarningMessage(
          localize(
            'perforce.swarm.notConfigured',
            'Swarm is not configured. Set perforce.swarm.enabled and perforce.swarm.url.',
          ),
        )
        return
      }
      // Resolve the target changelist from the group arg, or prompt for one.
      const groupId = (arg as { scmResourceGroupId?: string } | undefined)?.scmResourceGroupId
      let changelist = groupId ? changelistIdFromGroupId(groupId) : undefined
      if (!changelist) {
        const typed = await window.showInputBox({
          prompt: localize(
            'perforce.swarm.requestReview.clPrompt',
            'Changelist to review (number, or "default")',
          ),
          value: 'default',
        })
        if (typed === undefined) return
        changelist = typed.trim() || 'default'
      }
      // Default description = the changelist's own description.
      const defaultDesc =
        changelist === 'default'
          ? active.description
          : await active.getChangelistDescription(changelist)
      const description = await window.showInputBox({
        prompt: localize('perforce.swarm.requestReview.descPrompt', 'Review description'),
        value: defaultDesc,
      })
      if (description === undefined) return
      const reviewersRaw = await window.showInputBox({
        prompt: localize(
          'perforce.swarm.requestReview.reviewersPrompt',
          'Reviewers (comma-separated, optional). Prefix with ! for required.',
        ),
      })
      if (reviewersRaw === undefined) return
      const reviewers: string[] = []
      const requiredReviewers: string[] = []
      for (const raw of reviewersRaw.split(',').map((s) => s.trim())) {
        if (!raw) continue
        if (raw.startsWith('!')) requiredReviewers.push(raw.slice(1))
        else reviewers.push(raw)
      }

      // Ensure the changelist is a numbered, shelved change.
      const change = await active.shelveForReview(changelist, description)
      if (!change) {
        await window.showWarningMessage(
          localize(
            'perforce.swarm.requestReview.shelveFailed',
            'Could not shelve the changelist for review (is it empty?).',
          ),
        )
        return
      }

      const reviewId = await guard(
        `requestReview change=${change}`,
        (c) =>
          c.createReview({
            change,
            description,
            ...(reviewers.length ? { reviewers } : {}),
            ...(requiredReviewers.length ? { requiredReviewers } : {}),
          }),
        undefined as string | undefined,
      )
      if (!reviewId) return
      await window.showInformationMessage(
        localize('perforce.swarm.requestReview.created', 'Created Swarm review #{0}.', {
          0: reviewId,
        }),
      )
      // Open the review detail tab (renderer Action2 via the _workbench.* lane).
      await commands.executeCommand('_workbench.openSwarmReview', reviewId)
      void statusBar.refresh()
    }),

    commands.registerCommand(Cmd.listReviews, (arg: unknown) =>
      guard('listReviews', async (c) => c.listReviews((arg ?? {}) as SwarmReviewFilter), {
        reviews: [],
        lastSeen: null,
      }),
    ),

    commands.registerCommand(Cmd.dashboard, (arg: unknown) =>
      guard(
        'dashboard',
        async (c) => {
          const r = (arg ?? {}) as { force?: boolean; keywords?: string; withStream?: boolean }
          const needsActionAuthors = await readNeedsActionAuthors()
          const windowDays = await readReviewWindowDays()
          return c.dashboard({
            ...(r.force ? { force: true } : {}),
            ...(r.keywords ? { keywords: r.keywords } : {}),
            ...(r.withStream ? { withStream: true } : {}),
            ...(needsActionAuthors.length ? { needsActionAuthors } : {}),
            ...(windowDays > 0 ? { windowDays } : {}),
          })
        },
        {
          needsAction: [],
          authored: [],
          participating: [],
        },
        // Poll-driven (the notification poller pokes this on a timer): failures
        // rethrow silently — a modal/toast can't be answered from the background,
        // and a swallowed empty dashboard would wipe the renderer's notified
        // baseline (every review re-firing as "new" on the next healthy tick).
        { silent: true },
      ),
    ),

    commands.registerCommand(Cmd.getReview, (arg: unknown, silent?: unknown) => {
      const request =
        typeof arg === 'object' && arg !== null
          ? (arg as { reviewId: string; force?: boolean })
          : { reviewId: String(arg) }
      return guard(
        `getReview #${request.reviewId}`,
        (c) => c.getReview(request.reviewId, request.force),
        undefined,
        { silent: silent === true },
      )
    }),

    // `force` bypasses the transitions TTL cache (renderer passes it when the
    // review's `updated` stamp moved). `silent` marks poll-driven calls: like the
    // poll dashboard above, they must never raise UI and rethrow instead — the
    // renderer's poll catch treats the failure as "not loaded yet" and retries.
    commands.registerCommand(Cmd.getTransitions, (id: unknown, force?: unknown, silent?: unknown) =>
      guard(
        `getTransitions #${String(id)}`,
        (c) => c.getTransitions(String(id), force === true),
        [],
        { silent: silent === true },
      ),
    ),

    commands.registerCommand(Cmd.createReview, (req: unknown) =>
      guard(
        'createReview',
        (c) =>
          c.createReview(
            req as {
              change: string
              description?: string
              reviewers?: string[]
              requiredReviewers?: string[]
            },
          ),
        undefined,
      ),
    ),

    commands.registerCommand(Cmd.vote, (req: unknown) =>
      guard(
        `vote #${(req as { reviewId?: string })?.reviewId ?? '?'}=${(req as { vote?: string })?.vote ?? '?'}`,
        async (c) => {
          const r = req as { reviewId: string; vote: 'up' | 'down' | 'clear'; version?: number }
          await c.vote(r.reviewId, r.vote, r.version)
          return true
        },
        false,
      ),
    ),

    commands.registerCommand(Cmd.transition, (req: unknown) =>
      guard(
        `transition #${(req as { reviewId?: string })?.reviewId ?? '?'}→${(req as { state?: string })?.state ?? '?'}`,
        async (c) => {
          const r = req as {
            reviewId: string
            state: string
            commit?: boolean
            description?: string
          }
          await c.transition(r.reviewId, r.state, {
            ...(r.commit ? { commit: true } : {}),
            ...(r.description ? { description: r.description } : {}),
          })
          return true
        },
        false,
      ),
    ),

    commands.registerCommand(Cmd.obliterateReview, (req: unknown) =>
      guard(
        `obliterateReview #${(req as { reviewId?: string })?.reviewId ?? '?'}`,
        async (c) => {
          const r = req as { reviewId: string }
          await c.obliterateReview(r.reviewId)
          return true
        },
        false,
      ),
    ),

    commands.registerCommand(Cmd.addChange, (req: unknown) =>
      guard(
        `addChange #${(req as { reviewId?: string })?.reviewId ?? '?'}`,
        async (c) => {
          const r = req as { reviewId: string; change: string; mode?: 'replace' | 'append' }
          await c.addChange(r.reviewId, r.change, r.mode)
          return true
        },
        false,
      ),
    ),

    // Author closure: re-shelve a changelist and link it to the review as a new
    // version (needsRevision → needsReview). Prompts for the changelist when the
    // request doesn't carry one.
    commands.registerCommand(Cmd.updateReview, async (req: unknown) => {
      const r = (req ?? {}) as { reviewId?: string; changelist?: string }
      if (!r.reviewId) return false
      const active = mgr.active
      if (!active) return false
      let changelist = r.changelist
      if (!changelist) {
        const typed = await window.showInputBox({
          prompt: localize(
            'perforce.swarm.updateReview.clPrompt',
            'Changelist to re-shelve for this review (number, or "default")',
          ),
          value: 'default',
        })
        if (typed === undefined) return false
        changelist = typed.trim() || 'default'
      }
      const change = await active.shelveForReview(changelist)
      if (!change) {
        await window.showWarningMessage(
          localize(
            'perforce.swarm.requestReview.shelveFailed',
            'Could not shelve the changelist for review (is it empty?).',
          ),
        )
        return false
      }
      const ok = await guard(
        `updateReview #${r.reviewId} change=${change}`,
        async (c) => {
          await c.addChange(r.reviewId as string, change, 'replace')
          return true
        },
        false,
      )
      if (ok) {
        await window.showInformationMessage(
          localize('perforce.swarm.updateReview.done', 'Updated Swarm review #{0}.', {
            0: r.reviewId,
          }),
        )
        void statusBar.refresh()
      }
      return ok
    }),

    // "Update a Swarm Review…" (P4V parity): from a changelist, pick one of the
    // reviews you authored and attach a fresh version. Entry points: SCM
    // changelist group header (arg carries `scmResourceGroupId`) or the command
    // palette. Unlike `updateReview` (driven by the review detail tab, which
    // already knows its reviewId), this flow starts from the changelist and lets
    // the author choose which existing review to update.
    commands.registerCommand(Cmd.updateReviewFromChangelist, async (arg: unknown) => {
      const active = mgr.resolveClient(arg) ?? mgr.active
      if (!active) return
      const config = await readSwarmConfig()
      if (!config) {
        await window.showWarningMessage(
          localize(
            'perforce.swarm.notConfigured',
            'Swarm is not configured. Set perforce.swarm.enabled and perforce.swarm.url.',
          ),
        )
        return
      }
      // Resolve the target changelist from the group arg, or prompt for one.
      const groupId = (arg as { scmResourceGroupId?: string } | undefined)?.scmResourceGroupId
      let changelist = groupId ? changelistIdFromGroupId(groupId) : undefined
      if (!changelist) {
        const typed = await window.showInputBox({
          prompt: localize(
            'perforce.swarm.requestReview.clPrompt',
            'Changelist to review (number, or "default")',
          ),
          value: 'default',
        })
        if (typed === undefined) return
        changelist = typed.trim() || 'default'
      }

      // Let the author pick which of their open reviews to update.
      const me = active.user
      const reviews = await guard(
        'updateReviewFromChangelist: listReviews',
        (c) => c.listReviews({ ...(me ? { author: [me] } : {}), max: 100 }).then((r) => r.reviews),
        [],
      )
      const picks = buildReviewPicks(reviews)
      const enterManually = localize(
        'perforce.swarm.updateReview.enterId',
        'Enter a review number…',
      )
      const chosen = await window.showQuickPick(
        [...picks, { label: enterManually, description: '', detail: '', reviewId: '' }],
        {
          placeHolder: picks.length
            ? localize(
                'perforce.swarm.updateReview.pickPlaceholder',
                'Select a Swarm review to update with changelist {0}',
                { 0: changelist },
              )
            : localize(
                'perforce.swarm.updateReview.noneAuthored',
                'You have no open reviews — enter a review number to update',
              ),
        },
      )
      if (!chosen) return
      let reviewId = (chosen as { reviewId?: string }).reviewId ?? ''
      if (!reviewId) {
        const typed = await window.showInputBox({
          prompt: localize('perforce.swarm.updateReview.idPrompt', 'Swarm review number to update'),
        })
        if (typed === undefined) return
        reviewId = typed.trim()
        if (!reviewId) return
      }

      const change = await active.shelveForReview(changelist)
      if (!change) {
        await window.showWarningMessage(
          localize(
            'perforce.swarm.requestReview.shelveFailed',
            'Could not shelve the changelist for review (is it empty?).',
          ),
        )
        return
      }
      const ok = await guard(
        `updateReviewFromChangelist #${reviewId} change=${change}`,
        async (c) => {
          await c.addChange(reviewId, change, 'replace')
          return true
        },
        false,
      )
      if (!ok) return
      await window.showInformationMessage(
        localize('perforce.swarm.updateReview.done', 'Updated Swarm review #{0}.', {
          0: reviewId,
        }),
      )
      await commands.executeCommand('_workbench.openSwarmReview', reviewId)
      void statusBar.refresh()
    }),

    // `silent` marks auto/restore-driven reads: the caller renders its own
    // degraded state, so failures must not raise a toast or an error-level log
    // (which would auto-reveal the Output panel).
    commands.registerCommand(Cmd.listComments, (req: unknown, silent?: unknown) =>
      guard(
        `listComments #${(req as { reviewId?: string })?.reviewId ?? '?'}`,
        (c) => {
          const r = (req ?? {}) as {
            reviewId: string
            tasksOnly?: boolean
            max?: number
            after?: string
            force?: boolean
          }
          return c.listComments(r.reviewId, {
            ...(r.tasksOnly ? { tasksOnly: true } : {}),
            ...(r.max ? { max: r.max } : {}),
            ...(r.after ? { after: r.after } : {}),
            ...(r.force ? { force: true } : {}),
          })
        },
        [],
        { silent: silent === true },
      ),
    ),

    commands.registerCommand(Cmd.addComment, (req: unknown) =>
      guard(
        `addComment #${(req as { reviewId?: string })?.reviewId ?? '?'}`,
        (c) => {
          const r = req as {
            reviewId: string
            body: string
            asTask?: boolean
            content?: string[]
            context?: {
              file?: string
              leftLine?: number
              rightLine?: number
              content?: string[]
              version?: number
            }
          }
          // Swarm anchors inline comments with context.content (the line + a few
          // preceding lines) to survive drift; fold the renderer's top-level content
          // into the context.
          const context =
            r.context || r.content
              ? { ...(r.context ?? {}), ...(r.content ? { content: r.content } : {}) }
              : undefined
          return c.addComment(r.reviewId, r.body, {
            ...(r.asTask ? { taskState: 'open' } : {}),
            ...(context ? { context } : {}),
          })
        },
        undefined,
      ),
    ),

    commands.registerCommand(Cmd.setTaskState, (req: unknown) =>
      guard(
        `setTaskState comment=${(req as { commentId?: string })?.commentId ?? '?'}→${(req as { taskState?: string })?.taskState ?? '?'}`,
        async (c) => {
          const r = req as { reviewId: string; commentId: string; taskState: string }
          await c.setTaskState(r.reviewId, r.commentId, r.taskState)
          return true
        },
        false,
      ),
    ),

    // List the files in a review version's backing (shelved) change. Uses the
    // active PerforceClient's p4 connection (not the Swarm REST API) — the review
    // snapshot lives in the depot as a shelved change. `null` means the list
    // could not be read (no client / p4 failure); `[]` means a genuinely empty
    // changelist.
    commands.registerCommand(Cmd.describeVersion, async (arg: unknown) => {
      const active = mgr.active
      const request =
        typeof arg === 'object' && arg !== null
          ? (arg as { change: string; force?: boolean; immutable?: boolean })
          : { change: String(arg) }
      if (!active || !request.change) return null
      logger.debug('cmd', `describeVersion change=${request.change} (p4 describe)`)
      try {
        return await active.describeChangeFiles(request.change, request.force, request.immutable)
      } catch (err) {
        logger.warn(
          'cmd',
          `describeVersion change=${request.change} failed: ${err instanceof Error ? err.message : String(err)}`,
        )
        return null
      }
    }),

    // Restore a review version's files into the workspace (`p4 unshelve -s
    // <change> -f <depotFile...>`), overwriting local copies. NOT wrapped in
    // guard(): it builds a SwarmClient and its failure UX (401 → p4 login
    // prompt, "Swarm request failed" toast) is REST-API semantics — this is a
    // pure p4 data command like describeVersion/getFileContent above. p4's
    // partial refusal (already-opened / stale-base files) is reported in-band
    // via the result's `skipped`, and the renderer owns the user-facing toast.
    commands.registerCommand(Cmd.applyToLocal, async (req: unknown) => {
      const r = req as {
        change?: unknown
        files?: unknown
        depotFiles?: unknown
        intoChangelist?: unknown
        force?: unknown
        stream?: unknown
        workspaceRoot?: unknown
        includeOutside?: unknown
      }
      const empty: {
        applied: string[]
        skipped: { depotFile: string; reason: string }[]
        keptOpen: { depotFile: string; reason: string }[]
      } = { applied: [], skipped: [], keptOpen: [] }
      const active = mgr.active
      if (!active || typeof r?.change !== 'string') return empty
      const files = parseApplyFiles(r.files, r.depotFiles)
      if (files.length === 0) return empty
      const intoChangelist = r.intoChangelist !== false
      const stream = normalizeStreamSpec(r.stream)
      const force = r.force === true && stream !== undefined
      if (r.force === true && stream === undefined) {
        logger.warn(
          'cmd',
          'applyToLocal force requested without a usable review stream; applying mapped files only',
        )
      }
      const workspaceRoot =
        typeof r.workspaceRoot === 'string' && r.workspaceRoot ? r.workspaceRoot : undefined
      const includeOutside = r.includeOutside === true
      logger.info(
        'cmd',
        `applyToLocal change=${r.change} files=${files.length} force=${force} stream=${stream ?? '-'} intoChangelist=${intoChangelist} (p4 unshelve)`,
      )
      const result = await active.unshelveFiles(r.change, files, {
        intoChangelist,
        includeOutside,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        ...(force && stream !== undefined ? { force: true, stream } : {}),
      })
      if (result.skipped.length > 0) {
        logger.warn(
          'cmd',
          `applyToLocal skipped ${result.skipped.length}/${files.length}: ${result.skipped
            .map((s) => `${s.depotFile} (${s.reason})`)
            .join('; ')}`,
        )
      }
      if (result.keptOpen.length > 0) {
        logger.warn(
          'cmd',
          `applyToLocal kept ${result.keptOpen.length} file(s) open in the default changelist (revert -k failed): ${result.keptOpen
            .map((s) => `${s.depotFile} (${s.reason})`)
            .join('; ')}`,
        )
      }
      return result
    }),

    // Print a depot file at either its review-base revision (`#<rev>`) or an
    // immutable version snapshot (`@=<change>`). The suffix is deliberately
    // constrained before it reaches p4 so this data command cannot become a
    // general filespec escape hatch. The result carries a structured `error` —
    // an empty string alone would read as a 0-byte file to the renderer's
    // size-based diff routing.
    commands.registerCommand(Cmd.getFileContent, async (req: unknown) => {
      const r = req as {
        depotFile: string
        revision: string
        immutable?: boolean
        maxBytes?: number
      }
      const active = mgr.active
      if (!r?.depotFile || !/^#\d+$|^@=\d+$/.test(r.revision)) {
        return { content: '', error: 'invalid revision' } satisfies SwarmFileContentResult
      }
      if (!active) {
        return { content: '', error: 'no active Perforce client' } satisfies SwarmFileContentResult
      }
      logger.debug(
        'cmd',
        `getFileContent ${r.depotFile}${r.revision} (p4 print${r.immutable === true ? ', immutable' : ''})`,
      )
      const spec = `${r.depotFile}${r.revision}`
      if (typeof r.maxBytes === 'number' && r.maxBytes > 0) {
        return toSwarmFileContentResult(await active.printRevisionForReview(spec, r.maxBytes))
      }
      const result = await active.printRevisionResult(spec, r.immutable === true)
      return result satisfies SwarmFileContentResult
    }),

    // Same as getFileContent but returns raw bytes base64-encoded, for binary
    // files (e.g. xlsx) that UTF-8 decoding would corrupt — consumed by the
    // spreadsheet webview diff. Same revision-suffix guard as the text variant.
    commands.registerCommand(Cmd.getFileContentBytes, async (req: unknown) => {
      const r = req as { depotFile: string; revision: string; immutable?: boolean }
      const active = mgr.active
      if (!r?.depotFile || !/^#\d+$|^@=\d+$/.test(r.revision)) {
        return { content: '', error: 'invalid revision' } satisfies SwarmFileContentResult
      }
      if (!active) {
        return { content: '', error: 'no active Perforce client' } satisfies SwarmFileContentResult
      }
      logger.debug(
        'cmd',
        `getFileContentBytes ${r.depotFile}${r.revision} (p4 print, binary${r.immutable === true ? ', immutable' : ''})`,
      )
      const result = await active.printRevisionBytesResult(
        `${r.depotFile}${r.revision}`,
        r.immutable === true,
      )
      if (result.error !== undefined) {
        return { content: '', error: result.error } satisfies SwarmFileContentResult
      }
      return { content: result.bytes.toString('base64') } satisfies SwarmFileContentResult
    }),

    // Agent chat context (`#` in the prompt input): pick a review to hand to the
    // agent. Goes through this module's own client + guard, so config / auth /
    // error handling match the Swarm sidebar exactly — same `reviewWindowDays`
    // window and `needsActionAuthors` set, and the same needs-my-action-first
    // ordering, so the picker and the sidebar groups agree.
    //
    // Two stages: the config reads decide whether a picker opens at all (and
    // must therefore finish first), while the dashboard fetch stays inside
    // `loadReviews` so the picker can open its progress bar over it.
    registerSwarmChatProvider(async () => {
      // Parallel, like the reads above: serial renderer RPCs stall on a
      // backgrounded window.
      const [config, needsActionAuthors, windowDays] = await Promise.all([
        readSwarmConfig(),
        readNeedsActionAuthors(),
        readReviewWindowDays(),
      ])
      if (!config) return undefined
      return {
        url: config.url,
        loadReviews: async () => {
          const dashboard = await guard(
            'chatContext.reviews',
            (c) =>
              c.dashboard({
                ...(needsActionAuthors.length ? { needsActionAuthors } : {}),
                ...(windowDays > 0 ? { windowDays } : {}),
              }),
            { needsAction: [], authored: [], participating: [] },
          )
          return { needsAction: dashboard.needsAction, authored: dashboard.authored }
        },
      }
    }),
  ]

  // Status bar: "N reviews need my attention". The count is PUSHED by the
  // renderer (sidebar group scope — author / approvable filters + ignore set,
  // none of which the host can see); this controller only tracks availability
  // for show/hide. Reuses the same lazily-built SwarmClient for the check.
  const statusBar = new SwarmStatusBarController(swarm, logger)

  // New-review desktop notifications are detected + raised in the renderer, but the
  // poll timer must live here (extension host): Chromium background-throttles the
  // renderer's own setInterval while the window sits in the background, which is why
  // notifications never fired overnight. Each tick just pokes the renderer — whose
  // refresh also pushes the status-bar count back — so this one pipeline keeps
  // notifications, the Activity Bar badge and the status bar in the sidebar's
  // scope. The whole driver is gated on `perforce.swarm.backgroundPoll.enabled`
  // (default off); `perforce.swarm.pollInterval` (seconds, 0 = default 60s,
  // floor 10s) overrides the tick interval. The `isConfigured` callback is a
  // synchronous CACHE READ: a tick path that awaits a renderer RPC stalls
  // entirely while the window is background-throttled (the 2026-08 incident).
  const notificationPoller = new SwarmNotificationPoller(() => swarmConfiguredCache, logger)
  subs.push(notificationPoller)
  // Last verdict applied by the config listener below. Seeded by the startup read
  // further down so the first config tweak after launch compares against a real
  // verdict instead of the undefined sentinel — a sentinel would look like a flip
  // and cost a full status-bar + client refresh for nothing.
  let swarmAvailable: boolean | undefined
  void (async () => {
    void statusBar.refresh()
    const cfg = workspace.getConfiguration('perforce')
    // One parallel round instead of six serial renderer RPCs (each
    // getConfiguration call is a `_workbench.getConfiguration` command the
    // renderer must answer — serial rounds took minutes on a backgrounded
    // window, delaying the first tick long past activation).
    const [pollInterval, backgroundPollEnabled, config] = await Promise.all([
      cfg.get('swarm.pollInterval', 0),
      cfg.get('swarm.backgroundPoll.enabled', false),
      readSwarmConfig(),
    ])
    swarmConfiguredCache = config !== undefined
    swarmAvailable = swarmConfiguredCache
    notificationPoller.setIntervalMs(resolveSwarmPollIntervalMs(pollInterval))
    if (backgroundPollEnabled) {
      notificationPoller.start()
    }
  })()

  // The renderer owns the switch's live state and pushes the full polling
  // snapshot on startup (with retries until this command exists) and on every
  // `perforce.swarm` configuration change. Interval conversion stays HOST-side:
  // `UNIVERSE_SWARM_POLL_INTERVAL_MS` is a host-process env (e2e relies on it to
  // bypass the 10s floor), so the renderer only ever pushes raw seconds.
  subs.push(
    commands.registerCommand(Cmd.setBackgroundPoll, (payload: unknown) => {
      const p = (payload ?? {}) as {
        enabled?: unknown
        pollIntervalSeconds?: unknown
        configured?: unknown
      }
      if (typeof p.configured === 'boolean') swarmConfiguredCache = p.configured
      if (typeof p.pollIntervalSeconds === 'number') {
        notificationPoller.setIntervalMs(resolveSwarmPollIntervalMs(p.pollIntervalSeconds))
      }
      notificationPoller.setEnabled(p.enabled === true)
    }),
  )

  // Swarm's availability is host-owned state that no config event used to
  // invalidate — it was re-checked on activation, workspace switch and the
  // manual `refreshStatus` command only. Switching Swarm off therefore left both
  // "N reviews need my attention" on screen and "Request New Swarm Review…" as
  // the default commit-bar action (background polling is off by default, so no
  // tick came along to re-check). Re-evaluate on the two keys that decide it and
  // push the verdict to both consumers.
  //
  // Guarded on a verdict FLIP: `perforce.swarm.url` fires per keystroke in the
  // settings UI, and an unguarded refresh would run swarm()'s signature diff on
  // every character — disposing and rebuilding the SwarmClient each time, which
  // drops its credential and list caches.
  const syncSwarmAvailability = async (): Promise<void> => {
    const available = (await readSwarmConfig()) !== undefined
    if (available === swarmAvailable) return
    swarmAvailable = available
    // setSwarmAvailable only flips the flag behind the commit-bar actions; a
    // refresh is what re-renders them (same pair `activate` runs).
    const activeClient = mgr.active
    activeClient?.setSwarmAvailable(available)
    await statusBar.refresh()
    void activeClient?.refresh()
  }
  subs.push(
    workspace.onDidChangeConfiguration((e) => {
      if (
        !e.affectsConfiguration('perforce.swarm.enabled') &&
        !e.affectsConfiguration('perforce.swarm.url')
      ) {
        return
      }
      void syncSwarmAvailability()
    }),
  )

  // The renderer pushes the sidebar group-scope needs-action count; the status
  // bar displays it verbatim (deriving it host-side would drop the filters).
  subs.push(
    commands.registerCommand(Cmd.setStatusCount, (count: unknown) => {
      statusBar.setCount(typeof count === 'number' ? count : 0)
    }),
  )

  // A manual refresh command that re-checks status-bar availability (the
  // renderer view has its own refresh that re-pushes the count).
  subs.push(commands.registerCommand('perforce.swarm.refreshStatus', () => statusBar.refresh()))

  return {
    dispose: () => {
      statusBar.dispose()
      for (const s of subs) s.dispose()
      client?.dispose()
      client = undefined
    },
  }
}
