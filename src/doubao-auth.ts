/**
 * Doubao credentials — the sealed browser session, and the DPAPI helper under it.
 *
 * WHY THERE IS ONLY ONE SOURCE
 *
 * This module used to decrypt the desktop client's cookie jar: read the DPAPI
 * master key out of `<User Data>\Local State`, open
 * `<User Data>\Default\Network\Cookies` as SQLite, AES-GCM each `v10` value and
 * strip Chrome's host-binding prefix. It was removed, not merely deprecated,
 * because of a defect that no amount of care could fix from outside the app:
 *
 *   the client holds `Default\Network\Cookies` with an EXCLUSIVE lock while it
 *   runs, and this plugin exists precisely for an account whose app IS running.
 *   So the live read failed in the normal case, the code fell back to a 12-hour
 *   sealed copy, and once the server rotated the session every request was
 *   rejected upstream — with a local state that still looked "signed in", and
 *   therefore no local explanation for the user.
 *
 * The browser sign-in in `./doubao-auth-browser.ts` has neither of those
 * failure modes: it captures the cookies over CDP from a throwaway Chromium
 * profile, so there is no lock to lose, and what this module seals is exactly
 * what was just captured, so there is no stale copy to prefer. One source also
 * means one account: no fallback can silently serve whoever else happened to be
 * signed in somewhere on this machine.
 *
 * SECURITY: cookie values live in this process's memory and in one file sealed
 * with Windows DPAPI (current-user scope), which no other Windows account and no
 * other machine can open. Nothing here is logged, and nothing leaves except the
 * outbound request's `Cookie:` header.
 *
 * @module dsh-connect-doubao/auth
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
// The multi-account store (`./doubao-accounts.ts`) seals through this module,
// and this module resolves the active account through it. The cycle is safe:
// both sides only define functions at module scope and call each other at
// request time, never during initialisation.
import { loadActiveAccountCredentials, revokeActiveAccount } from './doubao-accounts.ts'

export interface DoubaoCredentials {
  /** Cookie pairs ready for a `Cookie:` header. */
  header: string
  /** Individual pairs, for selective use (e.g. msToken in a query string). */
  pairs: Map<string, string>
  /** True when a usable session was loaded. */
  ok: boolean
  /** Human-readable reason when `ok` is false. Never contains a secret. */
  reason?: string
}

/**
 * How long a loaded session stays in the process cache.
 *
 * Not a security boundary: DPAPI unprotect costs a PowerShell child process, and
 * every upstream call wants the header, so the cache is what keeps a chat turn
 * from spawning one process per request. Doubao rotates its own cookies
 * server-side; the first rejected request is the accurate expiry signal.
 */
export const CREDENTIAL_TTL_MS = 10 * 60 * 1000

/**
 * Core cookie names Doubao actually requires to authenticate an account.
 *
 * `browserLogin()` still waits briefly for the full 9-cookie jar below so
 * anti-bot and expiry cookies (`sid_guard`, `ttwid`, `s_v_web_id`, ...) are
 * captured whenever issued, while `loadBrowserCredentials()` will not discard an
 * otherwise working session merely because an auxiliary tracking cookie was
 * blocked or delayed on a user's machine.
 */
export const CORE_AUTH_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
] as const

/**
 * Full cookie set Doubao's web/client stack normally sets.
 * Verified in M1/M2: this exact set authenticated while the app was closed.
 */
export const REQUIRED_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'sid_guard',
  'uid_tt',
  'ttwid',
  'odin_tt',
  'passport_csrf_token',
  's_v_web_id',
] as const

/* ------------------------------------------------------------------ *
 * Windows DPAPI
 * ------------------------------------------------------------------ */

interface DataBlob {
  cbData: number
  pbData: Buffer
}

/**
 * Absolute path to Windows PowerShell, or the bare name as a last resort.
 *
 * Resolving through PATH means a planted `powershell.exe` earlier in the search
 * order receives this call's input on stdin — which is a session cookie or the
 * DPAPI master key. The system copy lives at a fixed location, so ask for it.
 */
function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}

/**
 * The environment handed to the DPAPI helper.
 *
 * An explicit allow-list rather than a spread of the host environment: that
 * environment carries every API key this DSH install has, and none of them has
 * any business in a process whose only job is one crypt32 call.
 */
function dpapiChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of [
    'SystemRoot',
    'windir',
    'SystemDrive',
    'ComSpec',
    'PATH',
    'PATHEXT',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'OS',
    'PROCESSOR_ARCHITECTURE',
  ]) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  if (env.SystemRoot === undefined && env.windir !== undefined) env.SystemRoot = env.windir
  return env
}

const DPAPI_OK_PREFIX = 'DSH_DPAPI_OK:'
const BASE64_OUTPUT = /^[A-Za-z0-9+/]+={0,2}$/

class DpapiBlobRejectedError extends Error {
  constructor() {
    super('Windows DPAPI rejected the blob (CryptUnprotectData returned false)')
  }
}

function parseDpapiStdout(result: { status: number | null; stdout: string | null; stderr: string | null; error?: Error }): Buffer {
  if (result.error !== undefined) {
    throw new Error(`Windows DPAPI helper failed to start: ${result.error.message}`)
  }
  const stdout = result.stdout ?? ''
  if (stdout.trim() === '') {
    const stderr = result.stderr ?? ''
    throw new Error(
      `Windows DPAPI helper produced no output (status=${result.status}, ` +
      `stdout=${JSON.stringify(stdout.slice(0, 120))}, ` +
      `stderr=${JSON.stringify(stderr.slice(-400))})`,
    )
  }
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const candidate = line.trim()
    if (!candidate || candidate.startsWith('#') || candidate.startsWith('<')) continue
    if (candidate === 'DPAPI_CALL_FAILED') {
      throw new DpapiBlobRejectedError()
    }
    const payload = candidate.startsWith(DPAPI_OK_PREFIX)
      ? candidate.slice(DPAPI_OK_PREFIX.length)
      : candidate
    if (!BASE64_OUTPUT.test(payload) || payload.length % 4 !== 0) continue
    const decoded = Buffer.from(payload, 'base64')
    if (decoded.length > 0) return decoded
  }
  const stderr = result.stderr ?? ''
  throw new Error(
    `DPAPI helper returned no usable output (status=${result.status}, stderr=${JSON.stringify(stderr.slice(-300))})`,
  )
}

/**
 * Primary DPAPI path using the signed built-in .NET `System.Security` assembly
 * via `-EncodedCommand`: avoids `csc.exe` runtime compilation and temp `.ps1`
 * files, which antivirus / ConstrainedLanguage / AllSigned GPOs often block.
 */
function dpapiCallProtectedData(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  const op = mode === 'protect' ? 'Protect' : 'Unprotect'
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    `  $out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $null, $scope)`,
    '} catch [System.Security.Cryptography.CryptographicException] {',
    "  [Console]::Out.Write('DPAPI_CALL_FAILED')",
    '  exit 3',
    '}',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
  ].join('\r\n')
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  const result = spawnSync(
    powershellPath(),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
      windowsHide: true,
      input: blob.toString('base64'),
      env: dpapiChildEnv(),
    },
  )
  return parseDpapiStdout(result)
}

/**
 * Fallback DPAPI path calling `crypt32.dll` directly via P/Invoke in a temp script.
 * Used only if `System.Security.Cryptography.ProtectedData` could not be loaded.
 */
function dpapiCallNative(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  // The script is written to a temp .ps1 and run with `-File`, not passed via
  // -Command/-EncodedCommand: the C# P/Invoke source needs real newlines, and
  // any inline form flattens the here-string header into a parse error.
  const script = [
    // A param block must be the first statement in the file.
    'param([string]$Mode = "unprotect")',
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    // The C# source is built with -TypeDefinition rather than -MemberDefinition.
    //
    // Two constraints drive that choice, both learned the hard way:
    //  * -MemberDefinition demands -Name, which then moves the struct into a
    //    nested namespace where PowerShell cannot resolve `[DshCrypt.DshDataBlob]`;
    //  * declaring the out-param as `ref IntPtr` is WRONG. The native
    //    DATA_BLOB is { DWORD cbData; pbData } = 16 bytes, but `ref IntPtr`
    //    only writes 8, so the pointer half stays zero and the following
    //    Marshal.Copy reads freed memory and faults the process.
    //    The struct below is the only correct shape.
    // PowerShell single-quoted string, C# double quotes — one level only.
    '$cs = \'using System; using System.Runtime.InteropServices; [StructLayout(LayoutKind.Sequential)] public struct DshDataBlob { public int cbData; public IntPtr pbData; } public static class DshCrypt { [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptUnprotectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptProtectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); }\'',
    'Add-Type -TypeDefinition $cs',
    // The payload arrives on STDIN, never in the environment: `env` of a child
    // process is visible to every other process of the same user (Task Manager,
    // WMI, a crashed-process dump), and this payload is a plaintext session —
    // the whole point of sealing it is that it does not travel in the clear.
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$len = [int]$bytes.Length',
    '$mem = [Runtime.InteropServices.Marshal]::AllocHGlobal($len)',
    '[Runtime.InteropServices.Marshal]::Copy($bytes, 0, $mem, $len)',
    '$inBlob = New-Object DshDataBlob',
    '$inBlob.cbData = $len',
    '$inBlob.pbData = $mem',
    '$outBlob = New-Object DshDataBlob',
    // CRYPTPROTECT_UI_FORBIDDEN = 0x1. Protect and unprotect share every
    // argument shape except the entry point, so the mode is one branch.
    "if ($Mode -eq 'protect') {",
    '  $ok = [DshCrypt]::CryptProtectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '} else {',
    '  $ok = [DshCrypt]::CryptUnprotectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '}',
    "if (-not $ok) { [Console]::Out.Write('DPAPI_CALL_FAILED'); exit 3 }",
    '$res = New-Object byte[] $outBlob.cbData',
    '[Runtime.InteropServices.Marshal]::Copy($outBlob.pbData, $res, 0, $outBlob.cbData)',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($res))`,
    '',
  ].join('\r\n')

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-doubao-dpapi-'))
  const scriptPath = join(scratch, 'unprotect.ps1')
  try {
    // UTF8 without a BOM: a BOM in a -File script makes PowerShell choke on the
    // very first line, which surfaces as a bare non-zero exit with no stderr.
    writeFileSync(scriptPath, script, 'utf8')
    // spawnSync rather than execFileSync: PowerShell writes a CLIXML preamble to
    // stderr even on success, and execFileSync discards stdout when that happens.
    const result = spawnSync(
      powershellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, mode],
      {
        encoding: 'utf8',
        maxBuffer: 1 << 24,
        windowsHide: true,
        // The payload rides on stdin (see the script above); the environment is
        // narrowed to what PowerShell needs to start.
        input: blob.toString('base64'),
        env: dpapiChildEnv(),
      },
    )
    return parseDpapiStdout(result)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Call CryptProtectData / CryptUnprotectData via a short-lived PowerShell child.
 *
 * Node has no built-in DPAPI binding and the plugin must not pull in a native
 * addon, so we shell out to the Windows Data Protection API. The payload travels
 * over stdin and stdout and never touches disk.
 */
function dpapiCall(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  // Only Windows has DPAPI. Everywhere else (Linux — including headless web
  // hosts — and macOS) credentials are sealed with a per-user local key:
  // AES-256-GCM using a random 256-bit key kept in its own 0600 file under
  // `~/.dsh`. This keeps the seal/unseal contract (the sealed blob alone does
  // not expose the session) without shelling out to PowerShell.
  if (process.platform !== 'win32') {
    return mode === 'protect' ? sealWithLocalKey(blob) : unsealWithLocalKey(blob)
  }
  try {
    return dpapiCallProtectedData(mode, blob)
  } catch (error: unknown) {
    if (error instanceof DpapiBlobRejectedError) throw error
    return dpapiCallNative(mode, blob)
  }
}

/* ------------------------------------------------------------------ *
 * Non-Windows local sealing (Linux / macOS): AES-256-GCM + local key
 * ------------------------------------------------------------------ */

/**
 * Magic prefix separating local-sealed blobs from DPAPI blobs. A file copied
 * from a Windows install starts with DPAPI bytes, so unseal rejects it cleanly
 * (the user is told to sign in again) instead of failing in an obscure way.
 */
const LOCAL_SEAL_MAGIC = Buffer.from('DSH-DBX1', 'ascii')
const LOCAL_SEAL_IV_BYTES = 12
const LOCAL_SEAL_TAG_BYTES = 16

/** Where the local sealing key lives. `DSH_DOUBAO_KEY_FILE` overrides (tests). */
export function localKeyPath(): string {
  const override = process.env.DSH_DOUBAO_KEY_FILE
  if (typeof override === 'string' && override.trim() !== '') return override
  return join(homedir(), '.dsh', 'doubao-credentials.key')
}

/**
 * Read the 256-bit local key, creating it on first use.
 *
 * Created with `flag: 'wx'` and mode 0600 so two processes starting together
 * cannot overwrite each other's key (the loser reads the winner's file). A
 * truncated or wrong-sized key is treated as an error rather than silently
 * regenerated — regenerating would permanently orphan every existing sealed
 * session.
 */
function localKey(create = true): Buffer {
  const path = localKeyPath()
  const readExisting = (): Buffer => {
    const raw = readFileSync(path)
    if (raw.length !== 32) throw new Error(`invalid local credential key at ${path}`)
    return raw
  }
  try {
    return readExisting()
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Unsealing with no key file cannot succeed; never mint a new key while
  // trying to open an existing blob (it would just fail auth-GCM and churn
  // the key the next save would use).
  if (!create) throw new Error('local credential key is missing')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const generated = randomBytes(32)
  try {
    writeFileSync(path, generated, { flag: 'wx', mode: 0o600 })
    return generated
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readExisting()
    throw error
  }
}

/** Seal a payload with the local AES-256-GCM key (non-Windows). */
export function sealWithLocalKey(blob: Buffer): Buffer {
  const key = localKey()
  const iv = randomBytes(LOCAL_SEAL_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(blob), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([LOCAL_SEAL_MAGIC, iv, tag, ciphertext])
}

/** Unseal a local-key blob. Throws when tampered, truncated or keyed differently. */
export function unsealWithLocalKey(sealed: Buffer): Buffer {
  const header = LOCAL_SEAL_MAGIC.length + LOCAL_SEAL_IV_BYTES + LOCAL_SEAL_TAG_BYTES
  if (sealed.length < header || !sealed.subarray(0, LOCAL_SEAL_MAGIC.length).equals(LOCAL_SEAL_MAGIC)) {
    throw new Error('not a locally sealed credential blob')
  }
  const key = localKey(false)
  const iv = sealed.subarray(LOCAL_SEAL_MAGIC.length, LOCAL_SEAL_MAGIC.length + LOCAL_SEAL_IV_BYTES)
  const tag = sealed.subarray(
    LOCAL_SEAL_MAGIC.length + LOCAL_SEAL_IV_BYTES,
    LOCAL_SEAL_MAGIC.length + LOCAL_SEAL_IV_BYTES + LOCAL_SEAL_TAG_BYTES,
  )
  const ciphertext = sealed.subarray(header)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/* ------------------------------------------------------------------ *
 * The sealed browser session
 * ------------------------------------------------------------------ */

/**
 * Where the one usable session lives.
 *
 * The file name keeps the `-browser` suffix it was introduced with so an
 * existing sealed session survives the upgrade that removed the client path.
 *
 * There is no TTL here, on purpose: the session lives ~30 days server-side and
 * the FIRST rejected request is the accurate expiry signal. A clock on top of
 * that could only invent failures for a session that still works.
 */
const BROWSER_CACHE_FILENAME = 'doubao-credentials-browser.dpapi'

function browserCachePath(): string {
  return join(homedir(), '.dsh', BROWSER_CACHE_FILENAME)
}

/** The plaintext payload sealed for a session, whatever file it ends up in. */
function sessionPayload(pairs: Map<string, string>): string {
  const header = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  return JSON.stringify({
    savedAt: Date.now(),
    source: 'browser',
    header,
    pairs: [...pairs.entries()],
  })
}

/** Seal browser-harvested cookies to disk. Throws on a DPAPI failure. */
export function saveBrowserCredentials(pairs: Map<string, string>): void {
  const sealed = dpapiCall('protect', Buffer.from(sessionPayload(pairs), 'utf8'))
  mkdirSync(dirname(browserCachePath()), { recursive: true })
  writeFileSync(browserCachePath(), sealed, { mode: 0o600 })
}

/**
 * Seal a session into a base64 DPAPI blob for the multi-account store
 * (`./doubao-accounts.ts`). Same payload and same DPAPI scope as the legacy
 * single-account file — only the container differs. Throws on DPAPI failure.
 */
export function sealCredentials(pairs: Map<string, string>): string {
  return dpapiCall('protect', Buffer.from(sessionPayload(pairs), 'utf8')).toString('base64')
}

/** The legacy single-account file's sealed bytes as base64, or undefined. */
export function legacySealedBase64(): string | undefined {
  try {
    return readFileSync(browserCachePath()).toString('base64')
  } catch {
    return undefined
  }
}

/**
 * Turn a sealed payload (already unprotected JSON text) into credentials.
 * A payload without the core auth cookies is a HALF session — see the comment
 * in `readBrowserCredentials` — so it reads as unusable here too.
 */
function credentialsFromPayload(parsed: { header?: unknown; pairs?: unknown }): DoubaoCredentials | undefined {
  if (typeof parsed.header !== 'string' || !Array.isArray(parsed.pairs)) return undefined
  const pairs = new Map<string, string>()
  for (const entry of parsed.pairs) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [name, value] = entry as [unknown, unknown]
    if (typeof name === 'string' && typeof value === 'string' && name !== '') pairs.set(name, value)
  }
  if (CORE_AUTH_COOKIE_NAMES.some((name) => !pairs.get(name))) return undefined
  return { ok: true, header: parsed.header, pairs }
}

/** Unseal a multi-account store blob. Undefined when unusable. Never throws. */
export function unsealCredentials(sealedBase64: string): DoubaoCredentials | undefined {
  try {
    const json = dpapiCall('unprotect', Buffer.from(sealedBase64, 'base64')).toString('utf8')
    return credentialsFromPayload(JSON.parse(json) as { header?: unknown; pairs?: unknown })
  } catch {
    return undefined
  }
}

/**
 * Which core cookies a sealed blob is missing, for an actionable broken-path
 * message. Undefined when the blob does not decrypt at all (a DPAPI failure,
 * not an incomplete session). Costs one unprotect; only called on the broken
 * path, whose result the caller caches briefly.
 */
export function sealedMissingCoreCookies(sealedBase64: string): string[] | undefined {
  try {
    const json = dpapiCall('unprotect', Buffer.from(sealedBase64, 'base64')).toString('utf8')
    const parsed = JSON.parse(json) as { pairs?: unknown }
    if (!Array.isArray(parsed.pairs)) return undefined
    const names = new Set<string>()
    for (const entry of parsed.pairs) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string' && entry[1] !== '') {
        names.add(entry[0])
      }
    }
    return CORE_AUTH_COOKIE_NAMES.filter((name) => !names.has(name))
  } catch {
    return undefined
  }
}

/** Read the sealed browser session along with a failure diagnosis when unusable. */
function readBrowserCredentials():
  | { ok: true; credentials: DoubaoCredentials }
  | { ok: false; kind: 'missing' | 'dpapi' | 'incomplete'; reason: string } {
  let sealed: Buffer
  try {
    sealed = readFileSync(browserCachePath())
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      return {
        ok: false,
        kind: 'missing',
        reason: '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
      }
    }
    return {
      ok: false,
      kind: 'dpapi',
      reason: `本机保存的会话无法读取（${(error as Error)?.message ?? String(error)}），请重新登录一次。`,
    }
  }

  let parsed: { header?: unknown; pairs?: unknown }
  try {
    const json = dpapiCall('unprotect', sealed).toString('utf8')
    parsed = JSON.parse(json) as { header?: unknown; pairs?: unknown }
  } catch (error: unknown) {
    return {
      ok: false,
      kind: 'dpapi',
      reason: `本机保存的会话无法解密（${(error as Error)?.message ?? String(error)}），请重新登录一次。`,
    }
  }

  if (typeof parsed.header !== 'string' || !Array.isArray(parsed.pairs)) {
    return {
      ok: false,
      kind: 'dpapi',
      reason: '本机保存的会话格式损坏（无法解密），请重新登录一次。',
    }
  }
  const pairs = new Map<string, string>()
  for (const entry of parsed.pairs) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [name, value] = entry as [unknown, unknown]
    if (typeof name === 'string' && typeof value === 'string' && name !== '') pairs.set(name, value)
  }
  const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name))
  // A file that decrypts but lacks a core auth cookie is a HALF session: the
  // scan was abandoned mid-flow or the server rotated part of the jar. Serving
  // it would fail upstream with a message about the account, not about the
  // login, so treat it as absent and let the card ask for a fresh scan.
  if (missingCore.length > 0) {
    return {
      ok: false,
      kind: 'incomplete',
      reason: `登录态不完整（缺少 ${missingCore.join(', ')}），请在豆包卡片里点「重新登录」重新扫码。`,
    }
  }
  return { ok: true, credentials: { ok: true, header: parsed.header, pairs } }
}

/** Read the sealed browser session, or `undefined` when absent/unusable. */
export function loadBrowserCredentials(): DoubaoCredentials | undefined {
  const result = readBrowserCredentials()
  return result.ok ? result.credentials : undefined
}

/** True when a sealed browser session exists on disk. */
export function hasBrowserCredentials(): boolean {
  return loadBrowserCredentials() !== undefined
}

/** Drop the sealed session (a re-login always overwrites it). */
export function clearBrowserCredentials(): void {
  try { unlinkSync(browserCachePath()) } catch { /* already gone */ }
}

/* ------------------------------------------------------------------ *
 * Profile location
 * ------------------------------------------------------------------ */

/**
 * Locate the Doubao Chromium profile directory on this machine.
 *
 * Discovery lives in `./doubao-profile.ts` and is re-exported here because
 * every caller (discovery, upstream, doctor, probe) reaches for it through this
 * module. It is no longer hardcoded to `%LOCALAPPDATA%`: the app lets users put
 * `User Data` on another drive, and a fixed path made those installs look "not
 * installed". The cookie jar inside that folder is no longer read — the paths
 * still matter for the task-mode workspace and for diagnostics.
 */
export {
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  describeProfileLocation,
  extractUserDataDir,
  resolveUserProvided,
  setProfileOverride,
  looksLikeProfile,
  PROFILE_ENV,
  type DoubaoProfileLocation,
  type ProfileSource,
} from './doubao-profile.ts'

/* ------------------------------------------------------------------ *
 * Public entry point
 * ------------------------------------------------------------------ */

const DPAPI_FAILURE_CACHE_TTL_MS = 15_000
let cached: { at: number; credentials: DoubaoCredentials; ttlMs: number } | undefined

/**
 * The session this plugin runs on: the sealed browser sign-in, or a failure that
 * tells the user what to do about it.
 *
 * Cached in process memory for `CREDENTIAL_TTL_MS` because the read costs a
 * PowerShell child process. A failure is reported as `{ ok: false, reason }`
 * rather than thrown so the provider can surface an actionable message instead
 * of a stack trace; the login route drops this cache, so a fresh scan is visible
 * immediately. Missing-file (`ENOENT`) reads are cheap and never cached, so a
 * CLI sign-in is picked up immediately without a restart.
 */
export function loadDoubaoCredentials(options: { force?: boolean } = {}): DoubaoCredentials {
  const now = Date.now()
  if (!options.force && cached !== undefined && now - cached.at < cached.ttlMs) {
    return cached.credentials
  }

  // Multi-account store first: when an accounts file exists, its ACTIVE
  // account is the session. A broken active account is reported as broken —
  // falling back to the legacy file could silently serve a different account
  // than the one the card shows as active.
  const active = loadActiveAccountCredentials()
  if (active?.kind === 'ok') {
    cached = { at: now, credentials: active.credentials, ttlMs: CREDENTIAL_TTL_MS }
    return active.credentials
  }
  if (active?.kind === 'broken') {
    const credentials: DoubaoCredentials = {
      ok: false, reason: active.reason, header: '', pairs: new Map(),
    }
    cached = { at: now, credentials, ttlMs: DPAPI_FAILURE_CACHE_TTL_MS }
    return credentials
  }

  const read = readBrowserCredentials()
  const credentials: DoubaoCredentials = read.ok
    ? read.credentials
    : {
        ok: false,
        reason: read.reason,
        header: '',
        pairs: new Map(),
      }

  if (read.ok) {
    cached = { at: now, credentials, ttlMs: CREDENTIAL_TTL_MS }
  } else if (read.kind === 'dpapi') {
    cached = { at: now, credentials, ttlMs: DPAPI_FAILURE_CACHE_TTL_MS }
  } else {
    cached = undefined
  }
  return credentials
}

/** Drop the in-memory cache. Used by tests and by explicit user refresh. */
export function invalidateCredentialCache(): void {
  cached = undefined
}

/**
 * Revoke the sealed session on disk as well.
 *
 * Called when the server refuses the session. Replacing it needs a fresh QR
 * scan, so keeping the file would only make every later request fail the same
 * way while the card still showed a signed-in account — the user's fix
 * (「重新登录」) would then look like it had no effect. Deleting it makes the
 * next request say "log in", which is the truth.
 */
export function clearCredentialCache(): void {
  cached = undefined
  // Both stores: the legacy file AND the active multi-account entry. Clearing
  // only one would resurrect the rejected session through the other path.
  revokeActiveAccount()
  clearBrowserCredentials()
}
