# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Development Commands

```bash
pnpm install          # Install dependencies
pnpm run build        # Compile TypeScript to dist/
pnpm run start:dev    # Development with watch mode
pnpm run start:prod   # Production mode (node dist/main)
pnpm run lint         # ESLint with auto-fix
pnpm run format       # Prettier formatting
pnpm run test         # Run unit tests
pnpm run test:watch   # Tests in watch mode
pnpm run test:e2e     # End-to-end tests
pnpm run test:mcp     # MCP-specific tests (bash test-mcp.sh)
```

## Architecture Overview

Takumi Agent API is a NestJS server that runs an AI agent (Kimi K2) and orchestrates a tool-call loop. The server has no blockchain infrastructure — no RPC clients, no viem client for onchain calls, no chain registry, no private keys — and (post protocol v1.1 §11) no off-chain product/credential integrations either. Every tool call (blockchain or points/redemption) executes on the mobile client via the mobile-executor protocol; the server only orchestrates the reasoning loop.

### Core Components

```
src/
├── main.ts                    # Fastify bootstrap
├── chat.controller.ts         # POST /chat endpoint
├── chat.service.ts            # AI streaming + agent loop
├── mcp-client.service.ts      # MCP client lifecycle (spawns stdio server)
├── mcp/
│   ├── server.ts              # Bare MCP stdio template (owner + calculator only)
│   └── tools/                 # Empty handler-factory extension point
├── tools/                     # Central tool registry + human-summary builder
├── agent/                     # System prompt + agent-loop helpers
├── session/                   # Chat session service
├── guards/                    # API key validation guard
└── constants/                 # ERC20 ABI (legacy, unused after v1.1 §11)
```

### Request Flow

1. `POST /chat` → ApiKeyGuard validates auth
2. ChatService fetches any server-side tools from MCPClientService (empty in v1.1) and merges them with mobile-executor tool descriptors from the central registry
3. The agent streams via Kimi K2; the registry has no `executor: "server"` entries today, so every tool call pauses the loop and emits a `tool_pending` SSE event
4. Mobile executes the call and posts the result to `/chat/:sessionId/respond`; the loop resumes
5. Final response streamed back to client

### Tool Categories (all `executor: "mobile"` after protocol v1.1 §11 + §12)

- **Blockchain reads**: `get_balance`, `get_wallet_balance`, `read_contract`, `get_transaction`, `get_wallet_address`, `get_supported_chains`, `get_wallet_tokens`, `estimate_gas`.
- **Blockchain writes**: `send_native_token`, `transfer_erc20`, `write_contract`, `approve_erc20`.
- **Points & redemption** (`category: "points"`): `get_redemption_categories`, `get_redemption_catalog`, `search_redemption_catalog`, `get_product_details`, `get_product_input_fields`, `get_points_price`, `get_points_balance`, `get_points_history`, `deposit_points`, `execute_redemption`, `get_redemption_status`, `get_redemption_history`, `request_authentication`.

All categories run on the mobile client. The server holds no per-user credential — JWTs and refresh tokens live in mobile secure storage, and the agent reads only `wallet_context.points_authenticated` to decide whether to call `request_authentication` first.

### MCP subprocess (`src/mcp/`)

The MCP stdio subprocess is retained as a bare diagnostic template per protocol v1.1 §11. It exposes only `owner` and `calculator` — neither is registered in `TOOL_REGISTRY`, so the LLM cannot call them. They exist so future server-local (non-credentialed, non-blockchain) integrations have a working scaffold to copy. `createToolHandlers()` in `src/mcp/tools/index.ts` is an empty handler map kept as an extension point.

### Adding new agent tools

- **Mobile-executed tool** (the default): add an entry to `TOOL_REGISTRY` in `src/tools/registry.ts` with `executor: "mobile"`, the right `category` and `capability`, and a concrete `inputSchema`. Add a `buildHumanSummary()` case in `src/tools/human-summary.ts` (a stub label is fine for `read` tools; `write` and `simulate` need a meaningful sentence). Update `registry.spec.ts` and `human-summary.spec.ts` so the parity tests cover it. The mobile must implement the matching executor and add the tool name to `EXPECTED_MOBILE_TOOLS`.
- **Server-executed diagnostic tool**: register it inline in `src/mcp/server.ts` (mirroring `owner` / `calculator`). Do NOT add it to `TOOL_REGISTRY` unless the LLM should be able to call it; if you do, set `executor: "server"` and wire a handler in `createToolHandlers()`.

### Agent effort and skills (ported from Claude Code)

Each agent's `src/agents/<id>/config.ts` declares `effort` and `skills` next to its model and tools.

- **Effort** (`src/agents/effort.ts`): `low | medium | high | xhigh | max`. On Claude it is sent as native `effort` (clamped per model in `models.ts`); on every model it sizes the loop budget. `high` = the old 16-step / 3-failure defaults.
- **Skills** (`src/skills/<name>/SKILL.md` + `cases.json`): step-by-step recipes for a goal, written against tool names. Put new "the agent should do X before asking" fixes here, NOT as another rule in `systemPrompt.ts`. Skills inline into the prompt while they fit `SKILL_INLINE_BUDGET_CHARS`, then switch to a catalog + in-process `load_skill` tool.
- `skills.spec.ts` fails CI if a skill needs a tool its agent lacks, is orphaned, or ships no cases.
- **Core never asks for details.** `core_clarify` takes `kind`; only `which_task` reaches the user. `missing_detail` is converted to a hand-off to `likely_agent` in `decideCoreRoute`, because Core has no tools to know what is actually missing.
- **Routing coverage:** each agent card has `routing` lines (plain-language capability → tools). Core's specialist list is rendered from them, and `routingCoverage.spec.ts` fails if any model-visible tool is uncovered. Adding a tool without a routing line = CI failure (this is how NFTs and game top-ups silently became "I can't do that").
- **Where a rule lives:** a rule about ONE tool (when to call it, which param to omit, how to read its result) goes in that tool's description, once. The system prompt holds only cross-tool workflow. Prompt specs assert a rule reaches the model (prompt + tool texts), not which file holds it.
- **Prompt order is load-bearing for cost:** static rules/skills first, per-user wallet header and per-turn brief LAST (`composeAgentSystem`). Kimi caches the byte-identical prefix automatically.
- **Real-model regression:** `pnpm eval:agents [--runs 3] [--case <id>] [--out f.json] [--compare f.json] [--rpm 30]` runs `evals/cases/*.json` + skill cases through the real Core + specialist prompts with the simulated phone in `evals/fixtures.ts`. It spends Moonshot credit and shares the org's rate limit and budget with the app. Use a separate eval key/project if possible. It aborts on any billing/budget error and never counts rate-limit errors as failures.

### Key patterns

- **Zero credentials on the server.** The agent server never holds RPC URLs, private keys, JWTs, refresh tokens, or third-party API keys. The only secrets it knows are the selected model provider key (`LLM_PROVIDER`) and `CHAT_API_KEY` for the inbound `/chat` route.
- **Central registry is normative.** `TOOL_REGISTRY` is the single source of truth for tool name, executor, capability, category, and input schema. Mobile parity is enforced by `EXPECTED_MOBILE_TOOLS` + `assertRegistryParity()` on the mobile side.
- **Human summaries are deterministic and server-built.** The mobile renders `meta.human_summary` verbatim — never let the LLM author the approval-sheet text.
- **Zod validation** at the MCP boundary (still applied to `owner` / `calculator` even though they are diagnostic).

## Environment Variables

```
LLM_PROVIDER                # Optional - kimi | openai | claude (default kimi); resolves MODEL_IDS.DEFAULT
KIMI_K2_API_KEY             # Required when LLM_PROVIDER=kimi
OPENAI_API_KEY              # Required when LLM_PROVIDER=openai
OPENAI_MODEL                # Optional - OpenAI model name, default gpt-5.5
OPENAI_REASONING_CAP        # Optional - low | medium | high ceiling on OpenAI reasoning, default medium
ANTHROPIC_API_KEY           # Required when LLM_PROVIDER=claude
CHAT_API_KEY                # Required - API key for /chat endpoint
ELEVENLABS_API_KEY          # STT primary - ElevenLabs Scribe v2 for /chat/transcribe
ELEVENLABS_LANGUAGE         # Optional - ISO-639-1/3 language code; default auto-detect
DEEPGRAM_API_KEY            # STT fallback - Deepgram Nova-3; at least one STT key is required
DEEPGRAM_LANGUAGE           # Optional - Nova-3 language, default `multi` (code-switching); e.g. `id`
MCP_COMMAND                 # Optional - Override MCP subprocess command (default: node)
MCP_ARGS                    # Optional - Override MCP subprocess args (default: dist/mcp/server.js)
```

Note: the server has no blockchain infrastructure and no off-chain product integration. All onchain operations and all points/redemption API calls execute on the mobile client via the mobile-executor protocol, so no RPC URL, chain id, wallet private key, or third-party API key env vars are accepted.

## API Authentication

Include API key via:
- `x-api-key` header
- `Authorization: Bearer <key>` header
- `secrectApiKey` query/body parameter
