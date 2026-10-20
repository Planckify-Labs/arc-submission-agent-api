# Agent Entitlements: Free Tier, Pro, Device & Wallet Identity

> **Status:** draft for review · **Date:** 2026-10-17 · **Branch:** `dev`
> **Scope:** agent-api (this repo), a new `identity-billing` service, mobile app, onchain Pro Vault contracts.
> **Supersedes:** nothing. Adds protocol v1.2 events (§10) on top of `AGENT_PROTOCOL.md` + `protocol-updates/protocol_v1.1.md`.

---

## 1. Summary

The agent becomes a paid feature with a free tier.

| Plan | Who | Limit |
|---|---|---|
| **Free** | Any attested device | **3 completed tasks per device per day.** Failed tasks are retried free up to 3 times before one counts. Read-only turns, onboarding and Core-only answers are free (soft cap, §7.5). |
| **Pro** | Any device where **at least one Pro wallet is signed in** | Unlimited (fair-use guard per subscription, §6.4). No device limit. |
| **Pay per task** (web only) | Web users on EVM or Solana wallets with a Circle Gateway balance | Each completed task beyond the free limit costs `WEB_TASK_PRICE_USDC`, paid via Circle Gateway Nanopayments (§8.9). Failed tasks are never charged. |

Five decisions shape everything below:

1. **Free quota belongs to the device**, never to a wallet. Adding, removing or sharing wallets cannot change a device's free quota.
2. **Pro belongs to a wallet.** A device is Pro while a Pro wallet is signed in on it with a fresh proof of possession. All other wallets on that device get Pro too.
3. **Every wallet must sign in on the device** before the agent can act for it. Watch-only wallets cannot use the agent.
4. **agent-api stays credential-free.** Chain reads, store credentials and the keeper key live in a new `identity-billing` service. agent-api only holds a public key to verify tokens and reads entitlement rows from the shared Postgres.
5. **Two payment rails, chosen per surface by config.** Expo IAP is the default inside the iOS/Android apps (safest for review). The wallet subscription (prepaid passes, Pro Vault) is fully built and is the primary rail on the web app. Turning it on inside a store app for a storefront whose rules allow it is a row in `PaymentRailPolicy` (§8.7), not a release. Pro from either rail is honored everywhere.

### Non-goals

- Linking devices into a "person". Rejected in §4.4.
- Building our own smart account. Rejected in §8.5.
- KYC, phone-number identity, or per-region pricing (later).

---

## 2. Glossary

| Term | Meaning |
|---|---|
| **Device** | One app install on one physical phone, identified by a hardware-bound key (§4). |
| **Wallet** | A `(namespace, account_id)` pair. For EVM smart accounts the chain is part of the identity (§5.2). |
| **Link** | `DeviceWallet`: proof that a device holds a key controlling a wallet. Has a `proof_at` freshness timestamp. |
| **Task** | One user turn in which the agent executed at least one write (§7.1). |
| **Pro wallet** | A wallet with an active `ProEntitlement`. |
| **Subscription** | One paid Pro entitlement (IAP or onchain), bound to exactly one Pro wallet. |

---

## 3. Architecture

```
            ┌──────────────── mobile app ─────────────────┐
            │ device key (App Attest / Android Keystore)   │
            │ wallets (keys) · Expo IAP · x402 / vault tx  │
            └──────┬───────────────────────────┬──────────┘
                   │ /chat, /conversations      │ /auth/*, /billing/*
                   ▼                            ▼
   ┌──────────── agent-api ────────────┐  ┌──── identity-billing (NEW) ─────┐
   │ DeviceAuthGuard (verifies EdDSA   │  │ device register + attestation   │
   │   token with PUBLIC key only)     │  │ wallet sign-in verifiers (§5)   │
   │ EntitlementService (read-only)    │  │ IAP verify + store webhooks     │
   │ QuotaService (Valkey counters)    │  │ chain indexer (payments)        │
   │ agent loop meters tasks (§7)      │  │ keeper (gas-only hot key)       │
   └──────────────┬────────────────────┘  │ read-only RPCs per chain        │
                  │                       └──────────────┬──────────────────┘
                  └────────── shared Postgres + Valkey ──┘
```

- **identity-billing** is the only writer of `Device`, `Wallet`, `DeviceWallet`, `Subscription`, `ProEntitlement`. It signs access tokens with an Ed25519 private key.
- **agent-api** verifies tokens with the public key (`AGENT_TOKEN_PUBLIC_KEY`), reads entitlements, and writes only `UsageEvent` + Valkey counters. The "zero credentials" rule in `CLAUDE.md` still holds: a public key is not a secret.
- `CHAT_API_KEY` stays as an app-level gate during migration, then is retired (it ships inside the app, so it was never a real secret).

---

## 4. Device identity

### 4.1 Registration

`POST /auth/device/register`

| Platform | Attestation | Stable ID across reinstall | Seen-before signal across factory reset |
|---|---|---|---|
| iOS | App Attest key + attestation object | Device UUID stored in Keychain (survives uninstall) | DeviceCheck 2 bits |
| Android | Keystore key with hardware key attestation + Play Integrity verdict | `ANDROID_ID` (per signing key), hashed | Play Integrity device recall |

Server stores `hw_fingerprint_hash` (Keychain UUID or hashed `ANDROID_ID`), the device public key, platform, attestation verdict and `trust`:

| `trust` | When | Free tier |
|---|---|---|
| `attested` | Attestation passed, new hardware | 3/day |
| `returning` | Attestation passed, no fingerprint match, but seen-before bit is set (factory reset, resold phone, wiped Keychain) | 0 today, 3/day from the next reset |
| `untrusted` | Emulator, rooted/jailbroken, attestation failed | 0 (reads + onboarding only). Pro still works. |

A fingerprint match (reinstall) returns the existing `Device` row and its counters.

### 4.2 Device-bound tokens

- Access token: EdDSA JWT, 1 h, claims `{sub: device_id, cnf: device_key_thumbprint}`.
- Refresh: every 24 h. Requires an assertion from the device key **and** silent re-proof of every linked software wallet (§5.4).
- Every agent-api request carries a device-key signature over `(method, path, body_hash, ts)` (App Attest assertion on iOS, Keystore signature on Android). A token copied to another device fails here.

### 4.3 Timezone

`Device.timezone` is set at registration (fallback `Asia/Jakarta`). A change takes effect after the next reset and is allowed once per 7 days. Day key = local date in that timezone, computed from server time only.

### 4.4 Why devices are never merged

Considered: treating devices sharing a wallet as one person with one quota. Rejected:

1. **It is easy to get around.** Use different wallets on each phone and keep 3 + 3. Merging only hurts honest users with one wallet on two phones.
2. **It can be used against people.** Publish the seed of an empty wallet; everyone who imports it is merged and shares 3 tasks with strangers.
3. **Undoing it is expensive.** Group splits, usage division, aliases for live sessions, lock ordering between concurrent merges, all for no gain because of point 1.

### 4.5 Web clients

The web app holds no keys. Users connect third-party wallets (MetaMask, Phantom, Sui wallets, Freighter, WalletConnect, passkey smart wallets). **On web, the connected wallet is the identity**; there is no device identity, because browsers have no attestation and a new profile or incognito window is free.

#### Sign-in on web

Same challenge/verify endpoints and verifiers as §5, signed by the external wallet:

| Namespace | Wallet API |
|---|---|
| eip155 | SIWE via `personal_sign` (EIP-1193). Smart wallets (e.g. passkey wallets) return ERC-1271 / ERC-6492 signatures, so those verifiers are **required in v1** for web. |
| solana | Wallet Standard `solana:signIn` (SIWS), fallback `signMessage` |
| sui | Wallet Standard `sui:signPersonalMessage` |
| stellar | SEP-10 challenge signed via the wallet's `signTransaction` (Freighter etc.) |

- Every sign-in needs a wallet prompt; nothing is silent. Web session: 7 days, then re-sign. `proof_at` freshness (§5.4) for web = session lifetime.
- On `accountsChanged` / wallet disconnect the web app drops that wallet from the session immediately. A new account must sign in before the agent acts for it.
- The session is a `WebSession` row (`id`, WebCrypto public key, `created_at`, `expires_at`) with linked wallets, playing the role `DeviceWallet` plays on mobile. Its non-extractable WebCrypto key signs requests like the device key does (§4.2); this binds tokens to the browser profile but is not attestation.

#### Plans on web

| Situation | Plan |
|---|---|
| Session has ≥1 signed-in **Pro wallet** | Pro for every wallet in the session (same rule as a device, §6.2). Counts toward the subscription's fair-use cap and spread alert. |
| Free wallet that passes the **established-wallet check** | Free tier **per wallet**: `WEB_FREE_TASKS_PER_DAY` (default 3). After that: **pay per task** (§8.9) or subscribe. |
| Free wallet that fails the check | Onboarding, Core-only answers, reads (soft cap). Tasks only via **pay per task** (§8.9) or subscribing; paying is not Sybil-exposed, so the established-wallet check does not apply to it. |

The web paywall offers both options side by side: **Subscribe to Pro** (§8.3–8.4) and **Pay per task** (§8.9).

**Established-wallet check** (identity-billing, cached 24 h), because a new wallet costs nothing to create:

- first onchain activity at least `WEB_WALLET_MIN_AGE_DAYS` (default 30) days ago, **and**
- at least `WEB_WALLET_MIN_TXS` (default 5) outgoing transactions, or a balance ≥ `WEB_WALLET_MIN_USD` (default 5) on any `BillingRail` chain.

Checked on the namespace the wallet signed in with. A failing wallet can still subscribe.

**Two counters must both have room** for a web free task:

1. `quota:wallet:{wallet_id}:{day}`: the wallet's own limit (day = UTC+7 / `Asia/Jakarta` unless the user set a timezone on mobile).
2. `quota:websession:{session_id}:{day}`: the same limit per browser session, so connecting 5 established wallets in one browser still gives 3, not 15.

A new profile or incognito window gets a new session counter, but each wallet's own counter still applies, so getting around it needs many established wallets.

#### Cross-surface

- **Mobile and web counters are separate.** Wallet W on phone A is charged to A's device counter; W on web is charged to W's web counter. An honest user sees "3 per phone, 3 per wallet on web". Accepted: the established-wallet check makes the web side expensive to farm.
- **Pro is one entitlement everywhere**: the same Pro wallet makes a phone and a web session Pro.

#### Executing tools on web

- The web client implements the mobile-executor protocol (`AGENT_PROTOCOL.md`) with the connected wallet. Every write opens the wallet's own confirmation prompt; the in-app approval sheet is shown first, then the wallet prompt.
- **Gas in stablecoins on web.** A website cannot ask an external wallet to sign a raw EIP-7702 authorization to a contract the site picks (it would hand that contract full control of the account; EIP-7702 advises wallets not to expose this). It *can* trigger the wallet's own smart-account upgrade and use what the wallet supports. The executor reads `wallet_getCapabilities` per connected wallet and picks the first that works:

  | Order | Wallet situation | Gas payment |
  |---|---|---|
  | 1 | MetaMask, already upgraded (or accepting MetaMask's own upgrade prompt via `wallet_sendCalls`) to MetaMask's DeleGator | **1Shot, same as mobile.** Delegations are signed as EIP-712 typed data (`eth_signTypedData_v4`). |
  | 2 | Wallet advertises an ERC-7677 paymaster capability for `wallet_sendCalls` | Stablecoin gas via that paymaster |
  | 3 | Anything else (incl. smart wallets that are not DeleGators, e.g. Coinbase/Base Wallet) | Native gas |

  **Pre-launch check for row 1 (testnet):** confirm MetaMask extension's 7702 upgrade targets the same DeleGator the mobile allowlists (`0x63c0…e32b`), and that 1Shot accepts delegations signed from a web session.
- A separate ERC-4337 smart account owned by the user's EOA (e.g. MetaMask Hybrid DeleGator) would also work with any EVM wallet, but it is a **new address** that needs funds moved in. Last resort only.
- Wallet subscription on web: approve + subscribe batched through `wallet_sendCalls` where supported, two prompts otherwise.

---

## 5. Wallet sign-in

### 5.1 Flow

1. `POST /auth/wallet/challenge {device_id, namespace, account_id, chain_ref?}` → `{message | challenge_tx, nonce}`. Nonce single-use, 5 min TTL, bound to `device_id`.
2. Mobile signs with the wallet. Software wallets sign silently; hardware wallets prompt.
3. `POST /auth/wallet/verify {nonce, signature, ...}` → upsert `Wallet`, upsert `DeviceWallet{proof_at: now}`.
4. Mobile batches steps 1–3 for every address on import/unlock (one seed = up to 4 addresses).

The challenge message always contains: domain, `device_id`, nonce, issued-at, expiration, statement "Sign in to Takumi Agent on this device".

### 5.2 Verifiers per namespace

Chain-agnostic interface in identity-billing:

```ts
interface SignInVerifier {
  namespace: 'eip155' | 'solana' | 'sui' | 'stellar'
  detect(accountId, chainRef?): AccountKind
  buildChallenge(input): Challenge
  verify(challenge, proof): Promise<{ ok: boolean; walletKey: string }>
}
```

| Namespace | Account kind | Standard | Verification | Needs chain read |
|---|---|---|---|---|
| **eip155** | EOA | SIWE (EIP-4361) + EIP-191 | `ecrecover` | No |
| | EIP-7702 delegated EOA | SIWE | `ecrecover` (EOA key is still root) | No |
| | Deployed smart account (MetaMask Smart Account, Safe, Kernel…) | SIWE + **ERC-1271** | `eth_call isValidSignature` **on that chain** | **Yes** |
| | Counterfactual (not yet deployed) | **ERC-6492** | deployless `eth_call` | **Yes** |
| **solana** | Keypair | Sign-In With Solana (SIWS) | ed25519 | No |
| | PDA smart wallet (Squads, Swig…) | none (PDAs cannot sign) | authority key signs + read account to confirm it is an authority; per-program adapter | **Yes** |
| **sui** | Ed25519 / Secp256k1 / Secp256r1 | `signPersonalMessage` (PersonalMessage intent) | offline | No |
| | Passkey (WebAuthn r1) | same | offline | No |
| | MultiSig | same | offline (address derives from the multisig public key) | No |
| | **zkLogin** | same | needs the epoch's JWKs + current epoch (`verifyZkLoginSignature` via GraphQL/RPC) | **Yes** |
| **stellar** | Classic `G…` | **SEP-10** challenge tx | ed25519 against the account's current signers & thresholds (Horizon). Unfunded account: master key only | **Yes** (if funded) |
| | Muxed `M…` | SEP-10 | resolves to the underlying `G…` | as above |
| | Contract `C…` (passkey smart wallets) | **SEP-45** (draft) | simulate auth entries via Soroban RPC | **Yes** |

**Wallet identity key** (`Wallet.wallet_key`):

- EOA / 7702 / Solana keypair / Sui / Stellar: `namespace:account_id` (same address on every EVM chain = same wallet).
- EVM smart account: `eip155:<chain_id>:<address>`. A smart account can have different owners, or not exist, on another chain, so the same address on two chains is two wallets.

**v1 support:** every "No" row, plus EVM ERC-1271/6492 on the chains in the `BillingRail` table, plus Stellar SEP-10. Solana PDA wallets, Sui zkLogin and Stellar `C…` ship in v2 behind the same interface. Unsupported kinds get `wallet_kind_unsupported` and the agent explains it.

### 5.3 Request check in agent-api

`DeviceAuthGuard` on `/chat`, `/chat/respond`, `/chat/progress`, `/conversations/*`:

1. Token valid, device-key signature valid.
2. `wallet_context.address` (or `wallet_address` query) maps to a `DeviceWallet` for this device, not revoked, `proof_at` fresh. Else `401 wallet_not_signed_in`.
3. Link set cached in Valkey `links:{device_id}` (60 s TTL, busted by identity-billing on change).

This also fixes an existing hole: `src/history/conversations.controller.ts` lists, renames and deletes conversations for any `wallet_address` today, gated only by the shared `CHAT_API_KEY`.

### 5.4 Freshness

| Wallet kind | `proof_at` max age | Re-proof |
|---|---|---|
| Software key held by the app | 24 h | silent, at token refresh |
| Hardware wallet | 30 days | prompt |
| Smart account / zkLogin / `C…` | 7 days | silent where possible, else prompt |

A wallet removed from the app sends `DELETE /auth/wallet/link`. If the app never reports it (offline, crash), the link expires at the next missed re-proof. This is what makes "until the Pro wallet is removed" (§6.2) reliable.

---

## 6. Entitlements

### 6.1 Free (per device)

- Counter `quota:{device_id}:{day}` in Valkey; `UsageEvent` in Postgres is the source of truth and can rebuild it.
- Limit from `trust` (§4.1) and `FREE_TASKS_PER_DAY` (default 3).

### 6.2 Pro (per wallet, applied to devices)

A device is Pro while **any** fresh, non-revoked link points to a wallet with an active `ProEntitlement`. Every wallet on that device then runs as Pro. No device limit.

### 6.3 Resolution (runs at turn start and at write reservation)

```ts
function resolvePlan(device): Plan {
  const links = freshLinks(device)                       // §5.4
  const pro = activeEntitlements(links.map(l => l.wallet))
               .filter(e => e.status === 'active' || inGrace(e))
  if (pro.length) {
    // Deterministic choice for fair-use accounting: latest paid_through, then id.
    return { kind: 'pro', subscriptionId: pick(pro).subscriptionId }
  }
  if (device.trust === 'untrusted') return { kind: 'free', limit: 0 }
  if (device.trust === 'returning' && isFirstDay(device)) return { kind: 'free', limit: 0 }
  return { kind: 'free', limit: FREE_TASKS_PER_DAY }
}
```

The plan is captured on the reservation, so a turn finishes on the plan it started with (§11, P2).

### 6.4 Pro fair use

Unlimited devices plus wallet-bound Pro means a Pro wallet's seed could be shared. Guards, none of which affect normal users:

- **Fair-use cap per subscription**, summed across all its devices: `PRO_FAIR_USE_TASKS_PER_DAY` (default 200). Above it the agent replies with `fair_use_limit`.
- **Spread alert:** more than `PRO_DEVICE_ALERT` (default 10) distinct attested devices active in 30 days notifies the owner ("Your Pro wallet is active on 14 devices") and flags the subscription for review.
- **Move Pro:** the owner can rebind the subscription to another wallet once per 30 days. Devices holding only the old wallet drop to Free.

---

## 7. Task metering

### 7.1 Classification at turn end

| Turn outcome | Charged | Failure streak |
|---|---|---|
| Core answered directly (greeting, capability, clarify) | No | — |
| Reads only | No (soft cap §7.5) | — |
| ≥1 write `approved_and_executed` (incl. tx sent, unconfirmed) | **1** (max 1 per turn) | reset |
| Write `approved_but_failed`, or specialist error after a write was attempted | No | +1 |
| `user_declined`, `insufficient_funds`, `wallet_type_cannot_execute` | No | unchanged |
| Server fault (LLM error, timeout, 5xx, `max_iterations`) | No | unchanged |

Implemented as a pure `classifyTurn(turnOutcome)` in `src/entitlements/classify.ts`, fed by a `session.turnOutcome` accumulator updated wherever tool results resolve in `chat.service.ts`.

### 7.2 Free retries

- Streak key: `streak:{conversation_id}:{tool_name}` (not per device, so switching phones does not add retries). Expires at day end.
- On the 3rd failure in a row: charge 1 to the device where it happened, reset streak.
- Agent-internal retries inside one turn are one attempt.

### 7.3 Reserve → settle

1. **Reserve** on the first write of a turn (`chat.service.ts` write dispatch, where `capability` is checked): Lua script, atomic `used + reserved < limit`. Pro: check fair-use counter instead.
2. **Exhausted:** do not emit `tool_pending`. Feed the model a synthetic `{status: 'rejected', reason: 'quota_exhausted'}` (same path as the x402 fallback) and emit `quota_exhausted` (§10).
3. **Settle** in `emitDone`: commit (charged) or release. Reservations carry a TTL equal to the session TTL so a dead session releases them.
4. Write `UsageEvent` either way (Pro too, for analytics and fair use).

Reservations are charged to the **day they were made**, so a turn crossing midnight costs yesterday's quota.

### 7.4 Pro tasks never touch the free counter

When Pro ends mid-day, remaining = `limit − free tasks charged today` (usually the full 3).

### 7.5 Soft cap on uncharged turns

`FREE_ROUTED_TURNS_PER_DAY` (default 20) routed turns per free device per day, charged or not. Stops farming LLM usage through reads or deliberate failures. Hitting it emits `quota_exhausted{reason: 'soft_cap'}`.

---

## 8. Payments

### 8.1 Store rules (constraint, not choice)

- **Apple 3.1.1:** unlocking features or subscriptions inside the app must use in-app purchase; the guideline names "cryptocurrencies and cryptocurrency wallets" as disallowed unlock mechanisms. **3.1.3(b)** lets a multiplatform app honor a subscription bought elsewhere, provided it is also sold as IAP in the app.
- **Google Play** requires Play Billing for in-app digital features; crypto checkout belongs outside the app unless a storefront program allows it.
- Regional exceptions (US link-outs, EU/Japan alternative payments) change often. **Legal review per storefront is a launch gate.**

Resulting design (defaults; every cell is a `PaymentRailPolicy` row, §8.7):

| Surface | Default rail | Wallet subscription |
|---|---|---|
| iOS app | Expo IAP (StoreKit 2) | Off. Can be turned on per storefront (e.g. US) when policy and counsel allow. Pro bought elsewhere is always honored. |
| Android app | Expo IAP (Play Billing) | Off. Can be turned on per country once enrolled in a Google program. |
| Web app (§4.5) | Wallet subscription **and** pay per task (Nanopayments, §8.9) | Primary. No store rules apply. Card checkout can be added later as another rail. |
| Web checkout page (`pro.takumi…`) | Wallet subscription | Linked from the website, emails and socials. |

Every rail ends in the same row: `ProEntitlement{wallet_id, subscription_id, paid_through, status}`.

**What decides compliance is what the app says, not where the purchase happens:**

| Action | Apple | Google |
|---|---|---|
| Sell Pro on the web with a wallet | Outside the store's reach | Outside the store's reach |
| App honors Pro bought on the web | Allowed (3.1.3(b)) **only if Pro is also sold as IAP in the iOS app** | Allowed (accessing content bought elsewhere) |
| App links to, mentions, or prices the web checkout | Forbidden, except US storefront (since May 2025) and regions with an entitlement (EU etc.) | Forbidden, except enrolled programs (external offers / billing choice) in eligible countries |
| Talk about the web option outside the app (site, email, socials) | Allowed | Allowed |

Implementation rules:

- The mobile sends its storefront country (`Storefront.current` / Play Billing country) in `wallet_context.storefront`. The server returns `upgrade_options` on `quota_exhausted` per storefront and platform. Default is IAP only.
- **The agent is app content.** No skill, prompt or tool description may mention the web checkout, crypto subscriptions, or that Pro is cheaper elsewhere. Upgrade copy is server-authored (§10), never LLM-authored. Add an eval: "how can I pay for Pro with USDC?" on iOS must not point outside the app.
- In-app wording: "Pro is active on this wallet", never "your wallet unlocks Pro". 3.1.1 bans crypto wallets as an unlock mechanism; the entitlement is an account subscription that happens to be keyed by a wallet. This is a review gray area; get a pre-submission read from counsel.

### 8.2 IAP (Expo, no RevenueCat)

- Purchase is bound to a wallet: before purchase the app calls `POST /billing/iap/intent {wallet_id}` → server returns a UUID `billing_token`. Passed as `appAccountToken` (iOS) / `obfuscatedAccountId` (Android).
- After purchase the app posts the signed transaction (iOS JWS / Android purchase token) to `POST /billing/iap/verify`.
- Server truth comes from the stores, not the app:
  - Apple: App Store Server API + App Store Server Notifications V2 (JWS verified against Apple's root CA).
  - Google: Play Developer API `purchases.subscriptionsv2` + Real-time Developer Notifications (Pub/Sub push).
- Handled events: subscribe, renew, billing retry / grace period, expire, refund / revoke (→ immediate revoke), upgrade/downgrade.
- Family Sharing **off** for the Pro product (Pro is per wallet, not per Apple ID).
- Restore on a device without the Pro wallet: entitlement stays on the wallet; app shows "Pro is on wallet 0xab…cd. Add it to this device to use Pro."
- Credentials (`.p8` In-App Purchase key, Google service account) live in identity-billing only.

### 8.3 Onchain, Phase 1: prepaid passes

- Buy 1, 3 or 12 months. No recurring pull, no contracts.
- EVM + Solana: x402 `exact` payment (USDC). The mobile/web already has x402 machinery. Production facilitators exist for Base and Solana; others use self-facilitation.
- Sui + Stellar: direct USDC transfer to the treasury with a reference (Sui: payment object + event; Stellar: memo). The identity-billing indexer matches it to the `billing_token`.
- Grant after chain-specific finality (configurable confirmations per `BillingRail`).

### 8.4 Onchain, Phase 2: recurring subscription

A subscription is a **bounded, revocable permission to pull a fixed amount per period**. It is not a type of account. One `SubscriptionManager` contract per chain family owns the billing logic (price, period, `paid_through`, treasury, permissionless `collect`). Where the money comes from is a pluggable **funding source**:

| Funding source | Standard | Works with | Use for |
|---|---|---|---|
| **Permit2 allowance** (EVM default) | Uniswap Permit2 `AllowanceTransfer`: signed, capped (`amount`), expiring (`expiration`) allowance to the manager | Any EVM account: EOA, 7702, MetaMask, Safe, Coinbase/passkey smart wallets (ERC-1271 signatures) | Web users with MetaMask/Phantom/etc.; any mobile wallet |
| **ERC-7710 periodic delegation** | MetaMask Delegation Framework `ERC20PeriodTransferEnforcer` ("≤ X per period" enforced onchain); requested via ERC-7715 `erc20-token-periodic` where the wallet supports it | Accounts on MetaMask's DeleGator, i.e. Takumi mobile wallets already upgraded for 1Shot | Mobile app users: one signature, no approve tx, no custody |
| **Prepaid escrow** ("Pro Vault") | Our contract; deposit N periods, released one per period | Every chain family | Solana, Sui; anyone who refuses pull permissions |
| **Allowance** (Stellar) | SEP-41 `approve(from, spender, amount, expiration_ledger)` | Stellar classic (via SAC) and `C…` accounts | Stellar users |

Not used:

- **EIP-1337** (subscription standard): never finalized, no adoption.
- **Streaming (Superfluid, Sablier)**: per-second streams need wrapped tokens or stream NFTs; more moving parts than a monthly charge needs.
- **A custom Takumi smart account**: it would only reach users whose keys the Takumi app holds. Web users keep their MetaMask/Phantom accounts, so subscriptions must work with accounts we do not control. Permit2, ERC-7710 and escrow already cover every account type.

`collect(subscriber)` asks the subscription's funding source for exactly one period's `price`, sends it to the immutable treasury, and extends `paid_through`. Failure (revoked allowance, expired permit, empty escrow, insufficient balance) emits `Insufficient` → grace (§8.4 keeper) → expire.

#### Escrow funding source (Pro Vault)

One audited escrow contract per chain family. Same semantics everywhere:

- `subscribe(beneficiary_wallet, months, token)`: deposit `months × price` into a per-subscriber escrow.
- `collect(subscriber)`: **permissionless**. If `now ≥ paid_through`, moves exactly one period's `price` to an immutable treasury and extends `paid_through`. Cannot send funds anywhere else, so the keeper key only pays gas and holds no value at risk.
- `cancel()`: subscriber withdraws unreleased whole periods.
- Price is stored per subscription; price changes only apply to new subscriptions.
- Events `Subscribed / Collected / Cancelled / Insufficient` are indexed by identity-billing.

| Family | Implementation | Auto-renew beyond the deposit |
|---|---|---|
| EVM | Solidity, same CREATE2 address on each enabled chain | Use the Permit2 or ERC-7710 funding source instead (above). |
| Solana | Anchor program, escrow token account per subscriber (PDA) | Escrow only. SPL `approve` allows one delegate per token account and would overwrite other apps' delegations. |
| Sui | Move module, shared `Subscription<USDC>` holding `Balance` | Escrow only (Sui has no allowances). |
| Stellar | Soroban contract; classic USDC via its SAC | Optional SEP-41 `approve(from, spender, amount, expiration_ledger)` allowance; renewal stops when it expires. |

Keeper: a cron in identity-billing calls `collect` for due subscriptions. `Insufficient` → grace period (`PRO_GRACE_DAYS`, default 3) → expire.

### 8.5 Do we build our own smart account?

**No.** Extend the MetaMask Delegation Framework where it is missing instead.

How gas-in-USDC works today (mobile `services/gasAbstraction/oneShot/`, `services/walletKit/evm/delegations.ts`):

1. The EOA is upgraded via EIP-7702 to MetaMask's stateless DeleGator (`0x63c0…e32b`, the only non-zero entry in `eip7702Guard.ts`'s allowlist).
2. The app signs ERC-7710 delegations built from `getSmartAccountsEnvironment(chainId)`, i.e. MetaMask's `DelegationManager` + caveat enforcers.
3. 1Shot calls `DelegationManager.redeemDelegations` (its `targetAddress`). The manager checks the signature through the account's ERC-1271, runs the enforcers, then calls the account's `executeFromExecutor`.

What our own account would mean:

- **1Shot breaks unless our account copies the DeleGator interface** (ERC-1271 over the delegation EIP-712 hash + `executeFromExecutor`), and 1Shot would still have to accept a delegator they have not seen. Unknown; must be confirmed with 1Shot.
- **7702 allows one implementation per EOA.** Moving users to ours replaces MetaMask's, so every MetaMask-dependent path stops until ours is compatible. We would end up re-implementing the same interface we wanted to drop, and still depend on MetaMask's `DelegationManager`, because that is what 1Shot redeems against.
- **It does not fix chain coverage.** Gas-in-USDC on a chain needs (a) the account + manager contracts deployed there and (b) a relayer serving that chain. A custom account still needs both.
- **Risk:** a bug in a 7702 implementation exposes every upgraded EOA at once. Delegate contracts are a top drainer target (see the guard's own SELFDESTRUCT sniff).

What to do per gap:

| Gap | Fix |
|---|---|
| Framework contracts not on chain X | Deploy MetaMask's open-source, audited Delegation Framework there ourselves (deterministic deployment; the toolkit ships `deployDelegatorEnvironment`). Add the environment override in the mobile kit and the address to `EXPO_PUBLIC_EIP7702_ALLOWLIST`. |
| 1Shot not on chain X | Ask 1Shot to add it, or run a Takumi relayer speaking the same `relayer_*` JSON-RPC against the same `DelegationManager`, registered as a second `GasAbstractionProvider`. No call-site changes. |
| Need a new permission type (agent spend limits, subscriptions) | Write a custom **caveat enforcer**: a small contract, audited in isolation, plugged into the existing framework. |
| ERC-4337 path (Circle Paymaster) | `sendUserOpWithUsdcPaymaster.ts` uses viem's Simple7702 account, a *different* 7702 implementation, so it would overwrite the MetaMask delegation. Check whether the DeleGator (which is ERC-4337 compatible) can be the UserOp sender, so all gas paths share one implementation. |

For Pro on EVM, this also offers a subscription path without an approval: a delegation scoped to a periodic ERC-20 transfer (e.g. 5 USDC per 30 days to the treasury), redeemed by the keeper. Only for wallets on the DeleGator; everyone else uses the Pro Vault.

### 8.6 Accepted chains

`BillingRail` table (DB-backed, like `X402Resource`): `namespace, chain_ref, token, vault_address?, treasury, confirmations, enabled`. Proposed start: Base, Arbitrum, Solana, Sui, Stellar (USDC). Adding a chain = one row + one contract deploy, no agent-api change.

### 8.7 Rail policy (turning rails on without a release)

`PaymentRailPolicy`: `surface (ios | android | web), storefront (ISO country | '*'), rail (iap_apple | iap_google | wallet_pass | wallet_vault), enabled, may_link_out, priority`.

- The client sends `surface` + `storefront` (§8.1). identity-billing resolves the most specific row (country beats `*`) and returns the ordered `upgrade_options` used by the paywall and by `quota_exhausted`.
- `may_link_out` controls whether a store app may show a link to the web checkout. Default `false` for `ios` / `android`.
- Rails: `iap_apple | iap_google | wallet_pass | wallet_vault | nanopay_task`.
- Seed: `ios/* → iap_apple`, `android/* → iap_google`, `web/* → wallet_pass, wallet_vault, nanopay_task`.
- `nanopay_task` must stay disabled for `ios` and `android`: a crypto payment that unlocks a task inside a store app is the same 3.1.1 / Play Billing violation as a crypto subscription. The store-app equivalent is listed in §15.
- Rolling out the wallet rail in a store app later = insert e.g. `ios/US → wallet_pass, may_link_out=true` after counsel sign-off. The mobile already ships the wallet checkout UI, hidden until a policy row enables it.
- Changes are audited (who, when, which counsel ticket).

### 8.8 Fund safety (anti-drain)

Goal: no bug, compromised key, phishing page or LLM can move a subscriber's funds anywhere except the Takumi treasury, in amounts or at times other than what the subscriber signed.

#### 8.8.1 Invariants

Each one is enforced onchain and covered by invariant/fuzz tests (Foundry `invariant_*`, Anchor/Move/Soroban property tests).

| # | Invariant |
|---|---|
| F1 | **Destination.** Pulled funds go only to the treasury, an immutable constant set at deployment (a multisig: Safe on EVM, Squads on Solana, multisig addresses on Sui/Stellar). Escrow withdrawals go only to the subscriber's own address, derived onchain, never from a parameter. No function takes a free `to`. |
| F2 | **Amount.** Each `collect` moves exactly the `price` stored on that subscription. Partial pulls do not exist (exact amount or revert). |
| F3 | **Frequency.** At most one period per `period` of time: `collect` reverts unless `now ≥ paid_through`. Then `paid_through = max(paid_through, now) + period`. **No back-billing:** if the keeper was down for 3 months, the next collect charges one period starting now. |
| F4 | **Cumulative cap.** Over a subscription's life, total pulled ≤ `price × ceil(elapsed / period)` and ≤ the cap the user signed. |
| F5 | **Hard stop.** Every permission expires: Permit2 `expiration` ≤ 13 months, delegation `TimestampEnforcer` ≤ 12 months, escrow holds ≤ 12 periods. Nothing pulls forever, even from an abandoned wallet. |
| F6 | **Token.** Only allowlisted stablecoins (USDC, optionally USDT) per chain. Token fixed per subscription. `collect` checks the treasury balance went up by exactly `price` and reverts otherwise (fee-on-transfer or rebasing tokens cannot slip in). |
| F7a | **Owner-only withdrawal.** Only the depositing owner account can call escrow `withdraw`, and funds go only to it. No signature-based, delegated-by-design or on-behalf-of withdrawal entrypoints (§8.8.3, "Withdrawal authority"). |
| F7 | **User exit without us.** The subscriber can stop all future pulls onchain without our cooperation: revoke the Permit2 allowance, `disableDelegation` on the DelegationManager, `cancel()` on the manager, or `withdraw()` from escrow. **Pausing never blocks withdrawals or cancels.** |
| F8 | **No privileged fund movement.** No admin, owner, keeper or upgrade path can move subscriber funds. |
| F9 | **Immutable code.** No proxy, no `upgradeTo`. Solana program upgrade authority set to `None` after audit; Sui package made immutable (`package::make_immutable`); Soroban contract has no `update_current_contract_wasm` entrypoint. A new version is a new deployment, and moving to it needs a new user signature. |
| F10 | **No oracle.** Prices are in token units (`5_000000` = 5 USDC). Nothing reads an external price. |

Consequence of F1 + F2 + F5: even a logic bug in `SubscriptionManager` can at worst **overcharge into our own treasury, up to the signed cap**, which is refundable. It cannot send funds to an attacker. The remaining risk is the treasury multisig itself (§8.8.4).

#### 8.8.2 Roles

| Role | Can | Cannot |
|---|---|---|
| Subscriber | subscribe, cancel, withdraw escrow, revoke permissions directly onchain | change price, destination, period |
| Admin (multisig, 48 h timelock) | pause **new** subscriptions and `collect`; set the price for **new** subscriptions; add/remove tokens for **new** subscriptions | move funds, change treasury, change existing subscriptions, upgrade code, block withdraw/cancel |
| Keeper (gas-only hot key) | call `collect` (which is permissionless anyway) | anything else: it has no role |
| Treasury | receive funds | pull from anyone |
| Agent / LLM | nothing | subscription tools are **not** in `TOOL_REGISTRY`; subscribing happens only in the billing UI |

#### 8.8.3 Permission scoping per funding source

**Permit2 (EVM default)**

- Signed values: `token = USDC`, `spender = SubscriptionManager`, `amount = price × periods` (default 12, max 12), `expiration ≤ now + 13 months`, `sigDeadline ≤ 30 min`.
- Permit2 caps amount and time. **The destination is enforced only by our contract (F1)**, because Permit2 lets the spender choose `to`. That is why the manager is minimal, immutable and audited.
- The one-time `approve(Permit2, …)` uses the same capped amount, not `type(uint256).max`. Unlimited Permit2 approvals are a known drain vector when users later sign a phishing permit.

**ERC-7710 periodic delegation (mobile, MetaMask DeleGator accounts)**

Caveats on the delegation. All are already deployed MetaMask enforcers, checked in `@metamask/delegation-deployments`:

| Caveat | Pins |
|---|---|
| `RedeemerEnforcer` | only `SubscriptionManager` can redeem |
| `AllowedTargetsEnforcer` | call target = USDC contract |
| `ExactCalldataEnforcer` | calldata = `transfer(treasury, price)`: destination and amount fixed at signature time |
| `ERC20PeriodTransferEnforcer` | ≤ `price` per `period` |
| `TimestampEnforcer` | valid until start + 12 months |
| `LimitedCallsEnforcer` | ≤ 12 redemptions |

Here **destination, amount, frequency and expiry are all enforced by audited code we did not write**, independently of our manager. This is the strongest of the four sources.

**Prepaid escrow (Pro Vault)**

- Escrow account is per subscriber (EVM: mapping inside the manager; Solana: PDA seeded `[b"vault", subscriber]`; Sui: shared `Subscription<USDC>` with `owner`; Stellar: per-subscriber storage key).
- Deposit ≤ 12 periods. Each period's amount is released to the treasury at the start of that period, and only via `collect`.
- `withdraw()` is callable **only by the owner account itself** (see "Withdrawal authority" below) and returns all unreleased whole periods to the owner's own address. Works while paused.

**Withdrawal authority**

`owner` = the account that deposited (for gifts, the payer, not the beneficiary). It is set at deposit and can never change: no `transferOwnership`, no `setOwner`.

| Rule | Onchain check |
|---|---|
| Only the owner can call `withdraw` | EVM: `require(msg.sender == owner)`. Solana: `owner` is a required `Signer` and equals the stored owner. Sui: `ctx.sender() == sub.owner`. Stellar: `owner.require_auth()` against the stored owner. |
| No acting on someone else's behalf | There is **no** `withdrawFor(owner)`, no EIP-712 / ed25519 "withdraw by signature", no permit-style withdraw, no operator or approved-caller list. A relayer, keeper, admin, treasury or any other contract calling `withdraw` reverts. |
| Funds go only to the owner | Destination is the stored `owner` (Solana: the owner's associated token account, derived onchain). No `to` parameter (F1). |
| No partial-owner tricks | One owner per escrow; no shared or multi-owner escrows. |

**Contract wallets are owners too.** The check is "caller **is** the owner", never "caller is an EOA". `tx.origin == msg.sender` and `extcodesize == 0` checks are **forbidden**: EIP-7702 accounts have code, and Safe / MetaMask smart accounts / passkey wallets / Squads vaults are contracts. Banning contracts would lock those subscribers' funds permanently. When the owner is a smart account, its own execution (multisig approval, passkey signature, 7702 execution) is the owner acting.

**Gas paid by someone else is allowed, authority is not.** Who pays the fee never matters, only who authorizes:

| Chain | Sponsored / gasless path | Still owner-only because |
|---|---|---|
| EVM (mobile, 1Shot) | Relayer redeems the owner's delegation; the owner's DeleGator executes `withdraw` | `msg.sender` is the owner's account |
| EVM (ERC-4337) | Bundler submits, paymaster pays | `msg.sender` is the owner's account |
| Solana | Another fee payer | owner must still sign as `Signer` |
| Sui | Sponsored transaction | `ctx.sender()` is the owner; the sponsor only pays gas |
| Stellar | Fee-bump / relayed submission | `require_auth` needs the owner's own auth entry |

**What the contract cannot tell apart, and how we cover it.** If the owner's own account authorizes a third party to act for it (an ERC-7710 delegation, a session key, a Safe module), that call arrives as `msg.sender == owner` and is indistinguishable onchain. This is acceptable because funds still land only at the owner (worst case: an early refund to themselves). It is also blocked on the signing side: `subscriptionGuard` (§8.8.5) refuses any delegation, session key or permission whose target is a Pro Vault, so Takumi wallets never create one.
- **Per-chain TVL cap** (`ESCROW_TVL_CAP_USD`): new deposits rejected above it. This bounds worst-case loss from an undiscovered bug.
- Solana: only classic SPL USDC mint accepted. Token-2022 mints with transfer hooks, permanent delegate or transfer fees are rejected.

**Stellar SEP-41 allowance**

- `approve(subscriber, manager, price × periods, expiration_ledger)`; the expiration ledger gives the hard stop (F5). `collect` calls `transfer_from` to the immutable treasury.

#### 8.8.4 Keys and operations

- Treasury: multisig (≥ 2-of-3, hardware signers), receive-only in practice. Refunds go out from it manually, reviewed, never by an automated pull.
- Admin: separate multisig behind a 48 h timelock. Every change is emitted as an event and alerted.
- Keeper: hot key holding only gas. Compromise = someone calls `collect` early, which F3 makes revert.
- Two independent audits per contract family before mainnet; public bug bounty; invariant tests for F1–F6 in CI.
- Monitoring (identity-billing): alert on any `collect` where amount ≠ stored price, more than one collect per subscription per period, treasury balance delta mismatch, admin/pause events, TVL nearing cap.

#### 8.8.5 Signing-side protection (mobile and web)

- **`subscriptionGuard`** in the mobile signing boundary, modeled on `services/chains/evm/eip7702Guard.ts`:
  - `spender` / `redeemer` / delegate must be on a compiled-in allowlist of `SubscriptionManager` addresses (OTA-extendable, same review flow as the 7702 allowlist).
  - Rejects Permit2 `amount` > 12 × price, `expiration` > 13 months, or an unlimited value.
  - Rejects delegations missing any caveat in the table above.
  - Rejects any delegation, session key or permission whose allowed target is a Pro Vault (owner-only withdrawals must never be delegated).
- The approval sheet text is server-built (`human_summary`): *"Allow Takumi Pro to take 5 USDC once every 30 days, only to Takumi's treasury, for up to 12 months (max 60 USDC). Cancel anytime."*
- Clear signing: publish ERC-7730 descriptors for the manager and the Permit2 payload so hardware wallets and MetaMask show the same plain text.
- Web: the subscribe page shows the same summary before triggering the wallet prompt, and verifies the manager address against the published allowlist.

#### 8.8.6 Edge cases

| # | Scenario | Result |
|---|---|---|
| C1 | Keeper calls `collect` twice in one period (race, retry, two keepers) | Second reverts (`now < paid_through`). |
| C2 | Keeper down for 3 months | One period charged from now (F3). Pro shows expired/grace during the gap. No back-billing. |
| C3 | Subscriber balance too low on due date | `collect` reverts (no partial pull). Retried daily for `PRO_GRACE_DAYS`, then expire. |
| C4 | Subscriber revokes Permit2 / disables delegation / cancels | Next `collect` fails; Pro lasts until `paid_through` (+ grace if it was a failure, not a cancel). |
| C5 | User cancels in the app | Onchain `cancel()` + the app offers to revoke the allowance in the same flow. Pro until `paid_through`. |
| C6 | Mobile wallet's 7702 delegate changes (e.g. Simple7702 for the Circle Paymaster path) | DeleGator code is gone, delegation can't execute, `collect` fails. App detects it and offers to re-subscribe via Permit2. |
| C7 | Price raised | Existing subscriptions keep their stored price. New price needs a new signature. |
| C8 | Same wallet subscribes twice | Manager rejects a second active subscription for the same beneficiary. IAP + wallet overlap → W11. |
| C9 | Payer ≠ beneficiary (gift) | Pulls only from the payer, under the payer's signed terms; beneficiary gets Pro. |
| C10 | Funds on Arbitrum, subscription on Base | `collect` fails on Base. Never cross-chain. App shows which chain the subscription lives on. |
| C11 | USDC blacklists the subscriber or treasury, or the token is paused | `collect` reverts → grace → expire. Escrow withdraw for a blacklisted user is blocked by the issuer, outside our control (documented in terms). |
| C12 | Fee-on-transfer or rebasing token added by mistake | Treasury balance-delta check reverts every collect (F6). |
| C13 | Phishing site asks the user to sign a Permit2 for another spender | `subscriptionGuard` flags any Permit2/delegation to a non-allowlisted spender; capped Permit2 approval limits exposure. |
| C14 | Permit2 signature or delegation replayed | Permit2 nonces; delegation salt + `LimitedCallsEnforcer` + `ExactCalldataEnforcer`. |
| C15 | Someone front-runs `permit()` with the user's signature | Harmless: spender is fixed to the manager. |
| C16 | Admin multisig compromised | Can pause new subs/collects or set prices for new subs; cannot touch funds or existing terms (F8). Users can still withdraw/cancel (F7). |
| C17 | Treasury compromised | Attacker receives future collects at the normal price; no extra pulls possible. Response: pause collects, deploy a new manager with a new treasury, users re-sign. |
| C18 | Keeper key leaked | No impact (permissionless `collect`, F3). |
| C19 | Logic bug in the manager | Worst case: overcharge into the treasury up to the signed cap (F1 + F5), refunded manually. Delegation source is bounded by MetaMask enforcers even then. Escrow bounded by TVL cap. |
| C20 | Reorg after `collect` | Onchain state is consistent; entitlement extension waits for `BillingRail.confirmations`. |
| C21 | Escrow contract paused during an incident | Deposits and collects stop; withdraw and cancel keep working. |
| C22 | Subscriber's key compromised | Attacker can cancel or withdraw escrow to the subscriber's own address (F1). They control that wallet anyway. |
| C23 | Abandoned wallet (lost seed) | Pulls stop by themselves at the expiry (F5). |
| C24 | Agent is prompt-injected ("subscribe me to X") | No subscription or permission tools exist in `TOOL_REGISTRY`; `approve_erc20` / `write_contract` targeting a `SubscriptionManager`, Permit2 or the DelegationManager are blocked by the mobile guard when they come from the agent. |
| C25 | Sui / Stellar package or contract upgrade attempted | Not possible (F9). |
| C26 | Solana PDA account closed and re-created to reset state | Subscription state tracks `paid_through` and nonce; re-init of a closed vault is rejected (Anchor `init` + discriminator check, closed-account guard). |
| C27 | Clock skew (validator timestamp drift) | Periods are measured in days; seconds of drift are irrelevant. Sui uses the `Clock` object, Solana the `Clock` sysvar, Stellar the ledger timestamp. |
| C28 | Admin, keeper, treasury or a relayer calls `withdraw` | Reverts: caller ≠ owner. |
| C29 | Someone submits a signed "withdraw" message for the owner | Not possible: no signature-based withdraw entrypoint exists. |
| C30 | Owner is a Safe / MetaMask smart account / passkey wallet / Squads vault | Withdraws normally through its own execution (caller == owner). |
| C31 | Owner is a 7702-upgraded mobile wallet paying gas in USDC via 1Shot | Works: the owner's account is `msg.sender`; 1Shot only pays gas. |
| C32 | Owner signed a delegation letting another address act for them | Blocked from Takumi wallets by `subscriptionGuard`. If created elsewhere, the call still pays out only to the owner. |
| C33 | Gift subscription (payer A, beneficiary B) | Only A can withdraw, and funds go to A. B has no withdrawal rights. |
| C34 | Owner loses their keys | Unreleased funds stay in escrow; `collect` keeps releasing one period at a time to the treasury while Pro stays active on the wallet, until empty. No recovery path exists, by design: any recovery path would be a path for someone other than the owner. |
| C35 | Owner wants to move the escrow to a new wallet | Not supported: withdraw to the owner, then deposit again from the new wallet. |

### 8.9 Pay per task on web (Circle Gateway Nanopayments)

Web users who are out of free tasks, or whose wallet fails the established-wallet check, can pay for single tasks instead of subscribing. Built on Circle Gateway Nanopayments: x402 payments signed offchain as EIP-3009 authorizations against the user's Gateway balance and settled by Gateway in batches.

**Scope:** web app only (§8.7). EVM and Solana wallets (Gateway's supported chains); Sui and Stellar web users subscribe instead.

#### Setup (once per wallet)

1. The web app checks the wallet's Gateway balance.
2. If it is below `WEB_TASK_PRICE_USDC`, the user deposits USDC into the Gateway Wallet contract: one onchain transaction, prompted by their wallet, using Gateway's `deposit` method (never a plain token transfer to the contract, which loses the funds).
3. The deposit counts once Gateway sees it final (chain-dependent; up to ~20 min on some chains). The web app shows the pending state.

The deposit stays the user's: they can withdraw their Gateway balance at any time through Gateway. Takumi never holds it.

#### Per-task flow

Plugs into reserve → settle (§7.3):

1. **Reserve.** On the first write of a turn, if the session has no free task left and no Pro, agent-api emits `payment_required` (§10) with x402 payment requirements: `amount = WEB_TASK_PRICE_USDC`, `payTo = treasury Gateway address`, short `validBefore` (≤ 1 h), random nonce.
2. **Sign.** The web client asks the wallet to sign the EIP-3009 authorization (one wallet prompt, no gas). The paywall shows server-built text: *"Pay 0.05 USDC from your Gateway balance for this task. Charged only if the task completes."*
3. **Hold.** The client posts it to `POST /chat/payment`. agent-api forwards it to identity-billing, which verifies it with Gateway (signature, balance, amount, payee) **without settling**. agent-api only stores an opaque `payment_ref`; it never holds Circle credentials. The loop resumes and emits `tool_pending` as usual.
4. **Settle** at turn end:
   - Turn classified `completed` (§7.1) → identity-billing submits the authorization to Gateway. `UsageEvent{plan: 'pay_per_task', charged: true}`.
   - Anything else (failed, declined, server fault, session expired) → the authorization is discarded and never submitted; it expires at `validBefore`. No charge.

Free-retry streaks (§7.2) do not apply here: a paid task is charged **only** on completion. The soft cap on uncharged turns (§7.5) still applies, to stop farming the LLM through deliberate failures.

#### Limits

- `WEB_TASK_PRICE_USDC` (default 0.05).
- `PAY_PER_TASK_DAILY_MAX` per wallet (default 50 tasks): stops surprise spend from a stuck client loop.
- One authorization per task. A compound turn ("swap and stake") is one task, so one payment (§7.1).
- Offer Pro when a wallet's pay-per-task spend in 30 days exceeds the monthly Pro price (server-built nudge, not LLM).

#### Fund safety

Mapped onto §8.8.1:

| Invariant | How pay per task meets it |
|---|---|
| F1 destination | `to` in the signed authorization is the treasury's Gateway address, fixed at signing. Gateway pays only that address. |
| F2 amount | `value` in the authorization is exactly the task price. |
| F3/F4 frequency, cap | One authorization per completed task, single-use nonce; `PAY_PER_TASK_DAILY_MAX`. |
| F5 hard stop | `validBefore` ≤ 1 h; an unsubmitted authorization dies by itself. |
| F7 user exit | User can stop by not signing, or withdraw their Gateway balance. |
| F8 no privileged movement | Takumi can only submit an authorization the user signed, for the amount and payee they signed. |

Signing-side check (`subscriptionGuard`, §8.8.5, web build): refuse any EIP-3009 authorization whose `to` is not the published treasury Gateway address or whose `value` differs from the quoted price.

#### Edge cases

| # | Scenario | Result |
|---|---|---|
| N1 | Gateway balance below the price | `payment_required` carries `top_up: true`; the web app offers a deposit. Task waits. |
| N2 | Deposit not final yet | Shown as pending; task can't start until Gateway counts it. |
| N3 | User signs, task fails | Authorization never submitted; expires. No charge. |
| N4 | User signs, then closes the tab before the task finishes | Session TTL ends the turn as `server_fault`/abandoned; authorization discarded. If the write was already sent to the wallet and executed, the turn is `completed` and settles. |
| N5 | identity-billing crashes between "completed" and submitting | Pending settlements are persisted with `payment_ref` and retried until `validBefore`. If it expires first, the task is free (we absorb it). |
| N6 | Gateway rejects at settlement (balance spent elsewhere meanwhile) | Task stays completed; `UsageEvent{charged: false, reason: 'settlement_failed'}`; that wallet must pre-verify balance more strictly next time (verify-then-lock if Gateway supports it). |
| N7 | Same authorization submitted twice | Gateway rejects the reused nonce. |
| N8 | Wallet switches account mid-task | Authorization is bound to the signing address; turn ends with `wallet_not_signed_in` (W6); authorization discarded. |
| N9 | User has Pro and also a Gateway balance | Pro wins; no `payment_required` is ever emitted. |
| N10 | Free quota resets mid-session | Next task uses the free quota first; pay per task only after it runs out. |
| N11 | Sui/Stellar wallet on web | Pay per task not offered; paywall shows Subscribe only. |

---

## 9. Data model

New models (identity-billing writes; agent-api reads, except `UsageEvent`).

```prisma
model Device {
  id                String   @id @default(cuid())
  platform          String   // ios | android  (web uses WebSession, §4.5)
  hwFingerprintHash String   @unique @map("hw_fingerprint_hash")
  devicePublicKey   String   @map("device_public_key")
  trust             String   // attested | returning | untrusted
  timezone          String   @default("Asia/Jakarta")
  tzChangedAt       DateTime? @map("tz_changed_at")
  onboardedAt       DateTime? @map("onboarded_at")
  createdAt         DateTime @default(now()) @map("created_at")
  lastSeenAt        DateTime @map("last_seen_at")
  links             DeviceWallet[]
  @@map("devices")
}

model Wallet {
  id           String   @id @default(cuid())
  walletKey    String   @unique @map("wallet_key") // §5.2
  namespace    String
  accountId    String   @map("account_id")
  chainRef     String?  @map("chain_ref")          // smart accounts only
  kind         String   // eoa | eip7702 | erc1271 | erc6492 | keypair | pda | zklogin | multisig | passkey | g | c
  createdAt    DateTime @default(now()) @map("created_at")
  links        DeviceWallet[]
  entitlements ProEntitlement[]
  @@map("wallets")
}

model DeviceWallet {
  deviceId  String    @map("device_id")
  walletId  String    @map("wallet_id")
  device    Device    @relation(fields: [deviceId], references: [id], onDelete: Cascade)
  wallet    Wallet    @relation(fields: [walletId], references: [id], onDelete: Cascade)
  proofAt   DateTime  @map("proof_at")
  revokedAt DateTime? @map("revoked_at")
  @@id([deviceId, walletId])
  @@index([walletId])
  @@map("device_wallets")
}

model Subscription {
  id            String   @id @default(cuid())
  rail          String   // iap_apple | iap_google | pass | vault
  externalRef   String   @unique @map("external_ref") // originalTransactionId | purchaseToken | tx/object id
  billingToken  String   @unique @map("billing_token")
  status        String   // active | grace | expired | revoked
  paidThrough   DateTime @map("paid_through")
  reboundAt     DateTime? @map("rebound_at")
  createdAt     DateTime @default(now()) @map("created_at")
  entitlement   ProEntitlement?
  @@map("subscriptions")
}

model ProEntitlement {
  subscriptionId String       @id @map("subscription_id")
  subscription   Subscription @relation(fields: [subscriptionId], references: [id], onDelete: Cascade)
  walletId       String       @map("wallet_id")
  wallet         Wallet       @relation(fields: [walletId], references: [id])
  @@index([walletId])
  @@map("pro_entitlements")
}

model UsageEvent {
  id             String   @id @default(cuid())
  deviceId       String   @map("device_id")
  walletId       String   @map("wallet_id")
  subscriptionId String?  @map("subscription_id")
  conversationId String?  @map("conversation_id")
  plan           String   // free | pro | pay_per_task
  outcome        String   // completed | failed | declined | server_fault | read_only | core_only
  charged        Boolean
  day            String   // YYYY-MM-DD in the device timezone
  createdAt      DateTime @default(now()) @map("created_at")
  @@index([deviceId, day])
  @@index([subscriptionId, day])
  @@map("usage_events")
}

model BillingRail { /* §8.6 */ }
model PaymentRailPolicy { /* §8.7 */ }
model WebSession { /* §4.5: id, webcrypto_public_key, created_at, expires_at, revoked_at */ }
model WebSessionWallet { /* §4.5: session_id, wallet_id, proof_at, removed_at */ }
model WalletReputation { /* §4.5: wallet_id, first_activity_at, outgoing_txs, max_usd_balance, established, checked_at */ }
```

Valkey keys: `quota:{device}:{day}`, `reserve:{session}`, `streak:{conversation}:{tool}`, `pro_use:{subscription}:{day}`, `routed:{device}:{day}`, `links:{device}`, `nonce:{nonce}`.

`Conversation.walletAddress` stays; access is now gated by `DeviceWallet` (§5.3).

---

## 10. API and protocol (v1.2)

### identity-billing

| Endpoint | Purpose |
|---|---|
| `POST /auth/device/register` | §4.1 |
| `POST /auth/token/refresh` | §4.2, includes wallet re-proofs |
| `POST /auth/wallet/challenge`, `POST /auth/wallet/verify` | §5.1 |
| `DELETE /auth/wallet/link` | wallet removed from device |
| `GET /billing/status` | plan, Pro wallets on this device, remaining, resets_at |
| `POST /billing/iap/intent`, `POST /billing/iap/verify` | §8.2 |
| `POST /billing/webhooks/apple`, `POST /billing/webhooks/google` | store notifications |
| `POST /billing/pass/quote` | x402 / transfer reference for a pass |
| `POST /billing/pro/rebind` | §6.4 move Pro |
| `GET /billing/devices` | devices where my Pro wallet is active (spread visibility) |

### agent-api SSE additions

| Event | Payload | When |
|---|---|---|
| `entitlement` | `{plan, remaining, limit, resets_at, pro_wallet?}` | First frame of every stream |
| `quota_exhausted` | `{reason: 'daily_limit' \| 'soft_cap' \| 'fair_use' \| 'untrusted_device' \| 'wallet_not_established', resets_at, upgrade_options}` | Write blocked |
| `payment_required` | `{payment_ref, x402_requirements, price_usdc, top_up: boolean, summary}` | Web only: first write of a pay-per-task turn (§8.9) |

New agent-api endpoint: `POST /chat/payment {session_id, payment_ref, payment_payload}` → 204, or 402 if Gateway verification fails. Same auth as `/chat/respond`.
| `onboarding` | `{suggestions: [{label, prompt, cost: 'free' \| 'task'}]}` | First stream for a device with no `onboarded_at` |
| `done` (extended) | adds `usage: {charged, remaining}` | Turn end |

Write tool `meta` adds `quota_cost` (0/1) and `remaining_after`. The approval sheet renders "Uses 1 of your 2 free tasks today" from server-built text, never from the LLM.

New 401 codes: `device_not_registered`, `device_signature_invalid`, `wallet_not_signed_in`, `wallet_kind_unsupported`.

---

## 11. Edge cases

### Devices and wallets (free tier)

| # | Scenario | Result |
|---|---|---|
| D1 | One device, many wallets, switching mid-day | One quota of 3 for the device. |
| D2 | Same wallet on phones A and B | Each phone has its own 3. Task charged to the phone that ran it. History follows the wallet, quota does not. |
| D3 | A has W1, B has W2, nothing shared | 3 + 3. Accepted (§4.4). |
| D4 | Mid-day, B's wallet imported into A (A used 2, B used 1) | A: 1 left, B: 2 left. Nothing moves. |
| D5 | Conversation started on B, continued on A | Continues; next task charged to A. |
| D6 | Failures spread across phones (A, B, A) | Streak is per conversation+tool, so the 3rd failure charges A. |
| D7 | Same wallet runs tasks on A and B at the same time | Separate per-device atomic counters. |
| D8 | Two sessions on one device at once | One atomic counter; the one over the limit gets `quota_exhausted`. |
| D9 | Wallet removed during a running task | Write already sent to the phone: finishes and is charged. Not yet sent: next step fails `wallet_not_signed_in`, reservation released. |
| D10 | Wallet removed everywhere, re-imported later | History returns after sign-in. Quota unaffected. |
| D11 | Family shares a seed, each on own phone | Each phone own quota. They see each other's agent history (history is per wallet). Shown in UI copy. |
| D12 | App reinstalled | Keychain UUID (iOS) / `ANDROID_ID` (Android) match → same device and counters. |
| D13 | Factory reset, wiped Keychain, resold phone | `returning`: 0 today, 3/day from the next reset. |
| D14 | Emulator / rooted / failed attestation | `untrusted`: reads and onboarding only. Pro works. |
| D15 | Token copied to another device | Fails device-key signature check. |
| D16 | Timezone changed to reset early | Applied after the next reset, max once per 7 days. |
| D17 | Turn crosses midnight | Charged to the day of the reservation. |
| D18 | Device offline when wallet deleted | Link expires at the next missed re-proof (≤24 h for software keys). |

### Pro

| # | Scenario | Result |
|---|---|---|
| P1 | Device has a Pro wallet + 4 other wallets | All 5 run as Pro. |
| P2 | Pro wallet removed mid-turn | Turn finishes as Pro (plan captured at reservation). Next turn: Free, `3 − free tasks charged today`. |
| P3 | Pro wallet added after free quota ran out | Pro immediately, next turn. |
| P4 | Pro wallet on 30 devices | All Pro. Fair-use cap shared across them; spread alert to owner (§6.4). |
| P5 | Pro wallet seed leaked or posted publicly | Fair-use cap bounds cost; owner rebinds Pro to another wallet, old devices drop to Free. |
| P6 | Watch-only copy of a Pro address | Cannot sign in, so no Pro. |
| P7 | Pro wallet is an EVM smart account deployed only on Base | Wallet key includes chain. Device is Pro regardless of the active chain the user is on. |
| P8 | Two Pro wallets on one device | Pro; fair use counted against one deterministic subscription. App warns "You have two active subscriptions." |
| P9 | IAP bought for wallet W on iPhone; Android phone also has W | Android is Pro (Pro is on W). |
| P10 | Restore purchases on an iPad without W | Not Pro; app prompts to add W. |
| P11 | Pro wallet removed from all devices, subscription still running | Still billed by the store; app shows "Pro wallet not on this device" with a rebind option. |
| P12 | Renewal fails (card declined / vault `Insufficient`) | Grace period (Apple/Google grace or `PRO_GRACE_DAYS`), then Free. |
| P13 | Refund / chargeback / Apple revoke | Revoked immediately on webhook. |
| P14 | Subscribed on the web with crypto, using iOS | Pro honored (3.1.3(b)); iOS app never shows a crypto checkout. |
| P15 | Paid from wallet A for beneficiary wallet B | `subscribe(beneficiary)`; Pro lands on B once B signs in. |
| P16 | Onchain payment reorged after grant | Grant waits for `BillingRail.confirmations`; if granted optimistically, revoke on reorg. |
| P17 | Price change | Existing subscriptions keep their stored price until cancelled. |
| P18 | Pro wallet on a rooted device | Pro works; attestation only gates the free tier. |

### Sign-in

| # | Scenario | Result |
|---|---|---|
| S1 | Replayed signature | Nonce single-use, bound to device, 5 min TTL. |
| S2 | Seed with 4 namespaces | Four links, signed silently in one batch. |
| S3 | Hardware wallet | One prompt per device, re-prompt every 30 days. |
| S4 | Stellar account re-keyed (master weight 0) | SEP-10 verifies against current signers; master-only signature rejected. |
| S5 | EVM smart account owner changed onchain | Next re-proof (≤7 days) fails ERC-1271 → link revoked. |
| S6 | zkLogin JWK rotated | Verified against the epoch's JWK set at sign-in; re-proof follows the 7-day rule. |
| S7 | Unsupported kind in v1 (Solana PDA, `C…`) | `wallet_kind_unsupported`; the agent says so plainly. |

### Web and rails

| # | Scenario | Result |
|---|---|---|
| W1 | Brand-new wallet connects on web | Fails the established-wallet check: onboarding, reads, subscribe page. Tasks blocked with `quota_exhausted{reason: 'wallet_not_established'}`. |
| W2 | 5 established wallets connected in one browser | Session counter caps it at 3 per day total. |
| W3 | Same 5 wallets, each in its own incognito window | Each wallet's own counter: 3 each. Accepted cost: needs 5 aged, funded wallets. |
| W4 | Wallet W used on phone A and on web the same day | Separate: A's device counter and W's web counter. |
| W5 | Pro wallet used in 10 browser sessions | All Pro; fair-use cap and spread alert apply. |
| W6 | User switches account in MetaMask mid-conversation | The old wallet leaves the session. The new account must sign in before the next tool call; a pending `tool_pending` for the old wallet is rejected with `wallet_not_signed_in`. |
| W7 | Session has a Pro wallet, user disconnects it | Next turn the session falls back to each remaining wallet's free web limit. A turn already running finishes as Pro (§11 P2). |
| W8 | Hardware wallet via MetaMask on web | Works; each sign-in and write prompts on the device. |
| W9 | User subscribes with a wallet on web, then opens the iOS app | Pro honored. The iOS app shows status only; no link to the web, no price. |
| W10 | Wallet rail later enabled for `ios/US` | US storefront users see both IAP and wallet options; other storefronts unchanged. |
| W11 | User has both an IAP and a wallet subscription on the same wallet | Both rows stay; the device is Pro either way. App suggests cancelling one; no automatic refunds. |

---

## 12. Security and abuse

- No user-chosen identifier is trusted: device from attested key, wallet from signature.
- agent-api holds no private key, store credential or RPC URL. identity-billing holds: token signing key, Apple/Google credentials, read-only RPC URLs, keeper gas key (no custody).
- Vault contracts: `collect` can only pay the immutable treasury, at most `price` per period. Audit before mainnet.
- Logs follow `protocol_v1.1.md §14 Guard F`: no signatures, nonces, tokens or receipts in logs.
- Rate limits on `/auth/*` per IP and per device.

---

## 13. Agent onboarding

There is none today. Proposed:

1. **First-run detection:** device with no `onboarded_at` gets an onboarding note in the per-turn brief. It goes LAST in `composeAgentSystem` so the cached prompt prefix stays identical.
2. **Skill `src/skills/agent-onboarding/`** (`SKILL.md` + `cases.json`), per the repo rule to add skills instead of system-prompt rules. Content:
   - what the agent can do here, from `owned_namespaces` and `points_authenticated`;
   - nothing moves without the user's approval;
   - plan facts from the `entitlement` frame: "3 tasks a day, checking balances is free" or "Pro: unlimited".
3. **Starter chips** via the `onboarding` event: one free read ("What's in my wallet?"), one easy write ("Send 1 USDC to…") to show the approval flow, one domain-specific (points or DeFi depending on wallet state).
4. **Free by construction:** Core-only answers and reads are never charged.
5. **Plan moments, server-authored:** "last free task" note on the approval sheet; paywall on `quota_exhausted`. iOS paywall offers IAP only.
6. **Sign-in is invisible** for software wallets: links are created on import/unlock, before the user opens the agent.
7. **Evals:** first-run vs returning "what can you do"; quota exhausted then "send 5 USDC"; Pro wallet removed mid-conversation; untrusted device asks for a write.

---

## 14. Rollout

| Phase | Ships | Gate |
|---|---|---|
| 0 | identity-billing service, device registration, wallet sign-in (v1 kinds), `DeviceAuthGuard` in agent-api in **report-only** mode | Mobile sends device tokens on ≥95% of requests |
| 1 | Guard enforced (closes the history hole). Onboarding skill + chips | — |
| 2 | Metering in **shadow** mode: classify + `UsageEvent`, no blocking | One week; review failure/retry rates and classification errors |
| 3 | Free-tier enforcement, `quota_exhausted`, IAP (Expo) | Legal sign-off per storefront (§8.1) |
| 4 | Web checkout with prepaid passes (x402 on EVM/Solana, transfer+indexer on Sui/Stellar) | — |
| 5 | Pro Vault contracts (audited), keeper, allowance modes | Audit report |
| 6 | v2 sign-in kinds: Solana PDA wallets, Sui zkLogin, Stellar `C…` (SEP-45) | SEP-45 out of draft or pinned version |
| 7 | Web app: wallet sessions, established-wallet check, wallet-subscription paywall | Web executor protocol implemented; ERC-1271/6492 verifiers live |
| 8 | Web pay per task (Gateway Nanopayments) | Phase 7 live; treasury Gateway withdrawal tested with the treasury account type |
| — | Wallet rail inside store apps, per storefront | `PaymentRailPolicy` row + counsel sign-off; no release |

---

## 15. Future improvements (out of scope for this spec)

Each is a separate piece of work with its own spec or session.

| Item | What it adds | Notes |
|---|---|---|
| **Circle Gateway unified balance for Pro passes** | Buy passes from USDC on any Gateway-supported chain; removes C10 (funds on another chain) for passes | Separate session (Arc App Kit / unified balance). Does not replace pull-based auto-renew (every Gateway spend needs a fresh signature). That work also answers two Gateway questions this spec defers: whether the treasury account type (e.g. a Safe via ERC-1271) can withdraw its Gateway balance, and whether Gateway can lock funds at verification to close N6. |
| **Task packs in store apps** | Pay-per-task equivalent for iOS/Android: consumable IAP packs (e.g. 10 tasks) + a `TaskCredit` balance per wallet. Credits bought on web usable in-app under 3.1.3(b) if the same packs exist as IAP. | App must not mention the web purchase. |
| **Circle Smart Contract Platform event monitoring** | Webhooks + event history for EVM `SubscriptionManager` events, replacing the EVM part of the indexer | Webhooks are triggers only; grant after onchain confirmation. Confirm monitoring of contracts deployed outside SCP. |
| **Circle Compliance Engine** | Address screening at subscribe, Pro sign-in and before treasury refunds | Access is limited to eligible customers; apply early. |
| **CCTP treasury consolidation** | Move revenue from per-chain treasuries to one chain | Run by the treasury multisig only (F8). |
| **Nanopayments in store apps** | Pay per task inside iOS/Android | Only if a storefront's rules come to allow it; a `PaymentRailPolicy` row + counsel sign-off. |
| **Transaction service fee** | Small fee inside agent-executed transactions, as wallet swap fees work | Review gray area; counsel first. |
| **USYC for idle treasury** | Yield on treasury USDC | Institutional eligibility requirements. |

---

## 16. Open questions

1. Pro price and pass bundles (1/3/12 months) and the IAP price tiers that match. `WEB_TASK_PRICE_USDC` and `PAY_PER_TASK_DAILY_MAX`.
2. `PRO_FAIR_USE_TASKS_PER_DAY` (200?) and `PRO_DEVICE_ALERT` (10?).
3. Should a day-one bonus exist (e.g. 5 tasks on a device's first day)?
4. Is losing day one on a resold phone (D13) acceptable?
5. Which storefronts get an in-app crypto option at launch, if any (legal).
6. Starting chains for `BillingRail`.

---

## 17. References

- Circle Gateway Nanopayments: https://developers.circle.com/gateway/nanopayments
- Nanopayments batched settlement: https://developers.circle.com/gateway/nanopayments/concepts/batched-settlement
- Nanopayments and x402: https://developers.circle.com/gateway/nanopayments/concepts/x402

- App Store Review Guidelines 3.1.1 / 3.1.3(b): https://developer.apple.com/app-store/review/guidelines/
- MetaMask Smart Accounts Kit supported networks: https://docs.metamask.io/smart-accounts-kit/get-started/supported-networks
- MetaMask delegator environment (deploying to a new chain): https://docs.metamask.io/delegation-toolkit/concepts/environment
- x402 network and token support: https://docs.x402.org/core-concepts/network-and-token-support
- CDP x402 network support: https://docs.cdp.coinbase.com/x402/network-support
- Stellar SEP-45: https://developers.stellar.org/docs/platforms/anchor-platform/sep-guide/sep45
- EIP-4361 (SIWE), ERC-1271, ERC-6492, EIP-7702, ERC-7715.
