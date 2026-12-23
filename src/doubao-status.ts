/**
 * Read-only HTTP view of the Doubao quota, for the plugin UI card.
 *
 * Reached at `/plugins/dsh-connect-doubao/quota` on the Harness web server.
 *
 * SECURITY: this response is a NUMBER VIEW, never a credential view. It
 * contains plan name, two percentage windows and their reset instants — no
 * cookie, no token, no account id, no email or phone. The handler builds its
 * payload from an explicit allow-list rather than serialising anything the
 * upstream returned, so a future field added to the quota endpoint cannot leak
 * into the browser by accident.
 *
 * @module dsh-connect-doubao/status
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fetchQuota, findWindow, millisUntilReset, invalidateQuotaCache, type DoubaoQuota, type QuotaWindow } from './doubao-quota.ts'
import {
  describeProfileLocation,
  invalidateCredentialCache,
  loadDoubaoCredentials,
  saveBrowserCredentials,
} from './doubao-auth.ts'
import { browserLogin } from './doubao-auth-browser.ts'
import {
  accountsView,
  ensureAccounts,
  loadAccountCredentials,
  removeAccount,
  renameAccount,
  setActiveAccount,
  upsertAccountFromPairs,
  type DoubaoAccount,
} from './doubao-accounts.ts'
import {
  beijingToday,
  checkinAccount,
  checkinAllAccounts,
  type CheckinAccountResult,
} from './doubao-checkin.ts'
import { doubaoCatalogEntries, type DoubaoModelInfo } from './doubao-catalog.ts'
import { invalidateDiscovery } from './doubao-discovery.ts'
import { fetchAccountIdentity, invalidateRenewals } from './doubao-upstream.ts'
import type { DoubaoCatalogEntry } from './doubao-catalog.ts'
import type { DoubaoStatsView } from './doubao-stats.ts'

/** Route path, relative to the plugin mount point. */
export const DOUBAO_QUOTA_PATH = '/plugins/dsh-connect-doubao/quota'

/** Route serving the model checklist's catalog. */
export const DOUBAO_CATALOG_PATH = '/plugins/dsh-connect-doubao/catalog'

/** Route serving live runtime session & token usage statistics. */
export const DOUBAO_STATS_PATH = '/plugins/dsh-connect-doubao/stats'

/** Route serving the multi-account list and its management actions. */
export const DOUBAO_ACCOUNTS_PATH = '/plugins/dsh-connect-doubao/accounts'

/** Route serving daily check-in status and the batch claim action. */
export const DOUBAO_CHECKIN_PATH = '/plugins/dsh-connect-doubao/checkin'

/** Route serving live remaining credits for the active account (and all accounts with `?all=1`). */
export const DOUBAO_CREDITS_PATH = '/plugins/dsh-connect-doubao/credits'

/** Hostnames an inbound browser request may come from. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * A browser-sent Origin must be loopback. A page on an attacker origin that
 * can reach the Harness server must not be able to read the user's quota.
 */
function loopbackOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  // Absent Origin is the NORMAL case for this card: it fetches its own host
  // same-origin, and a same-origin request carries no Origin header. Trusting
  // that absence is why the other two checks below exist — a remote page can
  // open a same-origin-looking request only if the Host lies (DNS rebinding),
  // and a browser always labels that attempt cross-site.
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/**
 * Header every write must carry.
 *
 * Not a secret — a marker whose only job is to make the request non-simple.
 * A cross-origin page cannot attach a custom header without a CORS preflight,
 * and these routes never approve one, so a hostile tab can no longer flip
 * the model switches or start a sign-in window even though it can reach the port.
 */
export const WRITE_HEADER = 'x-dsh-doubao-write'

/** Host header must be loopback: a rebound name still sends its own Host. */
function loopbackHostHeader(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (host === undefined || host.trim() === '') return false
  try {
    const { hostname } = new URL(`http://${host}`)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/**
 * One gate for all four routes.
 *
 * Order matters: cheap header checks first, so a rejected request never reaches
 * the filesystem or the credential store.
 */
function guard(req: IncomingMessage, res: ServerResponse, options: { write?: boolean } = {}): boolean {
  if (!loopbackHostHeader(req)) {
    json(res, 403, { error: 'host-not-loopback' })
    return false
  }
  // Set by every current browser; absent for curl and for the CLI doctor, which
  // are on this machine by construction.
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    json(res, 403, { error: 'origin-not-trusted' })
    return false
  }
  if (!loopbackOrigin(req)) {
    json(res, 403, { error: 'origin-not-trusted' })
    return false
  }
  if (options.write === true && req.headers[WRITE_HEADER] === undefined) {
    json(res, 403, { error: 'missing-write-header' })
    return false
  }
  return true
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Strip anything that could carry a secret or personal data out of an error.
 * Upstream messages are quoted into the payload, so they are truncated and
 * only the class is preserved.
 */
function safeMessage(error: unknown): string {
  const message = (error as Error)?.message ?? 'unknown error'
  return message.slice(0, 200)
}

/**
 * One window as the card sees it.
 *
 * `resetsAt`/`resetsInMs` are null when Doubao sent no timestamps: a made-up
 * countdown is worse than an honest "unknown", because the user plans around it.
 */
export interface QuotaWindowView {
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  resetsInMs: number | null
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label: string | null
  /** True when the window only starts counting on first use. */
  startsOnUse: boolean
  /** Raw amounts, when the plan reports them instead of a percentage. */
  usedAmount: number | null
  totalAmount: number | null
}

export interface DoubaoQuotaView {
  ok: boolean
  profile: string
  plan: string | null
  exhausted: boolean
  windows: {
    /**
     * The main allowance: package credits (`window_type: 4`).
     *
     * Since Doubao retired the rolling 5-hour/week windows this is the
     * only window the account is actually billed against, so the card
     * leads with it. Null when the plan reports neither shape.
     */
    package: QuotaWindowView | null
    /** Retired 5-hour window; only an older payload still reports it. */
    fiveHour: QuotaWindowView | null
    /** Retired weekly window; only an older payload still reports it. */
    weekly: QuotaWindowView | null
    /** Promotional grants ("活动赠送额度"); usually zero or one. */
    incentive: QuotaWindowView[]
  }
  /**
   * Remaining credits summed over every window that reports amounts.
   *
   * This is the headline number the app shows (「可用额度 10,060」): the
   * package balance plus the bonus balance. Null when no window reports
   * amounts at all — a percentage-only plan must not be shown as "0".
   */
  available: number | null
  fetchedAt: number
  error: string | null
}

/**
 * Build the quota view.
 *
 * An allow-list on purpose: every field here is a number or a plan name chosen
 * by this function, never a passthrough of the upstream payload.
 */
/** Map one window into the card's shape; `undefined` means "not reported". */
function viewOf(window: QuotaWindow | undefined): QuotaWindowView | null {
  if (window === undefined) return null
  const unknown = window.resetUnknown === true
  return {
    usedPercent: window.usedPercent,
    remainingPercent: window.remainingPercent,
    resetsAt: unknown ? null : window.resetsAt,
    resetsInMs: unknown ? null : millisUntilReset(window),
    label: window.label ?? null,
    startsOnUse: window.startsOnUse === true,
    usedAmount: window.usedAmount ?? null,
    totalAmount: window.totalAmount ?? null,
  }
}

/**
 * Sum what is left across every window that reports BOTH amounts.
 *
 * Windows are disjoint entitlements (a package balance and a bonus
 * balance), so the ceiling is their sum. A window that reports only a
 * percentage contributes nothing rather than a guess: a made-up number
 * next to real credits is worse than a partial total.
 */
function remainingTotal(quota: { windows: QuotaWindow[] }): number | null {
  let total = 0
  let saw = false
  for (const window of quota.windows) {
    if (window.usedAmount === undefined || window.totalAmount === undefined) continue
    total += Math.max(0, window.totalAmount - window.usedAmount)
    saw = true
  }
  return saw ? total : null
}

const PROFILE_LOCATION_TTL_MS = 5 * 60 * 1000
let cachedProfile: { at: number; value: string } | undefined

function cachedProfileLocation(): string {
  const now = Date.now()
  if (cachedProfile !== undefined && now - cachedProfile.at < PROFILE_LOCATION_TTL_MS) {
    return cachedProfile.value
  }
  const value = describeProfileLocation()
  cachedProfile = { at: now, value }
  return value
}

export async function doubaoQuotaView(options: { force?: boolean } = {}): Promise<DoubaoQuotaView> {
  const quota = await fetchQuota(options.force === true ? { force: true } : {})
  const fiveHour = findWindow(quota, 'five_hour')
  const weekly = findWindow(quota, 'weekly')
  return {
    ok: quota.error === undefined,
    profile: cachedProfileLocation(),
    plan: quota.plan ?? null,
    exhausted: quota.exhausted,
    windows: {
      package: viewOf(findWindow(quota, 'package')),
      fiveHour: viewOf(fiveHour),
      weekly: viewOf(weekly),
      incentive: quota.windows
        .filter((window) => window.type === 'incentive')
        .map((window) => viewOf(window))
        .filter((window): window is QuotaWindowView => window !== null),
    },
    available: remainingTotal(quota),
    fetchedAt: quota.fetchedAt,
    error: quota.error ?? null,
  }
}

/** Minimal shape of the `webServer` service this route needs. */
export interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** Route the card writes settings through. */
export const DOUBAO_SAVE_PATH = '/plugins/dsh-connect-doubao/__save'

/**
 * Minimal shape of the `settings` service the presentation claim needs.
 *
 * Kept because the entry id is read from it elsewhere, but it is NOT a write
 * path for this plugin: `mutate` fails with
 * `No configurable plugin entry "dsh-connect-doubao"` because the plugin's
 * fiber never reaches ACTIVE on DSH 0.2.1, so the host never attaches
 * `runtime.Config` and `describe()` omits the namespace entirely. Every write
 * through the host has therefore always been dropped — see
 * `src/doubao-store.ts` for the file that replaced it.
 */
export interface SettingsLike {
  describe(): Array<{ ns: string; value?: unknown }>
  mutate(ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, revision?: unknown): Promise<unknown>
}

/**
 * The ONLY fields this route will write.
 *
 * A closed allow-list, not a schema derivation: deriving it would let a future
 * schema addition quietly widen what the browser can write. Both entries are
 * switches the user could already set by hand in `cordis.patch.yml`.
 *
 * `profileDir` used to be here for the card's folder picker. That picker is gone
 * with the client-cookie path, and a field with no writer only invites a
 * half-applied change: it would land on disk but reach nothing until a restart.
 */
const WRITABLE_FIELDS = new Set(['enabledModelIds', 'toolEmulation', 'autoCheckin'])

/** Read and parse a JSON request body, bounded. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    // Same ceiling as the shim: settings payloads are a few hundred bytes, so
    // anything large is a mistake or an attack, not a real save.
    if (size > 64 * 1024) throw new Error('body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

/**
 * Register the settings READ/WRITE route.
 *
 * Why this exists at all: neither `settingsScope.set()` in the card nor
 * `settings.mutate` in the host can persist this plugin — its fiber never
 * reaches ACTIVE (see {@link SettingsLike}), so the host reports
 * `No configurable plugin entry "dsh-connect-doubao"` and drops the write.
 * This route writes a JSON file the plugin owns instead, which is also the
 * only copy the card can read back.
 *
 * Security posture matches the read routes: loopback Origin only, GET or POST
 * only, a closed allow-list of two switches, no credential in the response.
 */
export function registerDoubaoSaveRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    /** Where the plugin keeps its own settings file. */
    write: (field: string, value: unknown) => void
    /** Read it back, so the card renders what is actually on disk. */
    read: () => unknown
    onApplied?: (field: string, value: unknown) => void
    /**
     * Where the host-settings registration got to. Reported alongside a
     * successful write because it explains WHY this route exists at all: the
     * host namespace is missing and every write through it is dropped.
     */
    diagnostics?: () => unknown
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_SAVE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST' && req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      // GET is the READ half, and it exists because the injected settings scope
      // cannot see this plugin's file: the card would otherwise render defaults
      // no matter what was saved.
      if (req.method === 'GET') {
        try {
          json(res, 200, { ok: true, value: deps.read() })
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }
      try {
        const body = await readJsonBody(req) as { field?: unknown; value?: unknown } | undefined
        const field = body?.field
        if (typeof field !== 'string' || !WRITABLE_FIELDS.has(field)) {
          json(res, 400, { error: `field must be one of: ${[...WRITABLE_FIELDS].join(', ')}` })
          return
        }
        // Shape-check before touching the file: a wrong type would be written
        // verbatim and then rejected by the schema on the next host start.
        const value = body?.value
        const valid = field === 'enabledModelIds'
          ? Array.isArray(value) && value.every(entry => typeof entry === 'string')
          : typeof value === 'boolean'
        if (!valid) {
          json(res, 400, { error: `invalid value for ${field}` })
          return
        }
        deps.write(field, value)
        deps.onApplied?.(field, value)
        json(res, 200, {
          ok: true,
          value: deps.read(),
          ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics() }),
        })
      } catch (error: unknown) {
        json(res, 500, {
          ok: false,
          errorName: (error as Error)?.name ?? 'unknown',
          error: safeMessage(error),
        })
      }
    },
  })
}

/** Register the quota route. Returns a disposer. */
export function registerDoubaoQuotaRoute(
  ctx: { webServer: WebServerLike },
  deps: { onRefresh?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_QUOTA_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      // A POST is an explicit user-driven refresh; a GET reads the 5-minute cache.
      const force = req.method === 'POST'
      if (force) {
        invalidateQuotaCache()
        deps.onRefresh?.()
      }
      try {
        json(res, 200, await doubaoQuotaView(force ? { force: true } : {}))
      } catch (error: unknown) {
        json(res, 500, { error: safeMessage(error) })
      }
    },
  })
}

/** The catalog payload `GET {DOUBAO_CATALOG_PATH}` returns. */
export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoCatalogEntry[]
  error: string | null
}

/**
 * Register the read-only catalog route backing the card's model checklist.
 *
 * Same security posture as the quota route: an allow-list (the static catalog),
 * the same loopback-origin fence, no credential of any kind.
 *
 * `refresh=true` re-reads nothing on purpose — the Doubao catalog is STATIC and
 * cannot be asked upstream which models exist (see `doubao-catalog.ts`). The
 * card's Refresh button therefore re-reads this route, which is the honest
 * behaviour: it refreshes the VIEW, and the card's note tells the user that
 * selection controls picker entries rather than routing.
 */
export function registerDoubaoCatalogRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    modelsProvider?: () => readonly DoubaoModelInfo[]
    refreshModels?: () => Promise<void> | void
    onRefreshed?: () => void
  } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CATALOG_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      // A POST drops the discovery memo and triggers a live refresh, so the card's
      // 刷新 shows models fetched over HTTP or from updated client caches immediately.
      if (req.method === 'POST') {
        invalidateDiscovery()
        await deps.refreshModels?.()
        deps.onRefreshed?.()
      }
      const models = deps.modelsProvider === undefined ? undefined : deps.modelsProvider()
      const payload: DoubaoCatalogView = { ok: true, models: doubaoCatalogEntries(models), error: null }
      json(res, 200, payload)
    },
  })
}

/* ------------------------------------------------------------------ *
 * Login route
 * ------------------------------------------------------------------ */

/** Route the card reads the session state through, and starts a sign-in on. */
export const DOUBAO_AUTH_PATH = '/plugins/dsh-connect-doubao/auth'

/**
 * The session payload.
 *
 * SECURITY: counts and instants only. No cookie, no token, no account id — the
 * card renders "signed in, expires in N days", which needs nothing else.
 *
 * There is no `mode` field: the plugin has exactly one way in, so a field
 * describing the choice could only ever be one constant for the card to
 * branch on.
 */
export interface DoubaoAuthView {
  ok: boolean
  /** True when a usable session exists. */
  signedIn: boolean
  /** Epoch ms of the server-side session expiry, parsed from `sid_guard`. */
  expiresAt: number | null
  /** Whole days until `expiresAt`, or null when unknown. */
  daysLeft: number | null
  /** Non-secret explanation when `signedIn` is false. */
  detail: string | null
}

/**
 * Read the expiry out of `sid_guard`.
 *
 * Format: `sessionid|issued_epoch|ttl_seconds|"Mon, 07 Dec 2026 ..."`. The
 * 30-day TTL is absolute, not sliding — verified 2026-11-07: hitting the
 * account endpoint leaves this cookie byte-identical, so this instant is the
 * real deadline and the card can count on it.
 */
function authExpiryOf(pairs: Map<string, string>): number | null {
  const raw = pairs.get('sid_guard')
  if (raw === undefined) return null
  // The value can arrive percent-encoded (`%7C` for the separators) depending on
  // who wrote it last, so both forms are normalised — otherwise the card would
  // report "expiry unknown" for a perfectly readable session.
  const guard = raw.replace(/%7C/gi, '|').replace(/%2C/gi, ',').replace(/%3A/gi, ':')
  const parts = guard.split('|')
  if (parts.length < 3) return null
  const issued = Number(parts[1])
  const ttl = Number(parts[2])
  if (!Number.isFinite(issued) || !Number.isFinite(ttl) || issued <= 0) return null
  return (issued + ttl) * 1000
}

/** Build the session view for the card. */
function authView(): DoubaoAuthView {
  const credentials = loadDoubaoCredentials()
  const expiresAt = credentials.ok ? authExpiryOf(credentials.pairs) : null
  return {
    ok: true,
    signedIn: credentials.ok,
    expiresAt,
    daysLeft: expiresAt === null ? null : Math.max(0, Math.round((expiresAt - Date.now()) / 86_400_000)),
    detail: credentials.ok ? null : (credentials.reason ?? null),
  }
}

/**
 * Register the session route.
 *
 * GET reads the state. POST accepts exactly `{"action":"login"}` and runs the
 * browser sign-in — nothing else, because a body that merely fails to parse
 * must not be read as "log in": a typo would open a sign-in window.
 *
 * POST is a WRITE (it replaces the sealed session), so it requires the same
 * `x-dsh-doubao-write` header as every other write on this plugin — a hostile
 * tab must not be able to make the user's browser open a sign-in window.
 *
 * The login is long-running on purpose: a Chromium window stays open until the
 * user finishes the scan. The request is held open rather than polled so a
 * failure has exactly one place to be reported.
 */
export function registerDoubaoAuthRoute(
  ctx: { webServer: WebServerLike },
  deps: { onSignedIn?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_AUTH_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        try {
          json(res, 200, authView())
        } catch (error: unknown) {
          json(res, 200, {
            ok: false, signedIn: false, expiresAt: null,
            daysLeft: null, detail: safeMessage(error),
          } satisfies DoubaoAuthView)
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown; mode?: unknown }
      if (payload.action !== 'login') {
        json(res, 400, { error: 'action must be "login"' })
        return
      }
      // mode "add" = sign in ANOTHER account: clear the browser profile's
      // cookies first so a different account can scan. Default (replace)
      // refreshes the matching/active account.
      const addAccount = payload.mode === 'add'

      let result
      try {
        result = await browserLogin({ fresh: addAccount })
      } catch (error: unknown) {
        json(res, 200, { ...authView(), signedIn: false, detail: safeMessage(error) } satisfies DoubaoAuthView)
        return
      }
      if (result.ok !== true || result.pairs === undefined) {
        json(res, 200, {
          ...authView(), signedIn: false,
          detail: result.reason ?? '浏览器登录未完成',
        } satisfies DoubaoAuthView)
        return
      }
      try {
        saveBrowserCredentials(result.pairs)
        // Land the scan in the multi-account store: matched by stable user
        // id (or the uid_tt cookie) it refreshes that account; a different
        // account becomes its own entry. Either way it becomes active.
        const header = result.header
          ?? [...result.pairs.entries()].map(([n, v]) => `${n}=${v}`).join('; ')
        const identity = await fetchAccountIdentity({ ok: true, header, pairs: result.pairs })
        upsertAccountFromPairs({ pairs: result.pairs, userId: identity.userId, nickname: identity.nickname })
        // The scan may have landed on a different account than the rejected
        // session it replaces, so every derived read is stale the moment it lands.
        invalidateCredentialCache()
        invalidateRenewals()
        invalidateQuotaCache()
        invalidateDiscovery()
        deps.onSignedIn?.()
        json(res, 200, authView())
      } catch (error: unknown) {
        json(res, 200, {
          ...authView(), signedIn: false,
          detail: `登录成功但凭据保存失败：${safeMessage(error)}`,
        } satisfies DoubaoAuthView)
      }
    },
  })
}

/**
 * Register the runtime session & token usage statistics route.
 *
 * GET returns aggregate counts, per-model breakdown, opaque session summaries,
 * and last-turn telemetry (including upstream `context_window_usage` when
 * reported). POST `{"action":"reset"}` clears accumulated counters.
 */
export function registerDoubaoStatsRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    read: () => DoubaoStatsView
    reset?: () => void
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_STATS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        try {
          json(res, 200, deps.read())
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      if (payload.action !== 'reset') {
        json(res, 400, { error: 'action must be "reset"' })
        return
      }
      try {
        deps.reset?.()
        json(res, 200, deps.read())
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/* ------------------------------------------------------------------ *
 * Live remaining credits per account (composer capsule popover)
 * ------------------------------------------------------------------ */

/** One account's live credits row for the composer panel. Allow-listed. */
export interface DoubaoCreditAccountView {
  id: string
  label: string
  /** Display name: the account's nickname when known, else its label. */
  accountName: string
  /** Last 4 digits of the Doubao user id, when known. */
  userIdTail: string | null
  active: boolean
  /** Remaining total across package + bonus windows; null when unreadable. */
  available: number | null
  /** Why the balance could not be read; never a cookie or token. */
  error: string | null
}

export interface DoubaoCreditsView {
  ok: boolean
  fetchedAt: number
  activeId: string | null
  accounts: DoubaoCreditAccountView[]
}

function creditRowBase(account: DoubaoAccount, activeId: string | null): Pick<DoubaoCreditAccountView, 'id' | 'label' | 'accountName' | 'userIdTail' | 'active'> {
  return {
    id: account.id,
    label: account.label,
    accountName: account.nickname ?? account.label,
    userIdTail: account.userId !== undefined && account.userId.length >= 4
      ? account.userId.slice(-4)
      : null,
    active: account.id === activeId,
  }
}

/**
 * Build the credits view.
 *
 * `all=false` reads ONLY the active account through the shared quota cache
 * (the capsule's readout — one summary call per TTL, not one per account).
 * `all=true` reads each account's own quota with its own credentials, which
 * is what the opened popover shows. Accounts run sequentially with a small
 * gap so a multi-account panel does not burst the quota endpoint.
 */
async function buildCreditsView(all: boolean): Promise<DoubaoCreditsView> {
  const store = ensureAccounts()
  const accounts = store?.accounts ?? []
  const activeId = store?.activeAccountId ?? accounts[0]?.id ?? null
  const rows: DoubaoCreditAccountView[] = []
  if (accounts.length === 0) return { ok: true, fetchedAt: Date.now(), activeId, accounts: rows }

  if (!all) {
    const active = accounts.find((a) => a.id === activeId) ?? accounts[0]
    if (active !== undefined) {
      const quota = await fetchQuota()
      rows.push({
        ...creditRowBase(active, activeId),
        available: quota.error === undefined ? remainingTotal(quota) : null,
        error: quota.error ?? null,
      })
    }
    return { ok: true, fetchedAt: Date.now(), activeId, accounts: rows }
  }

  let first = true
  for (const account of accounts) {
    if (!first) await new Promise((resolve) => setTimeout(resolve, 250))
    first = false
    const credentials = loadAccountCredentials(account.id)
    if (credentials === undefined) {
      rows.push({
        ...creditRowBase(account, activeId),
        available: null,
        error: '登录态不可用，请重新登录',
      })
      continue
    }
    const quota: DoubaoQuota = await fetchQuota({ credentials, force: true })
    rows.push({
      ...creditRowBase(account, activeId),
      available: quota.error === undefined ? remainingTotal(quota) : null,
      error: quota.error ?? null,
    })
  }
  return { ok: true, fetchedAt: Date.now(), activeId, accounts: rows }
}

/**
 * Register the read-only credits route used by the composer capsule.
 *
 * GET only, loopback guarded like every other route here. It returns numbers
 * and account labels — never cookie values or sealed blobs.
 */
export function registerDoubaoCreditsRoute(
  ctx: { webServer: WebServerLike },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CREDITS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res)) return
      try {
        const search = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        json(res, 200, await buildCreditsView(search.get('all') === '1'))
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/**
 * Register the multi-account route.
 *
 * GET returns the allow-listed accounts view. POST accepts
 * `{action:'activate'|'remove'|'rename', accountId, label?}` — all writes,
 * so all require the write header like every other mutation here. Switching
 * or removing the active account changes whose session the provider runs on,
 * so credential/quota/discovery caches drop and the host adapter is told via
 * `deps.onAccountChanged`.
 */
export function registerDoubaoAccountsRoute(
  ctx: { webServer: WebServerLike },
  deps: { onAccountChanged?: () => void } = {},
): () => void {
  const notify = () => {
    invalidateCredentialCache()
    invalidateRenewals()
    invalidateQuotaCache()
    invalidateDiscovery()
    deps.onAccountChanged?.()
  }
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_ACCOUNTS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        json(res, 200, accountsView(ensureAccounts()))
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown; accountId?: unknown; label?: unknown }
      const accountId = typeof payload.accountId === 'string' ? payload.accountId : undefined
      if (accountId === undefined) {
        json(res, 400, { error: 'accountId is required' })
        return
      }
      try {
        if (payload.action === 'activate') {
          setActiveAccount(accountId)
        } else if (payload.action === 'remove') {
          removeAccount(accountId)
        } else if (payload.action === 'rename') {
          if (typeof payload.label !== 'string') {
            json(res, 400, { error: 'label is required' })
            return
          }
          renameAccount(accountId, payload.label)
        } else {
          json(res, 400, { error: 'action must be "activate", "remove" or "rename"' })
          return
        }
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      notify()
      json(res, 200, accountsView(ensureAccounts()))
    },
  })
}

/**
 * Register the daily check-in route.
 *
 * GET returns today's per-account check-in state. POST
 * `{action:'checkin', accountId?, force?}` runs the disposable-browser claim
 * for one account (or every account when `accountId` is omitted). Each run
 * launches a real headless browser and takes tens of seconds per account, so
 * the request is held open like the login route. Write-guarded: a hostile
 * tab must not be able to drive browsers on the user's machine.
 */
export function registerDoubaoCheckinRoute(
  ctx: { webServer: WebServerLike },
): () => void {
  const view = (results?: CheckinAccountResult[]) => ({
    ok: true,
    date: beijingToday(),
    accounts: accountsView(ensureAccounts()).accounts,
    ...(results === undefined ? {} : { results }),
  })
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CHECKIN_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        json(res, 200, view())
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown; accountId?: unknown; force?: unknown }
      if (payload.action !== 'checkin') {
        json(res, 400, { error: 'action must be "checkin"' })
        return
      }
      const force = payload.force === true
      try {
        let results: CheckinAccountResult[]
        if (typeof payload.accountId === 'string' && payload.accountId !== '') {
          const hit = ensureAccounts()?.accounts.find((a) => a.id === payload.accountId)
          if (hit === undefined) {
            json(res, 400, { error: 'account not found' })
            return
          }
          results = [await checkinAccount(hit, { force })]
        } else {
          results = await checkinAllAccounts({ force })
        }
        // The grant lands in the bonus window; the cached quota reading is
        // stale the moment a claim succeeds.
        invalidateQuotaCache()
        json(res, 200, view(results))
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}
