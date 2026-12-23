import { afterEach, describe, expect, it } from 'vitest'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_LONG_CONTEXT_WINDOW,
  discoverDoubaoModels,
  isOneMillionContextModel,
  longContextProfileKeyOf,
  modelContextWindowOf,
} from '../src/doubao-catalog.ts'
import { modelInfoFromEntry, parseSsrMenuHtml } from '../src/doubao-discovery.ts'
import { buildChatBody } from '../src/doubao-upstream.ts'
import { fitPromptToByteBudget } from '../src/doubao-shim.ts'

const savedLongContext = process.env.DSH_DOUBAO_LONG_CONTEXT

afterEach(() => {
  if (savedLongContext === undefined) delete process.env.DSH_DOUBAO_LONG_CONTEXT
  else process.env.DSH_DOUBAO_LONG_CONTEXT = savedLongContext
})

describe('1M-capable models', () => {
  it('recognises newly opened third-party models and leaves the rest alone', () => {
    for (const id of [
      'person-deepseek-v4-1-flash-261017',
      'person-deepseek-v4-pro-ga-260813',
      'person-glm-5-4',
      'person-glm-5-3-flash-261111',
      'person-kimi-k3-1-pro-highspeed-261111',
      'person-qwen4-max',
      'person-mimo-v2-6-flash',
    ]) {
      expect(isOneMillionContextModel(id)).toBe(true)
      expect(longContextProfileKeyOf(id)).toBe('1m')
    }
    for (const id of ['0', '3', '5', '9', 'seed-lite-7b', 'image-gen']) {
      expect(isOneMillionContextModel(id)).toBe(false)
      expect(longContextProfileKeyOf(id)).toBeUndefined()
    }
  })

  it('can be switched off with DSH_DOUBAO_LONG_CONTEXT=0', () => {
    process.env.DSH_DOUBAO_LONG_CONTEXT = '0'
    expect(longContextProfileKeyOf('person-deepseek-v4-1-flash-261017')).toBeUndefined()
    process.env.DSH_DOUBAO_LONG_CONTEXT = '1'
    expect(longContextProfileKeyOf('person-deepseek-v4-1-flash-261017')).toBe('1m')
  })

  it('advertises the per-model context window through the provider catalog', () => {
    const [flash] = discoverDoubaoModels([{
      id: 'person-deepseek-v4-1-flash-261017',
      name: 'DeepSeek V4.1 Flash',
      reasoning: true,
      taskMode: true,
      contextWindow: DOUBAO_LONG_CONTEXT_WINDOW,
      memoryProfileKey: '1m',
    }])
    expect(flash?.contextWindow).toBe(1_000_000)
    expect(modelContextWindowOf({ contextWindow: 1_000_000 })).toBe(1_000_000)
    expect(modelContextWindowOf(undefined)).toBe(DOUBAO_CONTEXT_WINDOW)
    expect(modelContextWindowOf({ contextWindow: 0 })).toBe(DOUBAO_CONTEXT_WINDOW)
  })
})

describe('menu discovery carries window parameters', () => {
  const MODEL_LIST = {
    modeSelectData: {
      menuConfV2: {
        model_list: {
          item_list: [
            {
              model_item_key: 'person-deepseek-v4-1-flash-261017',
              name: 'DeepSeek V4.1 Flash',
              default_mode: '3',
              model_extra_params: { memory_profile: '300k_230', total_window_size: '300000' },
              reasoning_effort_config: { option_list: [{ level: 3, name: '低' }, { level: 5, name: '高' }] },
              context_length_config: { option_list: [{ key: '256k' }, { key: '300k' }, { key: '1m' }] },
            },
            {
              model_item_key: 'person-glm-5-4',
              name: 'GLM 5.4',
              default_mode: '3',
              model_extra_params: { memory_profile: '300k_230', total_window_size: '300000' },
              reasoning_effort_config: { option_list: [{ level: 3, name: '低' }] },
              // The server withdrew the 1m option for this account.
              context_length_config: { option_list: [{ key: '256k' }, { key: '300k' }] },
            },
          ],
        },
      },
    },
  }
  const html = `<script>window.__SSR__=${JSON.stringify(MODEL_LIST)}</script>`

  it('parses SSR HTML menus including model_extra_params and context_length_config', () => {
    const entries = parseSsrMenuHtml(html)
    expect(entries.map((entry) => entry.key)).toEqual([
      'person-deepseek-v4-1-flash-261017',
      'person-glm-5-4',
    ])
    expect(entries[0]?.taskOnly).toBe(true)
    expect(entries[0]?.modelExtraParams).toEqual({ memory_profile: '300k_230', total_window_size: '300000' })
    expect(entries[0]?.contextLengthKeys).toEqual(['256k', '300k', '1m'])
    expect(entries[1]?.contextLengthKeys).toEqual(['256k', '300k'])
  })

  it('expands known-capable models to 1M and honours an explicit option list', () => {
    const entries = parseSsrMenuHtml(html)
    const flash = modelInfoFromEntry(entries[0]!)
    expect(flash).toMatchObject({
      id: 'person-deepseek-v4-1-flash-261017',
      taskMode: true,
      contextWindow: 1_000_000,
      memoryProfileKey: '1m',
      modelExtraParams: { memory_profile: '300k_230', total_window_size: '300000' },
    })
    // Despite the known model pattern, the online menu did not offer 1m.
    const glm = modelInfoFromEntry(entries[1]!)
    expect(glm.memoryProfileKey).toBeUndefined()
    expect(glm.contextWindow).toBeUndefined()

    // Global opt-out removes the 1M tier and its request key.
    process.env.DSH_DOUBAO_LONG_CONTEXT = '0'
    expect(modelInfoFromEntry(entries[0]!).memoryProfileKey).toBeUndefined()
    expect(modelInfoFromEntry(entries[0]!).contextWindow).toBeUndefined()
  })
})

describe('request body: memory_profile_key selects the 1M tier', () => {
  const FLASH = 'person-deepseek-v4-1-flash-261017'
  const MENU_EXTRA = { memory_profile: '300k_230', total_window_size: '300000' }

  it('sends memory_profile_key=1m and leaves model_extra_params at the menu default', () => {
    const body = buildChatBody('hi', {
      modelKey: FLASH,
      taskMode: true,
      memoryProfileKey: '1m',
      modelExtraParams: MENU_EXTRA,
    })
    const modelConfig = body.option.model_config as Record<string, unknown>
    expect(modelConfig.memory_profile_key).toBe('1m')
    expect(modelConfig.model_extra_params).toEqual(MENU_EXTRA)
    expect(modelConfig.model_item_key).toBe(FLASH)
    // It is a model_config key, not a model_extra_params key.
    expect(MENU_EXTRA).not.toHaveProperty('memory_profile_key')
  })

  it('passes null through as "no 1M switch" for accounts whose menu withdrew it', () => {
    const body = buildChatBody('hi', {
      modelKey: FLASH,
      taskMode: true,
      memoryProfileKey: null,
      modelExtraParams: MENU_EXTRA,
    })
    const modelConfig = body.option.model_config as Record<string, unknown>
    expect('memory_profile_key' in modelConfig).toBe(false)
    expect(modelConfig.model_extra_params).toEqual(MENU_EXTRA)
  })

  it('falls back to the known model list for direct callers and honours the env opt-out', () => {
    const enabled = buildChatBody('hi', { modelKey: FLASH, taskMode: true })
    expect((enabled.option.model_config as Record<string, unknown>).memory_profile_key).toBe('1m')

    process.env.DSH_DOUBAO_LONG_CONTEXT = '0'
    const disabled = buildChatBody('hi', { modelKey: FLASH, taskMode: true })
    expect('memory_profile_key' in (disabled.option.model_config as Record<string, unknown>)).toBe(false)
  })

  it('keeps the legacy task-mode body for non-1M models', () => {
    const lite = buildChatBody('hi', { modelKey: 'seed-lite-7b' })
    const modelConfig = lite.option.model_config as Record<string, unknown>
    expect(modelConfig.model_extra_params).toEqual({ input_token_limit: '256k', reasoning_effort: 'high' })
    expect('memory_profile_key' in modelConfig).toBe(false)
  })
})

describe('shim byte budget for the 1M tier', () => {
  it('does not truncate a large transcript when given the long-context budget', () => {
    const messages = [{ role: 'user', content: 'A'.repeat(300_000) }]
    const normal = fitPromptToByteBudget(messages, '')
    expect(normal.truncated || normal.dropped > 0).toBe(true)
    const longContext = fitPromptToByteBudget(messages, '', 3_600_000)
    expect(longContext).toEqual({ messages, dropped: 0, truncated: false })
  })
})
