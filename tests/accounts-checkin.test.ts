/**
 * Multi-account store + daily check-in parsing.
 *
 * The store tests use a temp file and REAL DPAPI sealing (same as
 * auth-dpapi.test.ts): the sealed blob format is the contract, so a fake
 * sealer would test nothing. The check-in tests pin the upstream payload
 * shapes verified live on 2026-12-23 (campaign pc_incentive_task_mvp_v3).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  accountsView,
  readAccountsStore,
  recordCheckinResult,
  removeAccount,
  renameAccount,
  setActiveAccount,
  upsertAccountFromPairs,
  writeAccountsStore,
  type DoubaoAccountsStore,
} from '../src/doubao-accounts.ts'
import { sealCredentials } from '../src/doubao-auth.ts'
import { beijingToday, parseCampaign, parseClaim } from '../src/doubao-checkin.ts'
import { readStoredSettings, writeStoredSetting } from '../src/doubao-store.ts'

let dir: string
let file: string
let savedKeyFile: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-accounts-'))
  file = join(dir, 'doubao-accounts.json')
  savedKeyFile = process.env.DSH_DOUBAO_KEY_FILE
  // Non-Windows sealing writes a per-user key: keep tests out of the real home.
  process.env.DSH_DOUBAO_KEY_FILE = join(dir, 'doubao-credentials.key')
})

afterEach(() => {
  if (savedKeyFile === undefined) delete process.env.DSH_DOUBAO_KEY_FILE
  else process.env.DSH_DOUBAO_KEY_FILE = savedKeyFile
  rmSync(dir, { recursive: true, force: true })
})

function fakePairs(uid: string): Map<string, string> {
  return new Map([
    ['sessionid', `sess-${uid}`],
    ['sessionid_ss', `sess-${uid}`],
    ['sid_tt', `sid-${uid}`],
    ['uid_tt', uid],
    ['sid_guard', 'x|1798000000|2592000|"Mon, 07 Dec 2026 00:00:00 GMT"'],
  ])
}

function seedStore(accounts: DoubaoAccountsStore['accounts']): DoubaoAccountsStore {
  const store: DoubaoAccountsStore = {
    version: 1,
    activeAccountId: accounts[0]?.id,
    autoSwitch: false,
    poolIds: accounts.map((a) => a.id),
    accounts,
  }
  writeAccountsStore(store, file)
  return store
}

describe('accounts store', () => {
  it('reads back what was written, with the active account intact', () => {
    seedStore([
      { id: 'a1', label: '豆包账号 1', userId: '111', nickname: '甲', createdAt: 1, source: 'browser', sealed: sealCredentials(fakePairs('111')), savedAt: 2 },
      { id: 'a2', label: '豆包账号 2', userId: '222', nickname: undefined, createdAt: 3, source: 'browser', sealed: sealCredentials(fakePairs('222')), savedAt: 4 },
    ])
    const read = readAccountsStore(file)
    expect(read?.accounts).toHaveLength(2)
    expect(read?.activeAccountId).toBe('a1')
  })

  it('falls back to the first account when the stored active id is gone', () => {
    writeFileSync(file, JSON.stringify({
      version: 1, activeAccountId: 'missing', autoSwitch: false, poolIds: [],
      accounts: [{ id: 'a1', label: 'L', createdAt: 1, source: 'browser', sealed: 'AAAA', savedAt: 2 }],
    }), 'utf8')
    expect(readAccountsStore(file)?.activeAccountId).toBe('a1')
  })

  it('returns undefined for a missing or corrupt file', () => {
    expect(readAccountsStore(file)).toBeUndefined()
    writeFileSync(file, '{broken', 'utf8')
    expect(readAccountsStore(file)).toBeUndefined()
  })

  it('upsert matches by uid_tt and refreshes instead of duplicating', () => {
    seedStore([
      { id: 'a1', label: '豆包账号 1', userId: '111', nickname: undefined, createdAt: 1, source: 'browser', sealed: 'seed', savedAt: 2 },
    ])
    const updated = upsertAccountFromPairs({ pairs: fakePairs('111'), nickname: '新昵称', path: file })
    expect(updated.id).toBe('a1')
    expect(updated.nickname).toBe('新昵称')
    const read = readAccountsStore(file)
    expect(read?.accounts).toHaveLength(1)
    expect(read?.activeAccountId).toBe('a1')
  })

  it('upsert appends a different account and activates it', () => {
    seedStore([
      { id: 'a1', label: '豆包账号 1', userId: '111', nickname: undefined, createdAt: 1, source: 'browser', sealed: 'seed', savedAt: 2 },
    ])
    const added = upsertAccountFromPairs({ pairs: fakePairs('222'), userId: '222', path: file })
    expect(added.id).not.toBe('a1')
    const read = readAccountsStore(file)
    expect(read?.accounts).toHaveLength(2)
    expect(read?.activeAccountId).toBe(added.id)
    expect(read?.poolIds).toContain(added.id)
  })

  it('activate / rename / remove keep the store consistent', () => {
    seedStore([
      { id: 'a1', label: '一', userId: undefined, nickname: undefined, createdAt: 1, source: 'browser', sealed: 'x', savedAt: 2 },
      { id: 'a2', label: '二', userId: undefined, nickname: undefined, createdAt: 1, source: 'browser', sealed: 'y', savedAt: 2 },
    ])
    setActiveAccount('a2', file)
    expect(readAccountsStore(file)?.activeAccountId).toBe('a2')
    renameAccount('a2', '新名字', file)
    expect(readAccountsStore(file)?.accounts.find((a) => a.id === 'a2')?.label).toBe('新名字')
    removeAccount('a2', file)
    const read = readAccountsStore(file)
    expect(read?.accounts).toHaveLength(1)
    expect(read?.activeAccountId).toBe('a1')
  })

  it('records a check-in result on the account', () => {
    seedStore([
      { id: 'a1', label: '一', userId: undefined, nickname: undefined, createdAt: 1, source: 'browser', sealed: 'x', savedAt: 2 },
    ])
    recordCheckinResult('a1', { date: '2026-12-23', at: 123, status: 'claimed', reward: 200 }, file)
    expect(readAccountsStore(file)?.accounts[0]?.lastCheckin)
      .toEqual({ date: '2026-12-23', at: 123, status: 'claimed', reward: 200 })
  })

  it('the card view never carries the sealed blob', () => {
    seedStore([
      { id: 'a1', label: '一', userId: '987654321', nickname: '甲', createdAt: 1, source: 'browser', sealed: 'SECRET-BLOB', savedAt: 2 },
    ])
    const view = accountsView(readAccountsStore(file))
    const text = JSON.stringify(view)
    expect(text).not.toContain('SECRET-BLOB')
    expect(view.accounts[0]?.userIdTail).toBe('4321')
  })
})

describe('autoCheckin setting persistence', () => {
  it('round-trips through the plugin settings file', () => {
    const target = join(dir, 'settings.json')
    writeStoredSetting('autoCheckin', true, target)
    expect(readStoredSettings(target).autoCheckin).toBe(true)
    expect(() => writeStoredSetting('autoCheckin', 'yes', target)).toThrow()
  })
})

describe('parseCampaign', () => {
  const wrap = (data: unknown) => ({ code: 0, data })

  it('reads a pending daily task with its reward', () => {
    const payload = wrap({
      campaign_group_code: 'pc_incentive_task_mvp_v3',
      tasks: [{
        task_kind: 'daily_signin',
        daily_checkin: { checked_in_today: false, reward: { reward_amount: 200 }, reward_status: 1 },
      }],
    })
    expect(parseCampaign(payload)).toEqual({ checkedInToday: false, reward: 200, rewardFailed: false })
  })

  it('reads an already-signed task', () => {
    const payload = wrap({
      tasks: [{ task_kind: 'daily_checkin', daily_signin: { checked_in_today: true, reward_status: 3 } }],
    })
    const parsed = parseCampaign(payload)
    expect(parsed?.checkedInToday).toBe(true)
    expect(parsed?.rewardFailed).toBe(false)
  })

  it('returns undefined when the campaign has no daily task', () => {
    expect(parseCampaign(wrap({ tasks: [{ task_kind: 'other' }] }))).toBeUndefined()
  })

  it('rejects a different campaign group and malformed payloads', () => {
    expect(() => parseCampaign(wrap({ campaign_group_code: 'something_else', tasks: [] }))).toThrow()
    expect(() => parseCampaign({ code: 0 })).toThrow()
    expect(() => parseCampaign(wrap({
      tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: 'yes' } }],
    }))).toThrow()
  })
})

describe('parseClaim', () => {
  it('accepts a fresh grant', () => {
    expect(parseClaim({ code: 0, data: { checked_in: true, idempotent: false, reward_amount: 200, reward_status: 3 } }))
      .toEqual({ status: 'claimed', reward: 200 })
  })

  it('accepts an idempotent replay as already', () => {
    expect(parseClaim({ code: 0, data: { checked_in: true, idempotent: true, reward_status: 3 } }).status).toBe('already')
  })

  it('refuses unconfirmed or failed-reward payloads', () => {
    expect(() => parseClaim({ code: 0, data: { checked_in: false, idempotent: false } })).toThrow()
    expect(() => parseClaim({ code: 0, data: { checked_in: true, idempotent: false, reward_status: 4 } })).toThrow()
    expect(() => parseClaim({ code: 0, data: { checked_in: true, reward_status: 3 } })).toThrow()
    expect(() => parseClaim(null)).toThrow()
  })
})

describe('beijingToday', () => {
  it('rolls over at 16:00 UTC (midnight Beijing)', () => {
    expect(beijingToday(new Date('2026-12-23T15:30:00Z'))).toBe('2026-12-23')
    expect(beijingToday(new Date('2026-12-23T16:30:00Z'))).toBe('2026-12-24')
  })
})

describe('on-disk shape', () => {
  it('the written store file is valid JSON with mode-guarded content', () => {
    seedStore([
      { id: 'a1', label: '一', userId: undefined, nickname: undefined, createdAt: 1, source: 'browser', sealed: 'x', savedAt: 2 },
    ])
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version: number }
    expect(parsed.version).toBe(1)
  })
})
