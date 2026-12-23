/**
 * Composer credit capsule + per-account balances popover for Doubao.
 *
 * Mirrors the reference connector's pattern (dsh-connect-workbuddy's
 * `ComposerCredits`): the readout is a bare clickable capsule rendered in
 * `conversation.input.right` immediately before the model picker, shown only
 * while this session's selected model belongs to Doubao.
 *
 *   trigger   豆包 · 1,519        (current active account's remaining total)
 *   popover   豆包积分                        [刷新] [设置]
 *             账号                    积分
 *             ● 用户291027            2,342
 *             ● 当前选用 (green)
 *             最近刷新 17:19
 *
 * Clicking a non-current account row writes the active account through the
 * host accounts route and re-reads every balance. The numbers come from
 * `/plugins/dsh-connect-doubao/credits`: the trigger's refresh reads only the
 * active account through the shared quota cache; the popover (when open) reads
 * each saved account's own balance, refreshed every 60s while open.
 *
 * @module dsh-connect-doubao/client-composer-credits
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactElement } from 'react'
import {
  DOUBAO_ACCOUNTS_CHANGED_EVENT,
  DOUBAO_ACCOUNTS_PATH,
  DOUBAO_CREDITS_PATH,
  type DoubaoCreditAccountView,
  type DoubaoCreditsView,
} from './contract.ts'
import {
  isDoubaoProviderId,
  useObservedTriggerModel,
} from './DoubaoCatalogStore.ts'
import { ensureDoubaoStyles } from './DoubaoRateControls.tsx'
import type { ModelSelectionProjection } from './DoubaoRateControls.tsx'
import type { Translate } from './locales.ts'

/** Header every write carries (non-simple marker; see doubao-status guard). */
const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

/** How often the capsule re-reads the ACTIVE account's balance while idle. */
const ACTIVE_POLL_MS = 5 * 60 * 1000

/** How often the opened popover re-reads every account's balance. */
const PANEL_POLL_MS = 60 * 1000


/** Props delivered by the `conversation.input.right` slot. */
export interface ComposerCreditsSlotProps {
  sessionId?: string | undefined
  useProjection?: ((key: 'modelSelection') => ModelSelectionProjection | undefined) | undefined
  t: Translate
  /** Opens 设置 → 豆包; returns whether a route was taken. */
  onOpenSettings?: (() => boolean) | undefined
  /** Test seam: injected initial credits view. */
  initialCredits?: DoubaoCreditsView | undefined
}

/** Format a credit balance for display; unknown is an em dash, never zero. */
export function formatDoubaoCredits(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return value.toLocaleString('en-US')
}

/** Pick the row the capsule shows: the active account of the latest view. */
export function activeCreditRow(view: DoubaoCreditsView | undefined): DoubaoCreditAccountView | undefined {
  if (view === undefined) return undefined
  return view.accounts.find((row) => row.active)
    ?? view.accounts.find((row) => row.id === view.activeId)
    ?? view.accounts[0]
}

/** Today's clock time in the reader's locale (e.g. 17:19). */
function formatClock(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  } catch {
    return '—'
  }
}

/** Fixed popover position anchored above the capsule, right-aligned to it. */
function computePopoverCoords(anchor: HTMLElement | null): { bottom: number; right: number } {
  if (anchor === null || typeof window === 'undefined') return { bottom: 64, right: 16 }
  const rect = anchor.getBoundingClientRect()
  const right = Math.max(12, Math.round(window.innerWidth - rect.right))
  const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8))
  return { bottom, right }
}

function refreshIconClass(spinning: boolean): string {
  return spinning
    ? 'dbq-credits-refresh-icon dbq-credits-refresh-icon-spin'
    : 'dbq-credits-refresh-icon'
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={refreshIconClass(spinning)}
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M13.3 8a5.3 5.3 0 1 1-1.55-3.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M13.4 2.2v2.9h-2.9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function SettingsIcon() {
  return (
    <svg
      className="dbq-credits-settings-icon"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M12.9 9.6a1.2 1.2 0 0 0 .24 1.32l.04.04a1.4 1.4 0 1 1-1.98 1.98l-.04-.04a1.2 1.2 0 0 0-1.32-.24 1.2 1.2 0 0 0-.72 1.1v.12a1.4 1.4 0 1 1-2.8 0v-.07a1.2 1.2 0 0 0-.78-1.1 1.2 1.2 0 0 0-1.32.24l-.04.04a1.4 1.4 0 1 1-1.98-1.98l.04-.04a1.2 1.2 0 0 0 .24-1.32 1.2 1.2 0 0 0-1.1-.72h-.12a1.4 1.4 0 1 1 0-2.8h.07a1.2 1.2 0 0 0 1.1-.78 1.2 1.2 0 0 0-.24-1.32l-.04-.04a1.4 1.4 0 1 1 1.98-1.98l.04.04a1.2 1.2 0 0 0 1.32.24h.05a1.2 1.2 0 0 0 .72-1.1v-.12a1.4 1.4 0 1 1 2.8 0v.07a1.2 1.2 0 0 0 .72 1.1 1.2 1.2 0 0 0 1.32-.24l.04-.04a1.4 1.4 0 1 1 1.98 1.98l-.04.04a1.2 1.2 0 0 0-.24 1.32v.05a1.2 1.2 0 0 0 1.1.72h.12a1.4 1.4 0 1 1 0 2.8h-.07a1.2 1.2 0 0 0-1.1.72Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function rowDotClass(row: DoubaoCreditAccountView): string {
  return row.error === null
    ? 'dbq-credits-dot dbq-credits-dot-ok'
    : 'dbq-credits-dot dbq-credits-dot-error'
}

/**
 * Composer credits capsule. Renders nothing unless the session's selected
 * model is a Doubao model.
 */
export function DoubaoComposerCredits(props: ComposerCreditsSlotProps): ReactElement | null {
  const { sessionId, useProjection, t, onOpenSettings, initialCredits } = props
  const projected = useProjection?.('modelSelection')
  const observed = useObservedTriggerModel(sessionId)
  const selection = projected?.next ?? projected?.lastUsed ?? observed
  const isDoubao = isDoubaoProviderId(selection?.provider)

  const [credits, setCredits] = useState<DoubaoCreditsView | undefined>(initialCredits)
  const [open, setOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [switchingId, setSwitchingId] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [lastRefresh, setLastRefresh] = useState<number | undefined>(undefined)
  const [coords, setCoords] = useState<{ bottom: number; right: number }>({ bottom: 64, right: 16 })
  const rootRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const openRef = useRef(open)
  openRef.current = open
  const mountedRef = useRef(true)
  const readGenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    ensureDoubaoStyles()
  }, [])

  /**
   * Fetch credits: `all=false` reads just the active account (capsule
   * readout); `all=true` reads every saved account (popover table). A
   * generation guard drops a stale response that lands after a newer read.
   */
  const readCredits = useCallback(async (all: boolean, signal?: AbortSignal): Promise<void> => {
    if (typeof fetch !== 'function') return
    const generation = ++readGenRef.current
    const response = await fetch(all ? `${DOUBAO_CREDITS_PATH}?all=1` : DOUBAO_CREDITS_PATH, {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
    const view = await response.json() as DoubaoCreditsView
    if (!mountedRef.current || generation !== readGenRef.current) return
    if (view.ok) {
      // The capsule's readout is active-only; when a full table was already
      // loaded (popover open/just closed), fold the fresh active row into it
      // instead of shrinking the list to one row.
      if (all) {
        setCredits(view)
      } else {
        setCredits((previous) => {
          if (previous === undefined || previous.accounts.length <= 1) return view
          const fresh = view.accounts[0]
          if (fresh === undefined) return view
          let found = false
          const rows = previous.accounts.map((row) => {
            if (row.id !== fresh.id) return row
            found = true
            return { ...row, ...fresh }
          })
          return found
            ? { ...previous, activeId: view.activeId, fetchedAt: view.fetchedAt, accounts: rows }
            : view
        })
      }
      setLastRefresh(Date.now())
      setError(null)
    }
  }, [])

  // Capsule readout: refresh the active account's balance (5 min) while the
  // session uses a Doubao model. Paused while the popover owns the reads.
  useEffect(() => {
    if (!isDoubao) return
    let cancelled = false
    const controller = new AbortController()
    const load = () => {
      if (cancelled || openRef.current) return
      void readCredits(false, controller.signal).catch(() => { /* keep last number */ })
    }
    load()
    const timer = window.setInterval(load, ACTIVE_POLL_MS)
    const onFocus = () => { if (typeof document === 'undefined' || !document.hidden) load() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
      controller.abort()
    }
  }, [isDoubao, readCredits])

  // Popover open: read every account now, then every 60s while it stays open.
  useEffect(() => {
    if (!open || !isDoubao) return
    let cancelled = false
    const controller = new AbortController()
    const load = async () => {
      setRefreshing(true)
      try {
        await readCredits(true, controller.signal)
      } catch (loadError: unknown) {
        if (!cancelled && !controller.signal.aborted) {
          setError(t('composer.failed', { reason: (loadError as Error)?.message ?? 'unknown error' }))
        }
      } finally {
        if (!cancelled && !controller.signal.aborted) setRefreshing(false)
      }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, PANEL_POLL_MS)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      cancelled = true
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, isDoubao, readCredits, t])

  // Closing the popover: re-read the active account once so the capsule is
  // current even if an account was switched inside the table. Skipped on
  // mount (it was never open) so the capsule does not fire two reads at once.
  const wasOpenRef = useRef(false)
  useEffect(() => {
    const wasOpen = wasOpenRef.current
    wasOpenRef.current = open
    if (!wasOpen || open || !isDoubao) return
    void readCredits(false).catch(() => {})
  }, [open, isDoubao, readCredits])

  // Reposition the fixed popover when the viewport changes.
  useLayoutEffect(() => {
    if (!open) return
    setCoords(computePopoverCoords(rootRef.current))
    const reposition = () => setCoords(computePopoverCoords(rootRef.current))
    window.addEventListener('resize', reposition)
    return () => window.removeEventListener('resize', reposition)
  }, [open])

  // Dismiss on pointerdown outside the capsule and the popover.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null
      if (target === null) return
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open])

  // Accounts changed elsewhere (settings card switch/login/remove): re-read.
  useEffect(() => {
    const onAccountsChanged = () => {
      if (!isDoubao) return
      void readCredits(openRef.current).catch(() => {})
    }
    window.addEventListener(DOUBAO_ACCOUNTS_CHANGED_EVENT, onAccountsChanged)
    return () => window.removeEventListener(DOUBAO_ACCOUNTS_CHANGED_EVENT, onAccountsChanged)
  }, [isDoubao, readCredits])

  const refreshAll = useCallback(async (): Promise<void> => {
    setRefreshing(true)
    setError(null)
    try {
      await readCredits(true)
    } catch (refreshError: unknown) {
      setError(t('composer.failed', { reason: (refreshError as Error)?.message ?? 'unknown error' }))
    } finally {
      setRefreshing(false)
    }
  }, [readCredits, t])

  const switchTo = useCallback(async (account: DoubaoCreditAccountView): Promise<void> => {
    if (account.active || switchingId !== undefined) return
    setSwitchingId(account.id)
    setError(null)
    try {
      const response = await fetch(DOUBAO_ACCOUNTS_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
        body: JSON.stringify({ action: 'activate', accountId: account.id }),
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      await readCredits(true)
      window.dispatchEvent(new CustomEvent(DOUBAO_ACCOUNTS_CHANGED_EVENT))
    } catch (switchError: unknown) {
      setError(t('composer.switchFailed', { reason: (switchError as Error)?.message ?? 'unknown error' }))
    } finally {
      setSwitchingId(undefined)
    }
  }, [readCredits, switchingId, t])

  if (!isDoubao) return null

  const rows = credits?.accounts ?? []
  const activeRow = activeCreditRow(credits)
  const valueText = formatDoubaoCredits(activeRow?.available)

  const onSettings = () => {
    if (onOpenSettings === undefined) return
    if (onOpenSettings()) setOpen(false)
    else setError(t('composer.openSettingsFailed'))
  }

  const popover = (
    <div
      ref={panelRef}
      className="dbq-credits-panel"
      role="dialog"
      aria-label={t('composer.panelTitle')}
      style={{ bottom: `${coords.bottom}px`, right: `${coords.right}px` }}
    >
      <div className="dbq-credits-head">
        <span className="dbq-credits-title">{t('composer.panelTitle')}</span>
        <span className="dbq-credits-actions">
          <button
            type="button"
            className="dbq-credits-refresh"
            disabled={refreshing || switchingId !== undefined}
            title={t('composer.refreshHint')}
            aria-label={t('composer.refreshHint')}
            onClick={() => void refreshAll()}
          >
            <RefreshIcon spinning={refreshing} />
            <span className="dbq-credits-refresh-label">
              {refreshing ? t('composer.refreshing') : t('composer.refresh')}
            </span>
          </button>
          {onOpenSettings !== undefined && (
            <button
              type="button"
              className="dbq-credits-settings"
              title={t('composer.openSettingsHint')}
              onClick={onSettings}
            >
              <SettingsIcon />
              <span className="dbq-credits-settings-label">{t('composer.openSettings')}</span>
            </button>
          )}
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="dbq-credits-empty">{t('composer.empty')}</p>
      ) : (
        <table className="dbq-credits-table">
          <thead>
            <tr>
              <th scope="col">{t('composer.account')}</th>
              <th scope="col" className="dbq-credits-num">{t('composer.credits')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const current = row.active
              return (
                <tr key={row.id} className={current ? 'dbq-credits-row-current' : undefined}>
                  <th scope="row">
                    <button
                      type="button"
                      className="dbq-credits-switch"
                      disabled={current || switchingId !== undefined}
                      aria-label={t('composer.switchTo', { account: row.accountName })}
                      title={row.error ?? undefined}
                      onClick={() => void switchTo(row)}
                    >
                      <span className={rowDotClass(row)} aria-hidden="true" />
                      <span className="dbq-credits-who">
                        <span className="dbq-credits-name">{row.accountName}</span>
                        {current && (
                          <span className="dbq-credits-mark">
                            <span className="dbq-credits-mark-current">{t('composer.current')}</span>
                          </span>
                        )}
                        {!current && row.error !== null && (
                          <span className="dbq-credits-mark">
                            <span className="dbq-credits-mark-reason">{row.error}</span>
                          </span>
                        )}
                      </span>
                    </button>
                  </th>
                  <td className="dbq-credits-num">{formatDoubaoCredits(row.available)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {error !== null && <p className="dbq-credits-error" role="status">{error}</p>}
      <div className="dbq-credits-foot">
        <span>{t('composer.lastRefresh')} {lastRefresh === undefined ? '—' : formatClock(lastRefresh)}</span>
      </div>
    </div>
  )

  return (
    <span ref={rootRef} className="dbq-credits">
      <button
        type="button"
        className="dbq-credits-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('composer.pointsAria')}
        title={t('composer.pointsAria')}
        onClick={() => setOpen((was) => !was)}
      >
        {t('composer.points')} · {valueText}
      </button>
      {open && (typeof document !== 'undefined' && document.body
        ? createPortal(popover, document.body)
        : popover)}
    </span>
  )
}
