/**
 * Multi-account store: every browser sign-in is one account.
 *
 * On disk at `~/.dsh/doubao-accounts.json`:
 *
 *   { version: 1, activeAccountId, autoSwitch, poolIds,
 *     accounts: [{ id, label, userId, nickname, createdAt, source,
 *                  sealed (base64 DPAPI blob), savedAt, lastCheckin? }] }
 *
 * Compatibility, deliberately:
 *  - The schema matches the sibling `dsh-connect-doubao-plus` store, so an
 *    account list built there (or a legacy single-account seal migrated here)
 *    loads unchanged — including the sealed payload format from
 *    `./doubao-auth.ts`, which both plugins share.
 *  - When the store is absent/empty but the legacy single-account file
 *    (`doubao-credentials-browser.dpapi`) exists, it is MIGRATED into account
 *    #1 without a DPAPI round-trip (the sealed bytes are just re-homed), so
 *    existing users keep their sign-in with no scan.
 *
 * The ACTIVE account is the session the chat provider runs on (see
 * `loadDoubaoCredentials` in `./doubao-auth.ts`); the others exist so the
 * daily check-in can claim each account's grant. Switching the active
 * account invalidates the credential cache at the call site.
 *
 * SECURITY: `sealed` is a DPAPI (current-user) ciphertext. Nothing in this
 * module logs cookie values, and the card view built from the store is an
 * explicit allow-list (label / nickname / truncated user id / timestamps).
 *
 * @module dsh-connect-doubao/accounts
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  legacySealedBase64,
  sealCredentials,
  sealedMissingCoreCookies,
  unsealCredentials,
  type DoubaoCredentials,
} from './doubao-auth.ts'

export interface AccountCheckinRecord {
  /** Beijing calendar day (YYYY-MM-DD) this result belongs to. */
  date: string
  /** Epoch ms of the attempt. */
  at: number
  /** claimed = grant taken now; already = server said done today; failed. */
  status: 'claimed' | 'already' | 'failed'
  /** Points granted/expected, when the server reported it. */
  reward?: number
  /** Failure text when status is 'failed'. Never a secret. */
  error?: string
}

export interface DoubaoAccount {
  id: string
  label: string
  userId: string | undefined
  nickname: string | undefined
  createdAt: number
  source: string
  sealed: string
  savedAt: number
  lastCheckin?: AccountCheckinRecord
}

export interface DoubaoAccountsStore {
  version: 1
  activeAccountId: string | undefined
  autoSwitch: boolean
  poolIds: string[]
  accounts: DoubaoAccount[]
}

/** Card-facing view of one account. Allow-listed: no sealed blob, no cookies. */
export interface DoubaoAccountView {
  id: string
  label: string
  nickname: string | null
  /** Last 4 digits of the user id — enough to tell accounts apart on the card. */
  userIdTail: string | null
  active: boolean
  inPool: boolean
  savedAt: number
  lastCheckin: AccountCheckinRecord | null
}

export interface DoubaoAccountsView {
  ok: boolean
  activeAccountId: string | null
  autoSwitch: boolean
  accounts: DoubaoAccountView[]
}

export function accountsFilePath(): string {
  return join(homedir(), '.dsh', 'doubao-accounts.json')
}

function emptyStore(): DoubaoAccountsStore {
  return { version: 1, activeAccountId: undefined, autoSwitch: false, poolIds: [], accounts: [] }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Parse one stored account, or undefined when it is not a usable entry. */
function parseAccount(value: unknown): DoubaoAccount | undefined {
  const row = asRecord(value)
  const id = asString(row?.id)
  const sealed = asString(row?.sealed)
  if (row === undefined || id === undefined || sealed === undefined) return undefined
  const checkin = asRecord(row.lastCheckin)
  const lastCheckin: AccountCheckinRecord | undefined =
    checkin !== undefined && typeof checkin.date === 'string' && typeof checkin.at === 'number'
      && (checkin.status === 'claimed' || checkin.status === 'already' || checkin.status === 'failed')
      ? {
          date: checkin.date,
          at: checkin.at,
          status: checkin.status,
          ...(typeof checkin.reward === 'number' ? { reward: checkin.reward } : {}),
          ...(typeof checkin.error === 'string' ? { error: checkin.error } : {}),
        }
      : undefined
  return {
    id,
    label: asString(row.label) ?? '豆包账号',
    userId: asString(row.userId),
    nickname: asString(row.nickname),
    createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
    source: asString(row.source) ?? 'browser',
    sealed,
    savedAt: typeof row.savedAt === 'number' ? row.savedAt : Date.now(),
    ...(lastCheckin === undefined ? {} : { lastCheckin }),
  }
}

/** Read the store. Undefined when the file is absent or unusable. Never throws. */
export function readAccountsStore(path: string = accountsFilePath()): DoubaoAccountsStore | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
  const store = asRecord(parsed)
  if (store === undefined || store.version !== 1 || !Array.isArray(store.accounts)) return undefined
  const accounts = store.accounts
    .map(parseAccount)
    .filter((entry): entry is DoubaoAccount => entry !== undefined)
  const activeAccountId = asString(store.activeAccountId)
  return {
    version: 1,
    activeAccountId: accounts.some((a) => a.id === activeAccountId)
      ? activeAccountId
      : accounts[0]?.id,
    autoSwitch: store.autoSwitch === true,
    poolIds: Array.isArray(store.poolIds)
      ? store.poolIds.filter((id): id is string => typeof id === 'string')
      : [],
    accounts,
  }
}

/** Persist the store atomically (temp file + rename), owner-only mode. */
export function writeAccountsStore(store: DoubaoAccountsStore, path: string = accountsFilePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid.toString()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, path)
  } catch (error: unknown) {
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
}

/**
 * The store, migrating the legacy single-account file into account #1 when
 * the store does not exist yet. Migration only re-homes the sealed bytes —
 * no DPAPI round-trip, so it is cheap enough to run on a credential load.
 * Returns undefined when there is neither a store nor a legacy session.
 */
export function ensureAccounts(path: string = accountsFilePath()): DoubaoAccountsStore | undefined {
  const existing = readAccountsStore(path)
  if (existing !== undefined && existing.accounts.length > 0) return existing
  const sealed = legacySealedBase64()
  if (sealed === undefined) return existing
  const now = Date.now()
  const account: DoubaoAccount = {
    id: randomUUID(),
    label: '豆包账号 1',
    userId: undefined,
    nickname: undefined,
    createdAt: now,
    source: 'legacy',
    sealed,
    savedAt: now,
  }
  const store: DoubaoAccountsStore = {
    version: 1,
    activeAccountId: account.id,
    autoSwitch: false,
    poolIds: [account.id],
    accounts: [account],
  }
  try {
    writeAccountsStore(store, path)
  } catch {
    return store
  }
  return store
}

/** Find the account a fresh sign-in belongs to: stable user id first. */
function findByUserId(
  accounts: readonly DoubaoAccount[],
  userId: string | undefined,
  uidCookie: string | undefined,
): DoubaoAccount | undefined {
  if (userId !== undefined) {
    const hit = accounts.find((a) => a.userId === userId)
    if (hit !== undefined) return hit
  }
  if (uidCookie !== undefined) {
    const hit = accounts.find((a) => a.userId === uidCookie)
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * Save a fresh browser sign-in as an account and make it active.
 *
 * Matching: by stable user id (identity fetch), then by the `uid_tt` cookie.
 * A sign-in whose account is already stored refreshes that entry (this is the
 * ordinary "重新登录" path). An unmatched sign-in becomes a new account —
 * which is what makes "添加账号" work: scan a different account and it lands
 * as its own entry instead of overwriting the first.
 */
export function upsertAccountFromPairs(input: {
  pairs: Map<string, string>
  userId?: string | undefined
  nickname?: string | undefined
  path?: string | undefined
}): DoubaoAccount {
  const path = input.path ?? accountsFilePath()
  const store = ensureAccounts(path) ?? emptyStore()
  const sealed = sealCredentials(input.pairs)
  const now = Date.now()
  const uidCookie = input.pairs.get('uid_tt')
  const match = findByUserId(store.accounts, input.userId, uidCookie)
  if (match !== undefined) {
    match.sealed = sealed
    match.savedAt = now
    if (input.userId !== undefined) match.userId = input.userId
    else if (match.userId === undefined && uidCookie !== undefined) match.userId = uidCookie
    if (input.nickname !== undefined) match.nickname = input.nickname
    store.activeAccountId = match.id
    if (!store.poolIds.includes(match.id)) store.poolIds.push(match.id)
    writeAccountsStore(store, path)
    return match
  }
  const account: DoubaoAccount = {
    id: randomUUID(),
    label: `豆包账号 ${store.accounts.length + 1}`,
    userId: input.userId ?? uidCookie,
    nickname: input.nickname,
    createdAt: now,
    source: 'browser',
    sealed,
    savedAt: now,
  }
  store.accounts.push(account)
  store.activeAccountId = account.id
  store.poolIds.push(account.id)
  writeAccountsStore(store, path)
  return account
}

/** Switch the active account (the session the chat provider runs on). */
export function setActiveAccount(id: string, path: string = accountsFilePath()): DoubaoAccountsStore {
  const store = ensureAccounts(path) ?? emptyStore()
  const hit = store.accounts.find((a) => a.id === id)
  if (hit === undefined) throw new Error('account not found')
  store.activeAccountId = hit.id
  writeAccountsStore(store, path)
  return store
}

/** Remove one account. Removing the active one activates the next in line. */
export function removeAccount(id: string, path: string = accountsFilePath()): DoubaoAccountsStore {
  const store = ensureAccounts(path) ?? emptyStore()
  store.accounts = store.accounts.filter((a) => a.id !== id)
  store.poolIds = store.poolIds.filter((poolId) => poolId !== id)
  if (store.activeAccountId === id) store.activeAccountId = store.accounts[0]?.id
  writeAccountsStore(store, path)
  return store
}

/** Rename an account's card label. */
export function renameAccount(id: string, label: string, path: string = accountsFilePath()): DoubaoAccountsStore {
  const trimmed = label.trim().slice(0, 40)
  if (trimmed === '') throw new Error('label must not be empty')
  const store = ensureAccounts(path) ?? emptyStore()
  const hit = store.accounts.find((a) => a.id === id)
  if (hit === undefined) throw new Error('account not found')
  hit.label = trimmed
  writeAccountsStore(store, path)
  return store
}

/**
 * Drop the active account's sealed session after the server rejected it.
 * The entry stays (so the card can show "needs re-login" per account) but it
 * no longer loads as a usable session; an emptied store falls back to the
 * legacy file, which the caller clears in the same breath.
 */
export function revokeActiveAccount(path: string = accountsFilePath()): void {
  if (!existsSync(path)) return
  const store = readAccountsStore(path)
  if (store === undefined || store.activeAccountId === undefined) return
  const hit = store.accounts.find((a) => a.id === store.activeAccountId)
  if (hit === undefined) return
  hit.sealed = ''
  try { writeAccountsStore(store, path) } catch { /* best effort */ }
}

/**
 * Credentials for one account. Undefined when the account is unknown or its
 * sealed session is unusable (revoked, or no longer carrying core cookies).
 */
export function loadAccountCredentials(
  id: string,
  path: string = accountsFilePath(),
): DoubaoCredentials | undefined {
  const store = ensureAccounts(path)
  const hit = store?.accounts.find((a) => a.id === id)
  if (hit === undefined || hit.sealed === '') return undefined
  return unsealCredentials(hit.sealed)
}

/**
 * The active account's credentials for `loadDoubaoCredentials`:
 *  - `ok`       usable session;
 *  - `broken`   an active account exists but its session is unusable —
 *               reported, never silently replaced by another account;
 *  - undefined  no accounts store at all (legacy single-file path applies).
 */
export function loadActiveAccountCredentials(
  path: string = accountsFilePath(),
): { kind: 'ok'; credentials: DoubaoCredentials } | { kind: 'broken'; reason: string } | undefined {
  const store = ensureAccounts(path)
  if (store === undefined || store.accounts.length === 0) return undefined
  const active = store.accounts.find((a) => a.id === store.activeAccountId) ?? store.accounts[0]
  if (active === undefined) return undefined
  if (active.sealed === '') {
    return { kind: 'broken', reason: `账号「${active.label}」的登录态已被服务端拒绝，请重新登录。` }
  }
  const credentials = unsealCredentials(active.sealed)
  if (credentials === undefined) {
    const missing = sealedMissingCoreCookies(active.sealed)
    return {
      kind: 'broken',
      reason: missing !== undefined && missing.length > 0
        ? `账号「${active.label}」登录态不完整（缺少 ${missing.join(', ')}），请重新登录。`
        : `账号「${active.label}」的登录态无法解密，请重新登录。`,
    }
  }
  return { kind: 'ok', credentials }
}

/** Record one check-in attempt outcome on its account. Never throws. */
export function recordCheckinResult(id: string, record: AccountCheckinRecord, path: string = accountsFilePath()): void {
  try {
    const store = readAccountsStore(path)
    if (store === undefined) return
    const hit = store.accounts.find((a) => a.id === id)
    if (hit === undefined) return
    hit.lastCheckin = record
    writeAccountsStore(store, path)
  } catch { /* a lost record only means a re-check next round */ }
}

/** The card-facing accounts view. Allow-listed fields only. */
export function accountsView(store: DoubaoAccountsStore | undefined): DoubaoAccountsView {
  const accounts = (store?.accounts ?? []).map((a): DoubaoAccountView => ({
    id: a.id,
    label: a.label,
    nickname: a.nickname ?? null,
    userIdTail: a.userId !== undefined && a.userId.length >= 4 ? a.userId.slice(-4) : null,
    active: a.id === store?.activeAccountId,
    inPool: store?.poolIds.includes(a.id) ?? true,
    savedAt: a.savedAt,
    lastCheckin: a.lastCheckin ?? null,
  }))
  return {
    ok: true,
    activeAccountId: store?.activeAccountId ?? null,
    autoSwitch: store?.autoSwitch === true,
    accounts,
  }
}
