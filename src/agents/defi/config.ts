/**
 * DeFi specialist runtime config.
 *
 * To run DeFi on a different model, change the ONE constant below to any
 * id in `MODEL_IDS` (e.g. `MODEL_IDS.CLAUDE_SONNET`). Nothing else moves.
 */

import type { AgentRuntimeConfig } from '../agentConfig'
import { MODEL_IDS } from '../models'
import { DEFI_TOOLS } from './tools'
import { DEFI_SYSTEM_PROMPT } from './systemPrompt'

export const defiConfig: AgentRuntimeConfig = {
  id: 'defi',
  model: MODEL_IDS.DEFAULT, // ← pin e.g. MODEL_IDS.CLAUDE_SONNET to override LLM_PROVIDER
  buildSystemPrompt: () => DEFI_SYSTEM_PROMPT,
  tools: DEFI_TOOLS,
  // Multi-step quotes/bridges; high keeps the pre-effort 16-step budget.
  effort: 'high',
  skills: [],
}
