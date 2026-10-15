/**
 * Model registry — the single place that maps a stable model id to a
 * concrete `ai` SDK `LanguageModel`.
 *
 * Design goal: adding a new model is a `MODEL_IDS` row + a `REGISTRY`
 * factory + its `EFFORT_SUPPORT` / `PROVIDER_OF` rows (the `Record<ModelId>`
 * types make a missing row a compile error), and nothing else moves.
 * Agents reference a `ModelId` constant in their `config.ts`; they never
 * touch a provider directly. Model choice is server-side only.
 *
 * Providers are lazy: a factory (and its API-key check) only runs when an
 * agent actually selects that model, so a Kimi-only deployment never needs
 * `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`, and vice-versa.
 *
 * Switching provider for the whole server: agents use `MODEL_IDS.DEFAULT`,
 * which `LLM_PROVIDER` (kimi | openai | claude) resolves at call time.
 */

import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { Logger } from '@nestjs/common'
import {
  defaultSettingsMiddleware,
  type LanguageModel,
  wrapLanguageModel,
} from 'ai'
import { clampEffort, EFFORT_LEVELS, type EffortLevel } from './effort'

const logger = new Logger('AgentModels')

/**
 * Stable ids agents pick from. The string value is opaque — keep it short
 * and human-readable; the real provider model name lives in the factory.
 *
 * To add a model: add a row here AND matching `REGISTRY`, `EFFORT_SUPPORT`
 * and `PROVIDER_OF` rows.
 */
export const MODEL_IDS = {
  KIMI_K2: 'kimi-k2',
  CLAUDE_SONNET: 'claude-sonnet',
  OPENAI: 'openai',
  /**
   * Alias resolved at call time from `LLM_PROVIDER` (kimi | openai | claude,
   * default kimi). Agents that don't need a specific vendor point here so
   * the whole server flips provider with one env var.
   */
  DEFAULT: 'default',
} as const

export type ModelId = (typeof MODEL_IDS)[keyof typeof MODEL_IDS]

/** A model id that names a real provider model (i.e. not the alias). */
type ConcreteModelId = Exclude<ModelId, typeof MODEL_IDS.DEFAULT>

const PROVIDER_ENV_TO_MODEL: Record<string, ConcreteModelId> = {
  kimi: MODEL_IDS.KIMI_K2,
  openai: MODEL_IDS.OPENAI,
  claude: MODEL_IDS.CLAUDE_SONNET,
}

/** Default OpenAI model when `OPENAI_MODEL` is unset. */
export const DEFAULT_OPENAI_MODEL = 'gpt-5.5'

/**
 * Map `MODEL_IDS.DEFAULT` to the concrete model `LLM_PROVIDER` selects.
 * Read per call (not at import) so `.env` loading order doesn't matter.
 */
export function concreteModelId(id: ModelId): ConcreteModelId {
  if (id !== MODEL_IDS.DEFAULT) return id
  const provider = (process.env.LLM_PROVIDER || 'kimi').trim().toLowerCase()
  const resolved = PROVIDER_ENV_TO_MODEL[provider]
  if (!resolved) {
    logger.error(
      `LLM_PROVIDER="${provider}" is not one of ${Object.keys(PROVIDER_ENV_TO_MODEL).join(' | ')}.`,
    )
    throw new ModelNotConfiguredError(id)
  }
  return resolved
}

const API_KEY_ENV: Record<ConcreteModelId, string> = {
  [MODEL_IDS.KIMI_K2]: 'KIMI_K2_API_KEY',
  [MODEL_IDS.OPENAI]: 'OPENAI_API_KEY',
  [MODEL_IDS.CLAUDE_SONNET]: 'ANTHROPIC_API_KEY',
}

/** Env key the given model needs — used by the boot-time check. */
export function requiredApiKeyFor(id: ModelId): string {
  return API_KEY_ENV[concreteModelId(id)]
}

/**
 * Thrown when a selected model can't be built (missing API key / unknown
 * id). The raw cause is logged; callers map this to friendly copy before
 * it reaches a user (CLAUDE.md user-facing-error rule).
 */
export class ModelNotConfiguredError extends Error {
  constructor(public readonly modelId: string) {
    super(`model_not_configured:${modelId}`)
    this.name = 'ModelNotConfiguredError'
  }
}

function requireEnv(key: string, modelId: string): string {
  const value = process.env[key]
  if (!value) {
    logger.error(
      `Model "${modelId}" selected but ${key} is not set — refusing to build it.`,
    )
    throw new ModelNotConfiguredError(modelId)
  }
  return value
}

// ── Providers (each owns its vendor SDK + env key + base config) ──────────

/**
 * Moonshot / Kimi via the OpenAI-compatible endpoint.
 *
 * Kimi K2.6 enables deep thinking by default; when thinking is on, every
 * assistant tool-call must carry its `reasoning_content` into the next
 * turn or Moonshot 400s. Our loops rebuild assistant messages from text +
 * tool-call parts only, so we force `thinking: { type: 'disabled' }` by
 * patching the outgoing JSON body in the provider's fetch hook. (Preserved
 * verbatim from the original `ChatService.getModel`.)
 */
function moonshotProvider() {
  const apiKey = requireEnv('KIMI_K2_API_KEY', MODEL_IDS.KIMI_K2)
  return createOpenAI({
    apiKey,
    baseURL: 'https://api.moonshot.ai/v1',
    fetch: async (input, init) => {
      let outBody = init?.body
      if (init?.body && typeof init.body === 'string') {
        try {
          const body = JSON.parse(init.body) as Record<string, unknown>
          body.thinking = { type: 'disabled' }
          // NOTE: do NOT set `frequency_penalty`/`presence_penalty` here —
          // kimi-k2.6 rejects any non-zero value ("only 0 is allowed for this
          // model", HTTP 400). Repetition is curbed via the prompt/coordination
          // rules (scoped briefs, silent Core, re-delegation guard) instead.
          outBody = JSON.stringify(body)
        } catch {
          // Non-JSON body — leave untouched.
        }
      }
      // 60-second per-attempt timeout so transient TCP hangs (ETIMEDOUT)
      // fail fast and the AI SDK's maxRetries can actually rotate instead of
      // all three attempts waiting for the OS-level socket timeout (~2 min).
      const timeoutSignal = AbortSignal.timeout(60_000)
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal
      const startedAt = Date.now()
      try {
        const res = await fetch(input as RequestInfo, {
          ...init,
          body: outBody,
          signal,
        })
        logger.log(
          `[moonshot] status=${res.status} dur=${Date.now() - startedAt}ms`,
        )
        return res
      } catch (err) {
        logger.error(
          `[moonshot] FAILED dur=${Date.now() - startedAt}ms: ${(err as Error).message}`,
        )
        throw err
      }
    },
  })
}

/** Anthropic / Claude. Lazy — only needs `ANTHROPIC_API_KEY` if selected. */
function anthropicProvider() {
  const apiKey = requireEnv('ANTHROPIC_API_KEY', MODEL_IDS.CLAUDE_SONNET)
  return createAnthropic({ apiKey })
}

/**
 * OpenAI via the Responses API — GPT-5.x rejects function tools combined
 * with `reasoning_effort` on Chat Completions. `store: false` makes every
 * request self-contained: our loops rebuild assistant turns from text +
 * tool-call parts only, so nothing may reference server-stored items.
 */
function openaiModel(id: ConcreteModelId, modelName: string): LanguageModel {
  const apiKey = requireEnv('OPENAI_API_KEY', id)
  return wrapLanguageModel({
    model: createOpenAI({ apiKey }).responses(modelName),
    middleware: defaultSettingsMiddleware({
      settings: { providerOptions: { openai: { store: false } } },
    }),
  })
}

// ── Registry: id → lazy factory ──────────────────────────────────────────

const REGISTRY: Record<ConcreteModelId, () => LanguageModel> = {
  [MODEL_IDS.KIMI_K2]: () => moonshotProvider().chat('kimi-k2.6'),
  [MODEL_IDS.CLAUDE_SONNET]: () => anthropicProvider()('claude-sonnet-4-6'),
  [MODEL_IDS.OPENAI]: () =>
    openaiModel(
      MODEL_IDS.OPENAI,
      process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
    ),
}

/** Default ceiling for OpenAI reasoning effort (`OPENAI_REASONING_CAP`). */
export const DEFAULT_OPENAI_REASONING_CAP: EffortLevel = 'medium'

/**
 * OpenAI reasoning time dominates turn latency, so its native effort is
 * capped (`OPENAI_REASONING_CAP`: low | medium | high) independently of the
 * agent's `effort`, which also sizes the loop budget and must stay put.
 */
function capOpenAIReasoning(level: EffortLevel): EffortLevel {
  const raw = (process.env.OPENAI_REASONING_CAP || '').trim().toLowerCase()
  const cap = (['low', 'medium', 'high'] as const).find((l) => l === raw)
  const ceiling = cap ?? DEFAULT_OPENAI_REASONING_CAP
  return EFFORT_LEVELS.indexOf(level) > EFFORT_LEVELS.indexOf(ceiling)
    ? ceiling
    : level
}

/** `streamText` providerOptions carrying a native effort level. */
export type EffortProviderOptions = Record<string, Record<string, string>>

/**
 * Native effort levels each model accepts. Empty = no native control; the
 * harness half of effort (`EFFORT_PROFILES`) still applies. A new model row
 * adds its entry here — nothing else changes.
 */
const EFFORT_SUPPORT: Record<ConcreteModelId, readonly EffortLevel[]> = {
  [MODEL_IDS.KIMI_K2]: [],
  // `reasoning_effort` low/medium/high is accepted by every GPT-5-family
  // model; xhigh/max clamp down to high.
  [MODEL_IDS.OPENAI]: ['low', 'medium', 'high'],
  // claude-sonnet-4-6: `xhigh` arrived with Opus 4.7, so it tops out at max
  // with no xhigh — clampEffort maps an xhigh request down to high.
  [MODEL_IDS.CLAUDE_SONNET]: ['low', 'medium', 'high', 'max'],
}

/** Provider for each model id — selects the `providerOptions` namespace. */
const PROVIDER_OF: Record<
  ConcreteModelId,
  'moonshot' | 'anthropic' | 'openai'
> = {
  [MODEL_IDS.KIMI_K2]: 'moonshot',
  [MODEL_IDS.OPENAI]: 'openai',
  [MODEL_IDS.CLAUDE_SONNET]: 'anthropic',
}

/**
 * The model half of per-agent effort: the `providerOptions` to pass to
 * `streamText`, or undefined when the model has no native effort knob.
 */
export function providerOptionsFor(
  id: ModelId,
  effort: EffortLevel | undefined,
): EffortProviderOptions | undefined {
  if (!effort) return undefined
  const concrete = concreteModelId(id)
  const level = clampEffort(effort, EFFORT_SUPPORT[concrete] ?? [])
  if (!level) return undefined
  const provider = PROVIDER_OF[concrete]
  if (provider === 'anthropic') return { anthropic: { effort: level } }
  if (provider === 'openai') {
    return { openai: { reasoningEffort: capOpenAIReasoning(level) } }
  }
  return undefined
}

const cache = new Map<ConcreteModelId, LanguageModel>()

/**
 * Resolve a `ModelId` to a cached `LanguageModel`. Throws
 * `ModelNotConfiguredError` (logged) if the id is unknown or its provider
 * key is missing — callers surface friendly copy.
 */
export function resolveModel(id: ModelId): LanguageModel {
  const concrete = concreteModelId(id)
  const cached = cache.get(concrete)
  if (cached) return cached
  const factory = REGISTRY[concrete]
  if (!factory) {
    logger.error(`Unknown model id "${id}" — not in REGISTRY.`)
    throw new ModelNotConfiguredError(id)
  }
  const model = factory()
  cache.set(concrete, model)
  return model
}

/** Test-only — drop cached provider instances between cases. */
export function __resetModelCacheForTests(): void {
  cache.clear()
}
