/**
 * Daily check-in through the OFFICIAL activity page in a disposable browser.
 *
 * WHY NOT A PLAIN HTTP CALL. The claim endpoint
 * (`POST /alice/ug/campaign/landing/checkin`) cannot be called on its own:
 * the page's own flow is a PAIR — `landing/report` records the click on a
 * specific card, and only then does `landing/checkin` grant. A bare claim is
 * refused with `710010702 系统错误` no matter which body is sent. The official
 * page also refuses a claim whose click was synthesised by `HTMLElement.click()`:
 * the request chain sees an untrusted event even when every signature is valid.
 *
 * So this module does what the user would do: open the official activity page
 * in a throwaway headless Chrome/Edge carrying the saved session, let the
 * page's own SDK build the requests, click the real button with CDP mouse
 * events, and allow exactly ONE claim request through (Fetch interception).
 * Nothing is replayed and no signature is generated here; the temporary
 * profile is deleted afterwards. The +200 points land in the account's
 * 「活动赠送额度」bonus window.
 *
 * Verified live 2026-12-23 (campaign `pc_incentive_task_mvp_v3`, daily grant
 * 200 points, balance re-read via quota).
 *
 * @module dsh-connect-doubao/checkin
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  browserLaunchFlags,
  findBrowser,
  openSocket,
  readBrowserFingerprint,
  type SocketLike,
} from './doubao-auth-browser.ts'
import {
  ensureAccounts,
  loadAccountCredentials,
  recordCheckinResult,
  type AccountCheckinRecord,
  type DoubaoAccount,
} from './doubao-accounts.ts'

const CHECKIN_ORIGIN = 'https://www.doubao.com'
const ACTIVITY_URL = `${CHECKIN_ORIGIN}/pc/agent-explore?enter_method=fixed_entry`
const ACTIVITY_PATHNAME = '/pc/agent-explore'
const CLAIM_PATH = '/alice/ug/campaign/landing/checkin'
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
const ACCOUNT_URL = `${CHECKIN_ORIGIN}/passport/account/info/v2/?aid=497858&device_platform=web`
const CAMPAIGN_GROUP = 'pc_incentive_task_mvp_v3'
/** The official client's compatibility marker on activity requests. */
const COMPATIBILITY_MARKER = 'SamanthaDoubao/2.38.18'
const DEFAULT_TIMEOUT_MS = 90_000
const COOKIE_BATCH_DELAY_MS = 1500

export class CheckinError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, code: string, status = 502) {
    super(message)
    this.name = 'CheckinError'
    this.code = code
    this.status = status
  }
}

function fail(code: string, message: string, status = 502): CheckinError {
  return new CheckinError(message, code, status)
}

function unconfirmed(): CheckinError {
  return fail('CHECKIN_UNCONFIRMED', '尚未确认签到及奖励结果。请在豆包官方页面检查，勿重复提交。')
}

/* ------------------------------------------------------------------ *
 * Payload parsing (exported for tests)
 * ------------------------------------------------------------------ */

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Numbers may arrive raw or formatted ("1,200"). */
function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined
  if (typeof value === 'string' && /^\d[\d,]*$/.test(value)) {
    const parsed = Number(value.replaceAll(',', ''))
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function parseUserId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value)) return value
  return undefined
}

export interface CampaignTaskState {
  checkedInToday: boolean
  reward: number | undefined
  rewardFailed: boolean
}

/**
 * Read the daily task out of a campaign detail response. A missing task is
 * meaningful only in a well-formed reply for THIS campaign; a malformed reply
 * must not be mistaken for "this account has no activity".
 */
export function parseCampaign(payload: unknown): CampaignTaskState | undefined {
  const data = recordOf(recordOf(payload)?.data)
  if (data === undefined || !Array.isArray(data.tasks)
    || data.tasks.some((task) => recordOf(task) === undefined)) {
    throw fail('CHECKIN_UPSTREAM_ERROR', '豆包签到活动响应缺少有效任务列表，请在官方页面确认状态。')
  }
  const group = stringOf(data.campaign_group_code) ?? stringOf(data.campaign_code)
  if (group !== undefined && group !== CAMPAIGN_GROUP) {
    throw fail('CHECKIN_UPSTREAM_ERROR', '豆包签到活动响应未确认当前活动，请在官方页面确认状态。')
  }
  const task = data.tasks
    .map(recordOf)
    .find((row) => row?.task_kind === 'daily_signin' || row?.task_kind === 'daily_checkin' || row?.campaign_code === 'daily_signin')
  if (task === undefined) return undefined
  const daily = recordOf(task.daily_checkin) ?? recordOf(task.daily_signin)
  if (daily === undefined || typeof daily.checked_in_today !== 'boolean') {
    throw fail('CHECKIN_UPSTREAM_ERROR', '豆包签到任务状态尚未确认，请在官方页面确认状态。')
  }
  return {
    checkedInToday: daily.checked_in_today,
    reward: numberOf(recordOf(daily.reward)?.reward_amount),
    rewardFailed: numberOf(daily.reward_status) === 4,
  }
}

/** Only the upstream's explicit acknowledgement proves a successful claim. */
export function parseClaim(payload: unknown): { status: 'claimed' | 'already'; reward: number | undefined } {
  const data = recordOf(recordOf(payload)?.data)
  if (data === undefined || data.checked_in !== true) throw unconfirmed()
  if (numberOf(data.reward_status) === 4) {
    throw fail('CHECKIN_REWARD_FAILED', '豆包已记录签到，但签到奖励发放失败，请在官方页面查看。')
  }
  if (typeof data.idempotent !== 'boolean') throw unconfirmed()
  return {
    status: data.idempotent === true ? 'already' : 'claimed',
    reward: numberOf(data.reward_amount),
  }
}

function assertBusiness(payload: Record<string, unknown> | undefined, httpStatus: number, phase: string): void {
  const code = numberOf(payload?.code ?? payload?.error_code)
  if (httpStatus === 401 || httpStatus === 403 || code === 710012001) {
    throw fail('SESSION_EXPIRED', '豆包未接受当前登录会话，请重新登录。', 401)
  }
  if (code === 710022004) {
    throw fail('RISK_CONTROL', '豆包要求人机验证，请在官方页面完成验证后再试。', 429)
  }
  if (httpStatus === 429) throw fail('RATE_LIMITED', '豆包暂时限制了请求，请稍后再试。', 429)
  if (httpStatus !== 200 || !(code === 0 || code === 200)) {
    const labels: Record<string, string> = {
      identity: '核验签到账号', activity: '读取签到活动', claim: '提交签到', verification: '确认签到结果',
    }
    const details: string[] = []
    if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) details.push(`HTTP ${String(httpStatus)}`)
    if (code !== undefined && Number.isSafeInteger(code)) details.push(`上游错误码 ${String(code)}`)
    if (code === undefined) details.push('缺少有效业务状态码')
    const advice = phase === 'claim' || phase === 'verification'
      ? '请先在豆包官方页面核对签到和奖励结果，再决定是否重试。'
      : '尚未提交领取请求，请在豆包官方页面检查登录和活动状态。'
    throw fail('CHECKIN_UPSTREAM_ERROR', `${labels[phase] ?? '签到'}失败${details.length > 0 ? `（${details.join('，')}）` : ''}。${advice}`)
  }
}

/** Beijing calendar day (YYYY-MM-DD) — the check-in day boundary Doubao uses. */
export function beijingToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now)
}

/* ------------------------------------------------------------------ *
 * Disposable browser over CDP
 * ------------------------------------------------------------------ */

interface NetEntry {
  kind: 'activity' | 'claim'
  order: number
  httpStatus?: number
  responseOrder?: number
  payload?: Record<string, unknown>
  parsed: boolean
  task?: CampaignTaskState
  parseError?: unknown
}

class CdpConnection {
  private nextId = 0
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }>()
  onEvent: ((frame: Record<string, unknown>) => void) | undefined

  constructor(private readonly socket: SocketLike) {
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string' || data === '') return
      let frame: Record<string, unknown>
      try { frame = JSON.parse(data) as Record<string, unknown> } catch { return }
      if (typeof frame.id === 'number') {
        const request = this.pending.get(frame.id)
        if (request === undefined) return
        this.pending.delete(frame.id)
        clearTimeout(request.timer)
        if (frame.error !== undefined) request.reject(fail('BROWSER_PROTOCOL', '无法读取独立签到浏览器的状态。'))
        else request.resolve(recordOf(frame.result) ?? {})
        return
      }
      try { this.onEvent?.(frame) } catch { /* listener errors must not kill the socket */ }
    })
    const drop = (error: unknown) => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timer)
        request.reject(error)
      }
      this.pending.clear()
    }
    socket.addEventListener('close', () => drop(fail('BROWSER_CLOSED', '后台签到浏览器已退出，未能确认签到结果。', 409)))
    socket.addEventListener('error', () => drop(fail('BROWSER_PROTOCOL', '独立签到浏览器连接异常。')))
  }

  static async connect(url: string, signal: AbortSignal): Promise<CdpConnection> {
    const socket = openSocket(url)
    if (socket === undefined) throw fail('BROWSER_PROTOCOL', '当前 Node 版本不支持 WebSocket，无法启动签到浏览器。')
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        const removable = socket as unknown as { removeEventListener?: (name: string, fn: unknown) => void }
        removable.removeEventListener?.('open', opened)
        removable.removeEventListener?.('error', failed)
        signal.removeEventListener('abort', aborted)
      }
      const opened = () => { cleanup(); resolve() }
      const failed = () => { cleanup(); reject(fail('BROWSER_PROTOCOL', '无法连接独立签到浏览器。')) }
      const aborted = () => { cleanup(); reject(fail('ABORTED', '签到已取消。', 499)) }
      socket.addEventListener('open', opened)
      socket.addEventListener('error', failed)
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) aborted()
    })
    return new CdpConnection(socket)
  }

  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(fail('BROWSER_TIMEOUT', '独立签到浏览器响应超时，已停止签到。'))
      }, 20_000)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      socket_send(this.socket, JSON.stringify({
        id, method, params, ...(sessionId !== undefined ? { sessionId } : {}),
      }))
    })
  }

  isClosed(): boolean {
    return (this.socket as unknown as { readyState?: number }).readyState === 3
  }

  close(): void {
    try { this.socket.close() } catch { /* already closed */ }
  }
}

function socket_send(socket: SocketLike, data: string): void {
  socket.send(data)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(fail('ABORTED', '签到已取消。', 499)) }, { once: true })
  })
}

function terminateBrowser(child: ChildProcess): void {
  if (child.pid === undefined) return
  if (process.platform !== 'win32') {
    // Detached on Linux/macOS: signal the browser's whole process group so
    // renderer/GPU children do not hold the temporary profile open.
    try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone already */ } }
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* gone already */ } }
    return
  }
  try {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    try { child.kill() } catch { /* gone already */ }
  }
}

export function checkinBrowserDir(): string {
  return join(homedir(), '.dsh', 'doubao-checkin-browser')
}

interface LaunchedBrowser {
  cdp: CdpConnection
  sessionId: string
  targetId: string
  isClosed: () => boolean
  close: () => Promise<void>
}

async function launchCheckinBrowser(options: {
  directory: string
  signal: AbortSignal
}): Promise<LaunchedBrowser> {
  options.signal.throwIfAborted()
  const executable = findBrowser()
  if (executable === undefined) throw fail('BROWSER_NOT_FOUND', '未找到 Chrome / Edge / Chromium，请安装浏览器后再签到。', 400)
  mkdirSync(options.directory, { recursive: true })
  const profile = mkdtempSync(join(options.directory, 'checkin-browser-'))
  let child: ChildProcess | undefined
  let cdp: CdpConnection | undefined
  let exited = false
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= (async () => {
      if (cdp !== undefined) {
        cdp.call('Browser.close').catch(() => {})
        cdp.close()
      }
      if (child !== undefined) terminateBrowser(child)
      for (let attempt = 0; attempt < 5; attempt++) {
        try { rmSync(profile, { recursive: true, force: true }); return } catch { await sleep(100) }
      }
      throw fail('BROWSER_CLEANUP_FAILED', '后台签到浏览器已退出，但临时目录清理失败，请检查本机目录权限。')
    })()
    return closing
  }
  try {
    child = spawn(executable, [
      '--headless=new',
      '--window-size=1280,900',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      ...browserLaunchFlags(),
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32', shell: false })
    child.once('exit', () => { exited = true })
    child.once('error', () => { exited = true })

    let wsUrl: string | undefined
    const deadline = Date.now() + 20_000
    while (!exited && Date.now() < deadline) {
      options.signal.throwIfAborted()
      try {
        const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/)
        if (/^\d+$/.test(port ?? '') && Number(port) > 0 && Number(port) < 65536
          && /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(path ?? '')) {
          wsUrl = `ws://127.0.0.1:${String(Number(port))}${path}`
          break
        }
      } catch { /* not written yet */ }
      await sleep(100, options.signal)
    }
    if (wsUrl === undefined) throw fail('BROWSER_START_FAILED', '独立签到浏览器未能启动，请检查浏览器后重试。')
    cdp = await CdpConnection.connect(wsUrl, options.signal)
    const targets = await cdp.call('Target.getTargets')
    const targetInfos = Array.isArray(targets.targetInfos) ? targets.targetInfos.map(recordOf) : []
    const target = targetInfos.find((row) => row?.type === 'page' && row.url === 'about:blank' && typeof row.targetId === 'string')
    if (target === undefined || typeof target.targetId !== 'string') {
      throw fail('BROWSER_START_FAILED', '无法定位本次后台签到页面。')
    }
    const attached = await cdp.call('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    if (typeof attached.sessionId !== 'string') throw fail('BROWSER_PROTOCOL', '无法连接本次独立签到页面。')
    const connection = cdp
    return {
      cdp: connection,
      sessionId: attached.sessionId,
      targetId: target.targetId,
      isClosed: () => exited || connection.isClosed(),
      close,
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

/* ------------------------------------------------------------------ *
 * One check-in run
 * ------------------------------------------------------------------ */

export type CheckinOutcome =
  | { status: 'claimed' | 'already'; reward: number | undefined }
  | { status: 'pending'; reward: undefined }
  | { status: 'unavailable'; reward: undefined }

export interface CheckinRunOptions {
  pairs: Map<string, string>
  expectedUserId?: string | undefined
  /** Read-only: observe today's state, never click. */
  readOnly?: boolean
  timeoutMs?: number | undefined
  directory?: string | undefined
  signal?: AbortSignal | undefined
}

async function runCheckinBrowser(options: CheckinRunOptions): Promise<CheckinOutcome> {
  const expectedUserId = options.expectedUserId === undefined ? undefined : parseUserId(options.expectedUserId)
  if (options.expectedUserId !== undefined && expectedUserId === undefined) {
    throw fail('IDENTITY_INCOMPLETE', '当前账号缺少稳定用户身份，请重新登录后再签到。', 400)
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw fail('INVALID_CONFIG', '签到等待时间无效。', 400)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const signal = options.signal === undefined
    ? controller.signal
    : AbortSignal.any([options.signal, controller.signal])

  let runtime: LaunchedBrowser | undefined
  let finished = false
  let forwarded = 0
  let armed = false
  let failure: unknown
  let sequence = 0
  let claimNetworkId: string | undefined
  const requests = new Map<string, NetEntry>()
  const readOnly = options.readOnly === true

  const launchTask = (task: Promise<unknown>) => {
    task.catch((error: unknown) => {
      if (finished) return
      failure = error instanceof CheckinError ? error : fail('BROWSER_PROTOCOL', '无法确认独立签到浏览器的响应。')
    })
  }

  try {
    runtime = await launchCheckinBrowser({ directory: options.directory ?? checkinBrowserDir(), signal })
    const { cdp, sessionId, targetId } = runtime
    const call = (method: string, params: Record<string, unknown> = {}, page = true) => {
      signal.throwIfAborted()
      return cdp.call(method, params, page ? sessionId : undefined)
    }
    const check = () => {
      signal.throwIfAborted()
      if (failure !== undefined) throw failure
      if (runtime?.isClosed()) throw fail('BROWSER_CLOSED', '后台签到浏览器已退出，未能确认签到结果。', 409)
    }

    cdp.onEvent = (frame) => {
      if (finished || signal.aborted) return
      sequence += 1
      const params = recordOf(frame.params) ?? {}
      if ((frame.method === 'Target.targetDestroyed' && params.targetId === targetId)
        || (frame.method === 'Target.detachedFromTarget' && params.sessionId === sessionId)) {
        failure = fail('BROWSER_CLOSED', '后台签到浏览器已退出，未能确认签到结果。', 409)
        return
      }
      if (frame.sessionId !== sessionId) return
      const request = recordOf(params.request)

      if (frame.method === 'Fetch.requestPaused' && typeof params.requestId === 'string') {
        let valid = false
        try {
          const url = new URL(String(request?.url))
          valid = url.origin === CHECKIN_ORIGIN && url.pathname === CLAIM_PATH && request?.method === 'POST'
            && recordOf(JSON.parse(String(request.postData)))?.scene === CAMPAIGN_GROUP
        } catch { /* invalid stays invalid */ }
        if (!readOnly && valid && armed && forwarded === 0) {
          armed = false
          const networkId = typeof params.networkId === 'string' ? params.networkId : undefined
          if (networkId === undefined) {
            failure = unconfirmed()
            launchTask(call('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }))
            return
          }
          forwarded += 1
          claimNetworkId = networkId
          launchTask(call('Fetch.continueRequest', { requestId: params.requestId }))
        } else {
          if (!readOnly && forwarded === 0) failure = unconfirmed()
          launchTask(call('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }))
        }
        return
      }

      if (frame.method === 'Network.requestWillBeSent' && typeof params.requestId === 'string' && request?.method === 'POST') {
        try {
          const url = new URL(String(request.url))
          const body = recordOf(JSON.parse(String(request.postData)))
          if (url.origin === CHECKIN_ORIGIN) {
            if (url.pathname === DETAIL_PATH && body?.campaign_group_code === CAMPAIGN_GROUP) {
              requests.set(params.requestId, { kind: 'activity', order: sequence, parsed: false })
            }
            if (url.pathname === CLAIM_PATH && body?.scene === CAMPAIGN_GROUP) {
              requests.set(params.requestId, { kind: 'claim', order: sequence, parsed: false })
            }
          }
        } catch { /* not JSON we track */ }
        return
      }

      const entry = typeof params.requestId === 'string' ? requests.get(params.requestId) : undefined
      if (entry === undefined) return
      if (frame.method === 'Network.responseReceived') {
        const status = numberOf(recordOf(params.response)?.status)
        if (status !== undefined) entry.httpStatus = status
        entry.responseOrder = sequence
        return
      }
      if (frame.method === 'Network.loadingFailed') {
        if (entry.kind === 'claim' && params.requestId === claimNetworkId) failure = unconfirmed()
        return
      }
      if (frame.method !== 'Network.loadingFinished') return
      if (entry.kind === 'claim' && params.requestId !== claimNetworkId) return
      launchTask((async () => {
        const response = await call('Network.getResponseBody', { requestId: params.requestId })
        if (finished) return
        if (typeof response.body !== 'string' || response.body.length > 2_000_000) throw unconfirmed()
        let payload: Record<string, unknown> | undefined
        try {
          payload = recordOf(JSON.parse(
            response.base64Encoded === true
              ? Buffer.from(response.body, 'base64').toString('utf8')
              : response.body,
          ))
        } catch { throw unconfirmed() }
        if (payload === undefined) throw unconfirmed()
        assertBusiness(payload, entry.httpStatus ?? 0, entry.kind === 'claim' ? 'claim' : forwarded > 0 ? 'verification' : 'activity')
        entry.payload = payload
        if (entry.kind === 'activity') {
          try {
            const task = parseCampaign(payload)
            if (task !== undefined) entry.task = task
          } catch (error) { entry.parseError = error }
          if (entry.parseError !== undefined) throw unconfirmed()
        }
        entry.parsed = true
      })())
    }

    await call('Page.enable')
    await call('Runtime.enable')
    await call('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 })
    await call('Fetch.enable', {
      patterns: [{ urlPattern: `${CHECKIN_ORIGIN}${CLAIM_PATH}*`, requestStage: 'Request' }],
    })

    const version = await call('Browser.getVersion', {}, false)
    if (typeof version.userAgent !== 'string' || version.userAgent.trim() === '' || /[\r\n]/.test(version.userAgent)) {
      throw fail('BROWSER_PROTOCOL', '无法读取独立浏览器身份。')
    }

    await call('Network.setCookies', {
      cookies: [...options.pairs.entries()].map(([name, value]) => ({
        name,
        value,
        domain: '.doubao.com',
        path: '/',
        secure: true,
        httpOnly: !/(?:csrf|xsrf)/i.test(name) && /^(?:session|sid(?:_|$)|uid(?:_|$)|passport)/i.test(name),
        sameSite: 'Lax',
      })),
    })

    const evaluate = async (expression: string): Promise<Record<string, unknown>> => {
      const result = await call('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, userGesture: true,
      })
      if (result.exceptionDetails !== undefined) {
        throw fail('BROWSER_PROTOCOL', '无法读取豆包官方页面，请在浏览器中检查。')
      }
      return recordOf(recordOf(result.result)?.value) ?? {}
    }

    const waitForPage = async (): Promise<boolean> => {
      const deadline = Date.now() + 10_000
      let wrongPage = false
      for (;;) {
        check()
        try {
          const state = await evaluate(`({
            ready: document.readyState !== 'loading',
            activityPage: location.origin === ${JSON.stringify(CHECKIN_ORIGIN)} && location.pathname === ${JSON.stringify(ACTIVITY_PATHNAME)},
            wrongOrigin: location.href !== 'about:blank' && (location.origin !== ${JSON.stringify(CHECKIN_ORIGIN)} || location.pathname !== ${JSON.stringify(ACTIVITY_PATHNAME)}),
          })`)
          if (state.ready === true && state.activityPage === true) return true
          wrongPage = state.ready === true && state.wrongOrigin === true
        } catch (error) {
          if (!(error instanceof CheckinError) || !['BROWSER_PROTOCOL', 'BROWSER_TIMEOUT'].includes(error.code)
            || Date.now() >= deadline) throw error
        }
        if (Date.now() >= deadline) {
          if (wrongPage) return false
          throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面未能打开，请检查网络后重试。')
        }
        await sleep(100, signal)
      }
    }

    const navigateToActivity = async () => {
      if ((await call('Page.navigate', { url: ACTIVITY_URL })).errorText !== undefined) {
        throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面未能打开，请检查网络后重试。')
      }
      if (!await waitForPage()) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面发生跳转，请在豆包官方页面检查。')
    }

    await navigateToActivity()

    // Present the saved web identity (minus the headless tells) plus the
    // official client's compatibility marker, then reload under that identity.
    const uaData = recordOf(await evaluate(`(async () => {
      const data = navigator.userAgentData;
      if (!data || typeof data.getHighEntropyValues !== 'function') return null;
      const high = await data.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64']);
      return { brands: data.brands, platform: data.platform, mobile: data.mobile, ...high };
    })()`))
    const brandList = (value: unknown) => (Array.isArray(value) ? value : []).flatMap((entry) => {
      const row = recordOf(entry)
      return row !== undefined && typeof row.brand === 'string' && typeof row.version === 'string'
        ? [{ brand: row.brand, version: row.version }]
        : []
    })
    const brands = brandList(uaData?.brands)
    const fullVersionList = brandList(uaData?.fullVersionList)
    if (uaData === undefined || brands.length === 0 || fullVersionList.length === 0
      || typeof uaData.platform !== 'string' || uaData.platform === ''
      || typeof uaData.platformVersion !== 'string' || typeof uaData.architecture !== 'string'
      || typeof uaData.model !== 'string' || typeof uaData.mobile !== 'boolean'
      || typeof uaData.bitness !== 'string' || typeof uaData.wow64 !== 'boolean') {
      throw fail('BROWSER_PROTOCOL', '无法读取独立浏览器的客户端提示信息，已停止签到。')
    }
    const savedUa = readBrowserFingerprint()?.userAgent?.replace(/[\r\n]/g, '').trim()
    const cleanUa = (ua: string) => ua
      .replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, '')
      .replace(/\bHeadlessChrome\//g, 'Chrome/')
      .trim()
    await call('Emulation.setUserAgentOverride', {
      userAgent: `${cleanUa(savedUa !== undefined && savedUa !== '' ? savedUa : version.userAgent)} ${COMPATIBILITY_MARKER}`,
      acceptLanguage: 'zh-CN,zh;q=0.9',
      userAgentMetadata: {
        brands,
        fullVersionList,
        platform: uaData.platform,
        platformVersion: uaData.platformVersion,
        architecture: uaData.architecture,
        model: uaData.model,
        mobile: uaData.mobile,
        bitness: uaData.bitness,
        wow64: uaData.wow64,
      },
    })
    for (const [id, entry] of requests) if (entry.kind === 'activity') requests.delete(id)
    await navigateToActivity()

    const identity = async (): Promise<boolean> => {
      check()
      const result = await evaluate(`(async () => {
        if (location.origin !== ${JSON.stringify(CHECKIN_ORIGIN)} || location.pathname !== ${JSON.stringify(ACTIVITY_PATHNAME)}) return { wrongOrigin: true };
        const r = await fetch(${JSON.stringify(ACCOUNT_URL)}, { credentials: 'include', redirect: 'error' });
        let text = '';
        if (r.body) {
          const reader = r.body.getReader(); const decoder = new TextDecoder(); const parts = []; let size = 0; let complete = false;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) { complete = true; break; }
              size += value.byteLength; if (size > 1048576) return { httpStatus: r.status };
              parts.push(decoder.decode(value, { stream: true }));
            }
            parts.push(decoder.decode());
            text = parts.join('');
          } finally { if (!complete) void reader.cancel().catch(() => {}); reader.releaseLock(); }
        }
        let p; try { p = JSON.parse(text); } catch { return { httpStatus: r.status }; }
        if (!p || typeof p !== 'object' || Array.isArray(p)) return { httpStatus: r.status };
        const d = p.data;
        return { httpStatus: r.status, code: p.code ?? p.error_code ?? 0, accountCode: d?.error_code ?? 0, userId: d?.user_id_str ?? d?.user_id ?? d?.uid };
      })()`)
      if (result.wrongOrigin === true) return false
      assertBusiness(result, numberOf(result.httpStatus) ?? 0, forwarded > 0 ? 'verification' : 'identity')
      if (numberOf(result.accountCode) !== 0) throw fail('SESSION_EXPIRED', '豆包未接受当前登录会话，请重新登录。', 401)
      const actual = parseUserId(result.userId)
      if (actual === undefined) throw fail('IDENTITY_UNCONFIRMED', '无法确认当前浏览器的登录身份，已停止签到。', 409)
      if (expectedUserId !== undefined && actual !== expectedUserId) {
        throw fail('ACCOUNT_CHANGED', '后台签到浏览器中的账号与所选账号不一致，已停止签到。', 409)
      }
      return true
    }

    if (!await identity()) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面发生跳转，请在豆包官方页面检查。')

    const waitActivity = async (afterOrder = -1): Promise<NetEntry | undefined> => {
      for (;;) {
        check()
        const hit = [...requests.values()]
          .filter((entry) => entry.kind === 'activity' && entry.parsed && entry.order > afterOrder)
          .at(-1)
        if (hit !== undefined) return hit
        await sleep(100, signal)
      }
    }

    const initial = await waitActivity()
    if (initial?.task?.rewardFailed === true) {
      throw fail('CHECKIN_REWARD_FAILED', '豆包签到奖励发放失败，请在官方页面查看。')
    }
    if (readOnly) {
      if (initial?.task === undefined) return { status: 'unavailable', reward: undefined }
      return initial.task.checkedInToday
        ? { status: 'already', reward: initial.task.reward }
        : { status: 'pending', reward: undefined }
    }
    if (initial?.task === undefined) return { status: 'unavailable', reward: undefined }
    if (initial.task.checkedInToday) return { status: 'already', reward: initial.task.reward }

    const buttonExpression = (withPoint: boolean) => `(() => {
      if (location.origin !== ${JSON.stringify(CHECKIN_ORIGIN)} || location.pathname !== ${JSON.stringify(ACTIVITY_PATHNAME)}) return { wrongOrigin: true };
      const b = [...document.querySelectorAll('button,[role="button"]')].filter(e =>
        e.textContent?.replace(/\\s/g, '') === '立即签到' && !e.disabled
        && e.getAttribute('aria-disabled') !== 'true' && e.getClientRects().length
        && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none');
      if (b.length !== 1) return { count: b.length };
      ${withPoint
        ? `b[0].scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
           const r = b[0].getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
           if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !b[0].contains(document.elementFromPoint(x, y))) return { blocked: true };
           return { count: 1, x, y };`
        : 'return { count: 1 };'}
    })()`

    let clickPosition: { x: number; y: number } | undefined
    for (;;) {
      check()
      const candidate = await evaluate(buttonExpression(false))
      if (candidate.wrongOrigin === true) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面发生跳转，请在豆包官方页面检查。')
      if (typeof candidate.count === 'number' && candidate.count > 1) {
        throw fail('CHECKIN_BUTTON_UNCONFIRMED', `检测到 ${String(candidate.count)} 个可用的「立即签到」按钮，无法唯一确认，已停止签到。`, 409)
      }
      if (candidate.count !== 1) { await sleep(100, signal); continue }
      if (!await identity()) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面发生跳转，请在豆包官方页面检查。')
      const point = await evaluate(buttonExpression(true))
      if (point.wrongOrigin === true) throw fail('BROWSER_NAVIGATION_FAILED', '豆包活动页面发生跳转，请在豆包官方页面检查。')
      if (point.blocked === true || point.count !== 1 || typeof point.x !== 'number' || typeof point.y !== 'number'
        || !Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0) {
        throw fail('CHECKIN_BUTTON_UNCONFIRMED', '无法确认官方签到按钮的可点击位置，已停止签到。', 409)
      }
      clickPosition = { x: point.x, y: point.y }
      break
    }

    const { x, y } = clickPosition
    check()
    armed = true
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    check()
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    check()
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })

    for (;;) {
      check()
      const claim = claimNetworkId === undefined ? undefined : requests.get(claimNetworkId)
      if (claim?.parsed === true && claim.payload !== undefined) {
        const result = parseClaim(claim.payload)
        if (numberOf(recordOf(claim.payload.data)?.reward_status) !== 3) throw unconfirmed()
        const confirmed = [...requests.values()]
          .filter((entry) => entry.kind === 'activity' && entry.parsed && entry.order > (claim.responseOrder ?? Number.MAX_SAFE_INTEGER))
          .at(-1)
        if (confirmed !== undefined) {
          if (confirmed.task?.checkedInToday !== true || confirmed.task.rewardFailed) throw unconfirmed()
          if (!await identity()) throw unconfirmed()
          return result
        }
      }
      await sleep(100, signal)
    }
  } catch (error) {
    if (signal.aborted) {
      if (forwarded > 0) throw unconfirmed()
      throw fail('ABORTED', '签到已取消。', 499)
    }
    if (error instanceof CheckinError) throw error
    throw fail('BROWSER_PROTOCOL', '独立浏览器签到未完成，请在豆包官方页面检查。')
  } finally {
    finished = true
    armed = false
    clearTimeout(timer)
    await runtime?.close().catch(() => {})
  }
}

/* ------------------------------------------------------------------ *
 * Account-level API
 * ------------------------------------------------------------------ */

export interface CheckinAccountResult {
  accountId: string
  label: string
  status: 'claimed' | 'already' | 'failed' | 'unavailable' | 'skipped'
  reward: number | undefined
  date: string
  /** Failure text when status is 'failed'. */
  error?: string
  /** True when skipped because this Beijing day already recorded a result. */
  skippedToday?: boolean
}

function expectedUserIdOf(account: DoubaoAccount, pairs: Map<string, string>): string | undefined {
  return account.userId ?? pairs.get('uid_tt')
}

/**
 * Check in ONE account. Records the outcome on the account first (so a crash
 * between claim and record still leaves the day guarded by the server's own
 * idempotent answer next time). Same-day repeats short-circuit locally
 * unless `force` — the server would say "already" anyway, but a browser run
 * costs a minute and a risk-control surface for nothing.
 */
export async function checkinAccount(
  account: DoubaoAccount,
  options: { force?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CheckinAccountResult> {
  const date = beijingToday()
  const base = { accountId: account.id, label: account.label, date }
  if (options.force !== true && account.lastCheckin?.date === date
    && (account.lastCheckin.status === 'claimed' || account.lastCheckin.status === 'already')) {
    return {
      ...base, status: 'already', reward: account.lastCheckin.reward, skippedToday: true,
    }
  }
  const finish = (result: CheckinAccountResult): CheckinAccountResult => {
    const record: AccountCheckinRecord = {
      date,
      at: Date.now(),
      status: result.status === 'claimed' || result.status === 'already' ? result.status : 'failed',
      ...(result.reward !== undefined ? { reward: result.reward } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
    recordCheckinResult(account.id, record)
    return result
  }
  const credentials = loadAccountCredentials(account.id)
  if (credentials === undefined) {
    return finish({
      ...base, status: 'failed', reward: undefined,
      error: `账号「${account.label}」没有可用的登录态，请重新登录。`,
    })
  }
  try {
    const outcome = await runCheckinBrowser({
      pairs: credentials.pairs,
      expectedUserId: expectedUserIdOf(account, credentials.pairs),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    })
    if (outcome.status === 'pending') {
      // Clicked path verifies before returning claimed/already; a pending
      // here means the page never settled — treat as unconfirmed failure.
      return finish({
        ...base, status: 'failed', reward: undefined,
        error: '签到未确认：官方页面仍显示待签到，请在官方页面核对后重试。',
      })
    }
    return finish({ ...base, status: outcome.status, reward: outcome.reward })
  } catch (error: unknown) {
    const message = error instanceof CheckinError
      ? error.message
      : `签到失败：${(error as Error)?.message ?? String(error)}`
    return finish({ ...base, status: 'failed', reward: undefined, error: message })
  }
}

/**
 * Batch check-in over every saved account, sequentially (parallel browsers
 * against one IP invite risk control). One account's failure never stops the
 * rest; each result is recorded before the next account starts.
 */
export async function checkinAllAccounts(
  options: { force?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CheckinAccountResult[]> {
  const store = ensureAccounts()
  const accounts = store?.accounts ?? []
  const results: CheckinAccountResult[] = []
  for (const [index, account] of accounts.entries()) {
    if (index > 0) await sleep(COOKIE_BATCH_DELAY_MS, options.signal).catch(() => {})
    results.push(await checkinAccount(account, options))
  }
  return results
}

/** Existence probe for diagnostics: browser binary present? */
export function checkinBrowserAvailable(): boolean {
  return findBrowser() !== undefined
}
