/**
 * Linux compatibility primitives: local credential sealing, Linux browser
 * discovery, headless/server launch flags and graphical-display detection.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  localKeyPath,
  sealCredentials,
  sealWithLocalKey,
  unsealCredentials,
  unsealWithLocalKey,
} from '../src/doubao-auth.ts'
import {
  browserCandidates,
  browserLaunchFlags,
  hasGraphicalDisplay,
} from '../src/doubao-auth-browser.ts'

let dir: string
let savedKeyFile: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-linux-compat-'))
  savedKeyFile = process.env.DSH_DOUBAO_KEY_FILE
  process.env.DSH_DOUBAO_KEY_FILE = join(dir, 'doubao-credentials.key')
})

afterEach(() => {
  if (savedKeyFile === undefined) delete process.env.DSH_DOUBAO_KEY_FILE
  else process.env.DSH_DOUBAO_KEY_FILE = savedKeyFile
  rmSync(dir, { recursive: true, force: true })
})

describe('local credential sealing (non-Windows DPAPI replacement)', () => {
  it('round-trips plaintext through AES-256-GCM with a generated 256-bit key', () => {
    const plaintext = Buffer.from(JSON.stringify({ cookie: 'sessionid=s3cr3t', savedAt: 1 }), 'utf8')
    const sealed = sealWithLocalKey(plaintext)
    expect(sealed.subarray(0, 8).toString('ascii')).toBe('DSH-DBX1')
    expect(sealed.includes(Buffer.from('sessionid=s3cr3t'))).toBe(false)
    expect(sealed.includes(Buffer.from('sessionid'))).toBe(false)
    const key = readFileSync(localKeyPath())
    expect(key).toHaveLength(32)
    expect(unsealWithLocalKey(sealed).toString('utf8')).toBe(plaintext.toString('utf8'))
    // Same key across calls, so earlier sealed files still open.
    const sealedAgain = sealWithLocalKey(plaintext)
    expect(sealedAgain.equals(sealed)).toBe(false)
    expect(unsealWithLocalKey(sealed).toString('utf8')).toBe(plaintext.toString('utf8'))
  })

  it.runIf(process.platform !== 'win32')('creates the key with owner-only permissions on POSIX', () => {
    sealWithLocalKey(Buffer.from('x'))
    const mode = statSync(localKeyPath()).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it('rejects tampered ciphertext, truncated blobs and foreign blobs', () => {
    const sealed = sealWithLocalKey(Buffer.from('hello'))
    const tampered = Buffer.from(sealed)
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff
    expect(() => unsealWithLocalKey(tampered)).toThrow()
    expect(() => unsealWithLocalKey(sealed.subarray(0, 8))).toThrow()
    // A Windows DPAPI blob or random bytes copied from another machine.
    expect(() => unsealWithLocalKey(Buffer.from('not a local blob'))).toThrow()
  })

  it('cannot be opened with another key file', () => {
    const sealed = sealWithLocalKey(Buffer.from('hello'))
    process.env.DSH_DOUBAO_KEY_FILE = join(dir, 'other.key')
    expect(() => unsealWithLocalKey(sealed)).toThrow()
    expect(existsSync(localKeyPath())).toBe(false)
  })

  it('does not regenerate a corrupt key file', () => {
    const path = localKeyPath()
    // Create a short (invalid) key file, then sealing must fail instead of
    // silently replacing it and orphaning every sealed session.
    writeFileSync(path, Buffer.from('short'), { mode: 0o600 })
    // Ensure parent exists. localKeyPath points inside dir, which exists.
    expect(() => sealWithLocalKey(Buffer.from('x'))).toThrow('invalid local credential key')
    expect(readFileSync(path).toString()).toBe('short')
  })

  it('routes the public credential seal through local AES when not on Windows', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      const pairs = new Map([
        ['sessionid', 'sess-1'],
        ['sessionid_ss', 'sess-ss'],
        ['sid_tt', 'sid-tt'],
        ['uid_tt', 'uid-1'],
        ['sid_guard', 'x|1|2|z'],
      ])
      const sealed = sealCredentials(pairs)
      // The base64 blob starts with the local AES-GCM magic, not DPAPI bytes.
      expect(Buffer.from(sealed, 'base64').subarray(0, 8).toString('ascii')).toBe('DSH-DBX1')
      const opened = unsealCredentials(sealed)
      expect(opened?.ok).toBe(true)
      expect(opened?.pairs.get('sessionid')).toBe('sess-1')
      expect(opened?.pairs.get('uid_tt')).toBe('uid-1')
      expect(readFileSync(localKeyPath())).toHaveLength(32)
      // An incomplete local blob is still rejected by the core-cookie gate.
      const incomplete = sealCredentials(new Map([['sessionid', 'only-one']]))
      expect(unsealCredentials(incomplete)).toBeUndefined()
    } finally {
      if (original !== undefined) Object.defineProperty(process, 'platform', original)
    }
  })
})

describe('Linux browser candidates', () => {
  it('includes Chromium-family packages from system, snap, opt and PATH', () => {
    const candidates = browserCandidates({
      PATH: '/usr/local/bin:/usr/bin:/opt/bin',
      CHROME_PATH: '/custom/chrome',
    })
    expect(candidates[0]).toBe('/custom/chrome')
    for (const expected of [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
      '/opt/google/chrome/google-chrome',
      '/usr/local/bin/chromium',
      '/opt/bin/google-chrome',
    ]) {
      expect(candidates).toContain(expected)
    }
  })

  it('still includes Windows per-user and system paths', () => {
    const candidates = browserCandidates({
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      ProgramFiles: 'D:\\Programs',
    })
    expect(candidates).toContain('C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe')
    expect(candidates).toContain('C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe')
    expect(candidates).toContain('D:\\Programs\\Google\\Chrome\\Application\\chrome.exe')
  })

  it('ignores non-POSIX PATH entries when deriving Linux candidates', () => {
    const candidates = browserCandidates({ PATH: 'C:\\Windows\\System32;C:\\Tools' })
    expect(candidates.some((path) => path.includes('System32'))).toBe(false)
    expect(candidates).toContain('/usr/bin/chromium')
  })
})

describe('Linux launch flags and display detection', () => {
  it('adds container-friendly flags and --no-sandbox only for root or explicit opt-in', () => {
    expect(browserLaunchFlags('win32', {}, 0)).toEqual([])
    expect(browserLaunchFlags('darwin', {}, 0)).toEqual([])
    expect(browserLaunchFlags('linux', {}, 1000)).toEqual(['--disable-dev-shm-usage'])
    expect(browserLaunchFlags('linux', {}, 0)).toEqual(['--disable-dev-shm-usage', '--no-sandbox'])
    expect(browserLaunchFlags('linux', { DSH_DOUBAO_NO_SANDBOX: '1' }, 1000))
      .toEqual(['--disable-dev-shm-usage', '--no-sandbox'])
  })

  it('requires DISPLAY / WAYLAND_DISPLAY on Linux unless headless login is explicitly allowed', () => {
    expect(hasGraphicalDisplay('win32', {})).toBe(true)
    expect(hasGraphicalDisplay('darwin', {})).toBe(true)
    expect(hasGraphicalDisplay('linux', {})).toBe(false)
    expect(hasGraphicalDisplay('linux', { DISPLAY: ':0' })).toBe(true)
    expect(hasGraphicalDisplay('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true)
    expect(hasGraphicalDisplay('linux', { DSH_DOUBAO_ALLOW_HEADLESS_LOGIN: '1' })).toBe(true)
  })
})
