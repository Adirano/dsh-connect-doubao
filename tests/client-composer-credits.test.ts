import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Minimal hook harness for direct component invocation (same shape as
 * tests/client-rate-controls.test.ts): state slots persist so a click can
 * open the popover and a second render can assert it.
 */
const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = stateCursor++
      if (stateHooks[idx] === undefined) {
        const slot = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
          setter: (next: unknown) => {
            slot.value = typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(slot.value)
              : next
          },
        }
        stateHooks[idx] = slot
      }
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (initial: unknown) => ({ current: initial }),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
})

vi.mock('react-dom', () => ({
  createPortal: (children: unknown) => children,
}))

import { type DoubaoCreditsView } from '../src/client/contract.ts'
import {
  activeCreditRow,
  DoubaoComposerCredits,
  formatDoubaoCredits,
} from '../src/client/DoubaoComposerCredits.tsx'
import { resetCatalogStoreForTests } from '../src/client/DoubaoCatalogStore.ts'
import { apply, en, translator, zh } from '../src/client/index.ts'

const tZh = translator(zh)
const tEn = translator(en)

const VIEW: DoubaoCreditsView = {
  ok: true,
  fetchedAt: 1_798_000_000_000,
  activeId: 'a2',
  accounts: [
    {
      id: 'a1', label: '豆包账号 1', accountName: '哒哒哒', userIdTail: '1111',
      active: false, available: 1743, error: null,
    },
    {
      id: 'a2', label: '豆包账号 2', accountName: '用户291027', userIdTail: '2222',
      active: true, available: 2342, error: null,
    },
    {
      id: 'a3', label: '豆包账号 3', accountName: '急急国王', userIdTail: null,
      active: false, available: null, error: '登录态不可用，请重新登录',
    },
  ],
}

function resetHooks(): void {
  stateHooks.length = 0
  stateCursor = 0
}

/** Re-render without clearing state slots: resets only the hook cursor. */
function rerender<T>(fn: () => T): T {
  stateCursor = 0
  return fn()
}

/** Collect text content, elements, and props by expanding function children. */
function inspectTree(node: unknown): {
  texts: string[]
  elements: Array<{ type: unknown; props: Record<string, unknown> }>
} {
  const texts: string[] = []
  const elements: Array<{ type: unknown; props: Record<string, unknown> }> = []
  const walk = (item: unknown): void => {
    if (item === null || item === undefined || typeof item === 'boolean') return
    if (typeof item === 'string' || typeof item === 'number') {
      texts.push(String(item))
      return
    }
    if (Array.isArray(item)) {
      for (const child of item) walk(child)
      return
    }
    if (typeof item === 'object' && 'props' in item) {
      const el = item as { type: unknown; props: Record<string, unknown> }
      if (typeof el.type === 'function') {
        walk((el.type as (props: Record<string, unknown>) => unknown)(el.props))
        return
      }
      elements.push(el)
      if ('children' in el.props) walk(el.props.children)
    }
  }
  walk(node)
  return { texts, elements }
}

beforeEach(() => {
  resetHooks()
  resetCatalogStoreForTests()
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetCatalogStoreForTests()
})

describe('formatDoubaoCredits / activeCreditRow', () => {
  it('formats balances with thousands separators and unknown as an em dash', () => {
    expect(formatDoubaoCredits(2342)).toBe('2,342')
    expect(formatDoubaoCredits(0)).toBe('0')
    expect(formatDoubaoCredits(null)).toBe('—')
    expect(formatDoubaoCredits(undefined)).toBe('—')
    expect(formatDoubaoCredits(Number.NaN)).toBe('—')
  })

  it('picks the active row, falling back to activeId and then the first row', () => {
    expect(activeCreditRow(VIEW)?.accountName).toBe('用户291027')
    expect(activeCreditRow({ ...VIEW, activeId: 'a1', accounts: VIEW.accounts.map((row) => ({ ...row, active: false })) })?.id).toBe('a1')
    expect(activeCreditRow(undefined)).toBeUndefined()
  })
})

describe('DoubaoComposerCredits', () => {
  const doubaoSelection = { next: { provider: 'doubao', model: '5' } }

  it('renders the capsule balance left of the model picker only for Doubao models', () => {
    const tree = inspectTree(
      DoubaoComposerCredits({
        useProjection: () => doubaoSelection,
        t: tZh,
        initialCredits: VIEW,
      }),
    )
    expect(tree.texts.join('')).toBe('豆包 · 2,342')
    const trigger = tree.elements.find((el) => el.props.className === 'dbq-credits-trigger')
    expect(trigger).toBeDefined()
    expect(trigger?.props['aria-haspopup']).toBe('dialog')
    expect(trigger?.props['aria-expanded']).toBe(false)

    resetHooks()
    const foreign = DoubaoComposerCredits({
      useProjection: () => ({ next: { provider: 'deepseek', model: 'deepseek-chat' } }),
      t: tZh,
      initialCredits: VIEW,
    })
    expect(foreign).toBeNull()
  })

  it('shows an em dash when the balance is unknown', () => {
    const tree = inspectTree(
      DoubaoComposerCredits({
        useProjection: () => doubaoSelection,
        t: tEn,
        initialCredits: { ...VIEW, accounts: VIEW.accounts.map((row) => ({ ...row, available: null })) },
      }),
    )
    expect(tree.texts.join('')).toBe('Doubao · —')
  })

  it('clicking the capsule opens the per-account credits popover', () => {
    const props = {
      useProjection: () => doubaoSelection,
      t: tZh,
      initialCredits: VIEW,
      onOpenSettings: () => true,
    }
    const first = inspectTree(DoubaoComposerCredits(props))
    const trigger = first.elements.find((el) => el.props.className === 'dbq-credits-trigger')
    ;(trigger?.props.onClick as () => void)()

    const opened = inspectTree(rerender(() => DoubaoComposerCredits(props)))
    const dialog = opened.elements.find((el) => el.props.className === 'dbq-credits-panel')
    expect(dialog).toBeDefined()
    expect(dialog?.props.role).toBe('dialog')
    const text = opened.texts.join(' ')
    expect(text).toContain('豆包积分')
    expect(text).toContain('账号')
    expect(text).toContain('积分')
    expect(text).toContain('哒哒哒')
    expect(text).toContain('1,743')
    expect(text).toContain('用户291027')
    expect(text).toContain('2,342')
    expect(text).toContain('当前选用')
    expect(text).toContain('登录态不可用，请重新登录')
    expect(text).toContain('最近刷新')
    expect(text).toContain('刷新')
    expect(text).toContain('设置')

    const rows = opened.elements.filter((el) => el.props.className === 'dbq-credits-switch')
    expect(rows).toHaveLength(3)
    // Current account row is disabled; other rows are clickable to switch.
    expect(rows.find((el) => String(el.props['aria-label']).includes('用户291027'))?.props.disabled).toBe(true)
    expect(rows.find((el) => String(el.props['aria-label']).includes('哒哒哒'))?.props.disabled).toBe(false)
    const settings = opened.elements.find((el) => el.props.className === 'dbq-credits-settings')
    expect(settings).toBeDefined()
  })
})

describe('client registration', () => {
  it('registers the credits capsule on conversation.input.right at order 4', () => {
    const registrations: Array<{ options: Record<string, unknown>; component: unknown }> = []
    const ctx = {
      effect: () => () => {},
      slots: {
        inject: (_name: string, cb: () => void) => { cb(); return () => {} },
        register: (options: Record<string, unknown>, component: unknown) => {
          registrations.push({ options, component })
          return () => {}
        },
      },
      locale: {
        register: () => () => {},
        bind: () => tZh,
        resolveText: (value: unknown) => value,
      },
      get: () => undefined,
    }
    apply(ctx as never)
    const credits = registrations.find(
      (r) => r.options.name === 'conversation.input.right' && r.options.id === 'doubao-credits',
    )
    expect(credits).toBeDefined()
    expect(credits?.options.order).toBe(4)
    expect(credits?.component).toBe(DoubaoComposerCredits)
    const injected = (credits?.options.inject as () => { t: unknown; onOpenSettings: unknown })()
    expect(typeof injected.t).toBe('function')
    expect(typeof injected.onOpenSettings).toBe('function')
  })
})
