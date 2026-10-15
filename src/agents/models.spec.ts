import {
  __resetModelCacheForTests,
  concreteModelId,
  DEFAULT_OPENAI_MODEL,
  MODEL_IDS,
  ModelNotConfiguredError,
  requiredApiKeyFor,
  resolveModel,
} from './models'

describe('agents/models registry', () => {
  const ORIGINAL = { ...process.env }

  beforeEach(() => {
    __resetModelCacheForTests()
    delete process.env.KIMI_K2_API_KEY
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.OPENAI_API_KEY
    delete process.env.OPENAI_MODEL
    delete process.env.LLM_PROVIDER
  })

  afterAll(() => {
    process.env = ORIGINAL
  })

  it('builds Kimi when KIMI_K2_API_KEY is set', () => {
    process.env.KIMI_K2_API_KEY = 'sk-test'
    const model = resolveModel(MODEL_IDS.KIMI_K2)
    expect(model).toBeDefined()
    // ai SDK model exposes a provider tag.
    expect(String((model as { provider?: string }).provider)).toMatch(/openai/i)
  })

  it('builds Claude when ANTHROPIC_API_KEY is set', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const model = resolveModel(MODEL_IDS.CLAUDE_SONNET)
    expect(String((model as { modelId?: string }).modelId)).toContain('claude')
  })

  it('throws ModelNotConfiguredError when the provider key is missing', () => {
    expect(() => resolveModel(MODEL_IDS.KIMI_K2)).toThrow(
      ModelNotConfiguredError,
    )
  })

  it('throws ModelNotConfiguredError for an unknown id', () => {
    expect(() => resolveModel('nope' as never)).toThrow(ModelNotConfiguredError)
  })

  it('caches: the same id returns the same instance', () => {
    process.env.KIMI_K2_API_KEY = 'sk-test'
    expect(resolveModel(MODEL_IDS.KIMI_K2)).toBe(
      resolveModel(MODEL_IDS.KIMI_K2),
    )
  })

  it('builds OpenAI with OPENAI_MODEL when OPENAI_API_KEY is set', () => {
    process.env.OPENAI_API_KEY = 'sk-test'
    process.env.OPENAI_MODEL = 'gpt-5.4'
    const model = resolveModel(MODEL_IDS.OPENAI)
    expect(String((model as { modelId?: string }).modelId)).toBe('gpt-5.4')
  })

  describe('MODEL_IDS.DEFAULT follows LLM_PROVIDER', () => {
    it('defaults to Kimi', () => {
      expect(concreteModelId(MODEL_IDS.DEFAULT)).toBe(MODEL_IDS.KIMI_K2)
      expect(requiredApiKeyFor(MODEL_IDS.DEFAULT)).toBe('KIMI_K2_API_KEY')
    })

    it('flips to OpenAI', () => {
      process.env.LLM_PROVIDER = 'OpenAI'
      process.env.OPENAI_API_KEY = 'sk-test'
      expect(requiredApiKeyFor(MODEL_IDS.DEFAULT)).toBe('OPENAI_API_KEY')
      expect(
        String(
          (resolveModel(MODEL_IDS.DEFAULT) as { modelId?: string }).modelId,
        ),
      ).toBe(DEFAULT_OPENAI_MODEL)
    })

    it('leaves pinned ids alone', () => {
      process.env.LLM_PROVIDER = 'openai'
      expect(concreteModelId(MODEL_IDS.KIMI_K2)).toBe(MODEL_IDS.KIMI_K2)
    })

    it('rejects an unknown provider', () => {
      process.env.LLM_PROVIDER = 'gemini'
      expect(() => resolveModel(MODEL_IDS.DEFAULT)).toThrow(
        ModelNotConfiguredError,
      )
    })
  })
})
