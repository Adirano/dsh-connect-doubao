/**
 * The composer credits route: per-account remaining totals (package + bonus)
 * for the active account or every saved account.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sealCredentials } from '../src/doubao-auth.ts'
import { accountsFilePath, writeAccountsStore } from '../src/doubao-accounts.ts'
import { DOUBAO_CREDITS_PATH, registerDoubaoCreditsRoute } from '../src/doubao-status.ts'

const PACKAGE_WINDOW = {
  end_time: 1_795_505_409_041, start_time: 0, item_type: 1, less_than_one_percent: false,
  total_amount: '9,000', used_amount: '449', used_percent: 4, window_type: 4,
}
const BONUS_GRANT = {
  end_time: 1_795_225_599_150, start_time: 0, item_type: 0, less_than_one_percent: false,
  total_amount: '1,600', used_amount: '782', used_percent: 48, window_type: 3,
}
const QUOTA_PAYLOAD = {
  code: 0,
  data: {
    window_limit_section: { window_limit_groups: [{ feature_group_name: '套餐', window_limits: [PACKAGE_WINDOW] }] },
    incentive_quota_section: { window_limit_groups: [{ feature_group_name: '活动赠送额度', window_limits: [BONUS_GRANT] }] },
    current_subscription: { display: { short_name: '免费体验' } },
    member_info: { hasActiveSubscription: false },
  },
}

function pairsFor(uid: string): Map<string, string> {
  return new Map([
    ['sessionid', `sess-${uid}`],
    ['sessionid_ss', `sess-${uid}`],
    ['sid_tt', `sid-${uid}`],
    ['uid_tt', uid],
    ['sid_guard', 'x|1798000000|2592000|"Mon, 07 Dec 2026 00:00:00 GMT"'],
  ])
}

let home: string
let savedUserProfile: string | undefined
let savedHome: string | undefined
let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined

beforeEach(() => {
  savedUserProfile = process.env.USERPROFILE
  savedHome = process.env.HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-credits-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  handler = undefined
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (savedUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedUserProfile
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(home, { recursive: true, force: true })
})

async function call(url: string): Promise<{ status: number; json: Record<string, unknown> }> {
  if (handler === undefined) {
    registerDoubaoCreditsRoute({
      webServer: {
        register(route: { handler: typeof handler }) {
          handler = route.handler
          return () => {}
        },
      },
    })
  }
  let status = 0
  let body = ''
  const res = {
    writeHead(code: number) { status = code; return this },
    end(text: string) { body = text; return this },
  } as unknown as ServerResponse
  await handler!({
    method: 'GET',
    url,
    headers: { host: '127.0.0.1:59923' },
  } as unknown as IncomingMessage, res)
  return { status, json: JSON.parse(body) as Record<string, unknown> }
}

describe('GET /plugins/dsh-connect-doubao/credits', () => {
  it.skipIf(process.platform !== 'win32')('returns the active account balance and all-account table', async () => {
    mkdirSync(join(home, '.dsh'), { recursive: true })
    const sealed1 = sealCredentials(pairsFor('111'))
    const sealed2 = sealCredentials(pairsFor('222'))
    writeAccountsStore({
      version: 1,
      activeAccountId: 'a2',
      autoSwitch: false,
      poolIds: ['a1', 'a2'],
      accounts: [
        { id: 'a1', label: '豆包账号 1', userId: '1111', nickname: '哒哒哒', createdAt: 1, source: 'browser', sealed: sealed1, savedAt: 2 },
        { id: 'a2', label: '豆包账号 2', userId: '2222', nickname: '用户291027', createdAt: 1, source: 'browser', sealed: sealed2, savedAt: 2 },
      ],
    }, accountsFilePath())

    const fetchMock = vi.fn(async () => new Response(JSON.stringify(QUOTA_PAYLOAD), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    // Capsule readout: only the active account, one upstream call.
    const active = await call(DOUBAO_CREDITS_PATH)
    expect(active.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const activeRows = active.json.accounts as Array<Record<string, unknown>>
    expect(activeRows).toHaveLength(1)
    expect(activeRows[0]).toMatchObject({
      id: 'a2', accountName: '用户291027', userIdTail: '2222', active: true, available: 9369, error: null,
    })

    // Opened popover: every account, each with its own upstream read.
    const all = await call(`${DOUBAO_CREDITS_PATH}?all=1`)
    expect(all.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const rows = all.json.accounts as Array<Record<string, unknown>>
    expect(rows.map((r) => [r.accountName, r.available, r.active])).toEqual([
      ['哒哒哒', 9369, false],
      ['用户291027', 9369, true],
    ])
    expect(all.json.activeId).toBe('a2')
    // No secrets in the route payload.
    expect(JSON.stringify(all.json)).not.toMatch(/sessionid|sid_tt|uid_tt|sealed|sess-|sid-/i)
  }, 30_000)

  it('rejects non-GET methods', async () => {
    registerDoubaoCreditsRoute({
      webServer: {
        register(route: { handler: typeof handler }) {
          handler = route.handler
          return () => {}
        },
      },
    })
    let status = 0
    let body = ''
    const res = {
      writeHead(code: number) { status = code; return this },
      end(text: string) { body = text; return this },
    } as unknown as ServerResponse
    await handler!({ method: 'POST', url: DOUBAO_CREDITS_PATH, headers: { host: '127.0.0.1:59923' } } as unknown as IncomingMessage, res)
    expect(status).toBe(405)
    expect(JSON.parse(body)).toEqual({ error: 'method not allowed' })
  })

  it('returns an empty list when no accounts are saved', async () => {
    const result = await call(DOUBAO_CREDITS_PATH)
    expect(result.status).toBe(200)
    expect(result.json.ok).toBe(true)
    expect(result.json.accounts).toEqual([])
  })
})
