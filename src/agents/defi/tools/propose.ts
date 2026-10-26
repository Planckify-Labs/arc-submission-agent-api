/**
 * `defi_deposit` / `defi_withdraw` / `defi_rebalance` — DeFi writes.
 *
 * Spec: docs/multi-agent-architecture-spec.md §12,
 *       docs/defi-strategies-spec.md §11.
 *
 * v1: stubs. Each returns `{ status: "stubbed", message: "DeFi agent
 * is not yet wired up." }` from the mobile executor (Task 08). Core
 * paraphrases for the user — the sentinel never reaches UI verbatim
 * (CLAUDE.md user-facing-error rule).
 *
 * Names are FROZEN — they match `defi-strategies-spec.md` §11 byte for
 * byte so the stub → real flip is a no-op rename (§14.2). DO NOT
 * rename without first updating the DeFi spec.
 */

import { composeAgentTools } from '../../../tools/internal/compose'
import { ADDRESS_PROP } from '../../../tools/internal/schemas'
import type { ToolMeta } from '../../../tools/internal/types'

const DEFI_DEPOSIT: ToolMeta = {
  name: 'defi_deposit',
  category: 'utility',
  executor: 'mobile',
  capability: 'write',
  description:
    'Deposit into a single DeFi opportunity. Call ONLY when the user explicitly ' +
    'asked to deposit/invest and an amount is known; never right after listing ' +
    'opportunities for an "earn yield" request. To deposit into a SPECIFIC pool ' +
    'the user picked from defi_list_opportunities, pass its `pool_id` — the ' +
    'executor resolves the exact on-chain vault/market server-side. NEVER pass ' +
    'a contract/vault/market address yourself; you only ever pass pool_id and ' +
    'the symbol/amount.',
  inputSchema: {
    type: 'object',
    properties: {
      protocol_slug: {
        type: 'string',
        description: 'Adapter selector, e.g. "aave-v3-base".',
      },
      pool_id: {
        type: 'string',
        description:
          'The DeFiLlama poolId (`pool_id`) of the exact pool the user picked ' +
          'from defi_list_opportunities. Pass it whenever available so the ' +
          "deposit targets that precise pool (not just the protocol's " +
          'canonical market). The executor re-fetches the authoritative ' +
          'on-chain target for this poolId — you never supply an address.',
      },
      chain_id: {
        type: 'integer',
        description: 'EVM chain id the deposit targets.',
        minimum: 1,
      },
      asset_symbol: {
        type: 'string',
        description: 'Asset symbol (e.g. "USDC").',
      },
      asset_contract: ADDRESS_PROP(
        'Optional ERC20 contract address (lowercased). When omitted the executor resolves it from the token registry.',
      ),
      amount_raw: {
        type: 'string',
        pattern: '^[0-9]+$',
        description:
          "Decimal-string amount in the token's smallest unit (bigint-safe).",
      },
      expected_apy: {
        type: 'number',
        description:
          'Optional APY hint from agent reasoning; the executor validates against the backend OpportunityCache (±5%) before signing.',
      },
      expected_tier: {
        type: 'string',
        enum: ['conservative', 'balanced', 'aggressive'],
        description: 'Optional risk-tier hint.',
      },
    },
    required: ['protocol_slug', 'chain_id', 'asset_symbol', 'amount_raw'],
    additionalProperties: false,
  },
}

const DEFI_WITHDRAW: ToolMeta = {
  name: 'defi_withdraw',
  category: 'utility',
  executor: 'mobile',
  capability: 'write',
  description:
    'Withdraw partially or fully from a DeFi position (EVM positions only — ' +
    'see systemPrompt for the Sui intent-engine withdraw path). The executor ' +
    'resolves the adapter from `position_id` alone, so the fields below are ' +
    'OPTIONAL display hints only — they never change which position is ' +
    'withdrawn. ALWAYS pass them anyway when calling this tool: copy ' +
    'protocol_slug/chain_id/asset_symbol/amount_usd straight off the matching ' +
    'row in the most recent `defi_list_positions` result. Without them the ' +
    'approval card cannot tell the user what protocol, chain, or asset they ' +
    'are withdrawing from — it would show a bare, contextless approval prompt.',
  inputSchema: {
    type: 'object',
    properties: {
      position_id: {
        type: 'string',
        description:
          'Position id from `defi_list_positions`. Required so the executor knows which adapter to call.',
      },
      amount_raw: {
        type: 'string',
        pattern: '^[0-9]+$',
        description:
          "Decimal-string amount in the position asset's smallest unit. Use the position's full balance for a full exit.",
      },
      protocol_slug: {
        type: 'string',
        description:
          'Display hint: the position\'s `protocol_slug` from `defi_list_positions`, e.g. "compound-v3-arbitrum". Not used for routing.',
      },
      chain_id: {
        type: 'integer',
        description:
          "Display hint: the position's EVM `chain_id` from `defi_list_positions`. Not used for routing.",
        minimum: 1,
      },
      asset_symbol: {
        type: 'string',
        description:
          'Display hint: the position\'s `asset_symbol` from `defi_list_positions`, e.g. "USDT". Not used for routing.',
      },
      amount_usd: {
        type: 'number',
        description:
          "Display hint: the withdrawal amount's approximate USD value, derived from the position's current $ value in `defi_list_positions`. Not used for routing.",
      },
    },
    required: ['position_id', 'amount_raw'],
    additionalProperties: false,
  },
}

const DEFI_REBALANCE: ToolMeta = {
  name: 'defi_rebalance',
  category: 'utility',
  executor: 'mobile',
  capability: 'write',
  description:
    'Move a position from one protocol to another (two-step: withdraw the ' +
    'whole source position, then deposit into the chosen target). YOU pick ' +
    'the target — rank candidates from `defi_list_opportunities` (and the ' +
    'pool-safety oracle when available) and pass the winner explicitly via ' +
    '`to_protocol_slug` + `to_asset_symbol`.',
  inputSchema: {
    type: 'object',
    properties: {
      from_position_id: {
        type: 'string',
        description: 'Id of the position to exit (from `defi_list_positions`).',
      },
      to_protocol_slug: {
        type: 'string',
        description:
          'Target protocol slug to move into, e.g. "aave-v3-base-sepolia" ' +
          '(from `defi_list_opportunities`).',
      },
      to_asset_symbol: {
        type: 'string',
        description: 'Asset symbol to deposit into the target, e.g. "USDC".',
      },
      to_asset_contract: ADDRESS_PROP(
        'Optional explicit target ERC20 contract (lowercased). When omitted ' +
          'the executor resolves it from the mobile token registry.',
      ),
      to_amount_raw: {
        type: 'string',
        pattern: '^[0-9]+$',
        description:
          "Optional decimal-string amount in the target asset's smallest " +
          'unit. When omitted the executor redeposits the full amount ' +
          'withdrawn from the source position.',
      },
      expected_apy: {
        type: 'number',
        description:
          'Optional APY hint for the target opportunity; validated against ' +
          'OpportunityCache (±5%).',
      },
    },
    required: ['from_position_id', 'to_protocol_slug', 'to_asset_symbol'],
    additionalProperties: false,
  },
}

const DEFI_CROSS_CHAIN_DEPOSIT: ToolMeta = {
  name: 'defi_cross_chain_deposit',
  category: 'utility',
  executor: 'mobile',
  capability: 'write',
  description:
    'Bridge tokens cross-chain via LI.FI as the first leg of a deposit into a DeFi opportunity on the destination chain. The destination-chain deposit is a follow-up `defi_deposit` call once bridging completes.',
  inputSchema: {
    type: 'object',
    properties: {
      protocol_slug: {
        type: 'string',
        description:
          'Target adapter selector on the destination chain, e.g. "aave-v3-base".',
      },
      // Bridge-capability-spec §4.4: an `integer` chain id cannot carry a
      // CAIP-2 id, so a Solana or Sui leg was inexpressible. `from_chain`
      // is the form to use; the integer stays as a deprecated alias so
      // existing callers keep working unchanged.
      from_chain: {
        type: 'string',
        pattern: '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$',
        description:
          'Source chain as a CAIP-2 id, e.g. "eip155:8453". Preferred over ' +
          'from_chain_id, and the only form that can express a non-EVM chain.',
      },
      from_chain_id: {
        type: 'integer',
        description:
          'Deprecated. Source EVM chain id. Prefer from_chain; kept so existing callers keep working.',
        minimum: 1,
      },
      to_chain_id: {
        type: 'integer',
        description:
          'Deprecated and ignored. The destination is whichever chain hosts ' +
          'protocol_slug, and the executor resolves it from the adapter.',
        minimum: 1,
      },
      to_address: {
        type: 'string',
        description:
          'Destination address. REQUIRED when the destination chain is in a ' +
          'different namespace than the source (for example an EVM source and ' +
          'a Solana destination), because that is a different address derived ' +
          'from the same wallet.',
      },
      from_asset_symbol: {
        type: 'string',
        description: 'Source asset symbol, e.g. "USDC".',
      },
      from_asset_contract: ADDRESS_PROP(
        'Optional explicit source ERC20 contract (lowercased). When omitted the executor resolves it from the mobile token registry.',
      ),
      to_asset_contract: ADDRESS_PROP(
        "Optional explicit destination ERC20 contract (lowercased). Defaults to the destination opportunity's underlying asset.",
      ),
      amount_raw: {
        type: 'string',
        pattern: '^[0-9]+$',
        description:
          "Decimal-string amount in the source token's smallest unit (bigint-safe).",
      },
      expected_apy: {
        type: 'number',
        description:
          'Optional APY hint for the destination opportunity; validated against OpportunityCache (±5%).',
      },
      expected_tier: {
        type: 'string',
        enum: ['conservative', 'balanced', 'aggressive'],
        description: 'Optional risk-tier hint for the destination opportunity.',
      },
    },
    // `from_chain_id` / `to_chain_id` are no longer required: the source
    // may arrive as CAIP-2 `from_chain` (or fall back to the active
    // chain), and the destination is derived from `protocol_slug`.
    // Relaxing rather than removing keeps every existing caller valid.
    required: ['protocol_slug', 'from_asset_symbol', 'amount_raw'],
    additionalProperties: false,
  },
}

const DEFI_COMPOUND: ToolMeta = {
  name: 'defi_compound',
  category: 'utility',
  executor: 'mobile',
  capability: 'write',
  description:
    'Claim accrued rewards on a position and immediately redeposit them into the same protocol (one signed cycle). Spec §21.3 — auto-compound opt-in.',
  inputSchema: {
    type: 'object',
    properties: {
      position_id: {
        type: 'string',
        description: 'Position id to compound (from `defi_list_positions`).',
      },
    },
    required: ['position_id'],
    additionalProperties: false,
  },
}

export const DEFI_PROPOSE_TOOLS: Record<string, ToolMeta> = composeAgentTools(
  'defi',
  {
    defi_deposit: DEFI_DEPOSIT,
    defi_withdraw: DEFI_WITHDRAW,
    defi_rebalance: DEFI_REBALANCE,
    defi_cross_chain_deposit: DEFI_CROSS_CHAIN_DEPOSIT,
    defi_compound: DEFI_COMPOUND,
  },
)
