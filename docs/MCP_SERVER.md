# RouteDock MCP Server

## Overview

The `@routedock/mcp-server` package implements a Model Context Protocol (MCP) server that exposes RouteDock's Stellar payment functionality as standardized tools for LLM agents. This addresses the core thesis that base payment infrastructure should be built for machines, not humans.

## Problem Solved

Previously, every LLM agent wanting to make Stellar payments had to:
- Implement the full RouteDock SDK
- Understand x402, MPP charge, and MPP session protocols
- Handle manifest discovery and validation
- Manage wallet keys and signing
- Implement dispute resolution for sessions

With the MCP server, agents simply connect to a local MCP server and use standardized tools without any payment-specific implementation.

## Architecture

```
┌─────────────┐
│ LLM Agent   │
└──────┬──────┘
       │ MCP Protocol
       ▼
┌──────────────────────┐
│ @routedock/mcp-server│
└──────┬───────────────┘
       │
       ▼
┌──────────────────────┐
│ @routedock/routedock │
│       SDK            │
└──────┬───────────────┘
       │
       ▼
┌──────────────────────┐
│  Stellar Network     │
└──────────────────────┘
```

## Available Tools

### 1. pay_for_data(url, max_amount, preferred_mode, method, headers, body)

Pay for a single data request from a RouteDock provider. Automatically selects the best payment mode based on the provider's manifest.

Optional `method` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`), `headers` (a name-to-string map) and `body` (a string of at most 64 KiB) are forwarded as the SDK's `options.request`, so providers with POST endpoints can be paid. Calls that include `Authorization` or any `x-payment*` header are rejected (those are set by RouteDock), as is a `body` with `GET`. Use `quote_provider` first to pick `max_amount`.

**Use case:** One-off API calls, price feeds, single data queries

**Returns:** Payment result with mode, amount, transaction hash, and response data

### 2. open_session(url, max_rate, initial_deposit)

Open a sustained MPP session for streaming data. Uses off-chain vouchers for low-cost repeated access.

**Use case:** Streaming orderbooks, real-time data feeds, sustained access

`max_rate` is required and must be a positive USDC amount as a decimal string with at most 7 decimal
places (e.g. `"0.01"`). Call `quote_provider` first to see the provider's advertised per-voucher rate.
If the manifest rate for the session mode is above `max_rate`, the call fails without opening a
channel or signing a voucher.

`url` is the provider's streaming endpoint, e.g. `https://api-b.routedock.xyz/stream/orderbook`. Vouchers
and the closing `DELETE` go to this exact URL. A bare origin (`https://api-b.routedock.xyz`) is resolved
from the provider's `/.well-known/routedock.json`: `endpoints.stream` is used, or the only endpoint if
there is just one. It must be `GET` and on the same origin; otherwise the call fails without opening a
session and lists the manifest's endpoints.

**Returns:** `channel_id`, `rate` (the per-voucher price in USDC), open transaction hash and `endpoint_url` — pass `channel_id` to `stream_session` and `close_session`

### 3. stream_session(channel_id, max_messages)

Pull the next batch of streamed responses from a session opened with `open_session`.
`max_messages` must be an integer from 1 to 50 (default 1).

**Use case:** Consuming a streaming session's data after opening it

**Returns:** The pulled messages plus `rate` (per-voucher price), `spent_this_call` (amount spent by
this call), `total_spent` (the session's cumulative spend) and `stats`. If a voucher fails mid-batch,
the call returns `isError: true` with the already-paid messages and the same cost fields, so the
caller can see what it was charged for in that call.

### 4. close_session(channel_id)

Close a session opened with `open_session`, settling the channel on-chain with the highest signed voucher.

**Use case:** Releasing a session's locked collateral when done streaming

**Returns:** Close transaction hash, total amount paid, and vouchers issued

### 5. check_balance(asset_code, asset_issuer)

Check the Stellar wallet balance for the configured account.

An asset code does not identify an asset — anyone can issue one called `USDC`. So with `asset_issuer`
omitted, `USDC` is matched to the canonical Circle issuer for the server's network (the same
`USDC_ISSUERS` table the SDK's trustline preflight uses) and same-coded assets from other issuers are
ignored. Any other code held from more than one issuer is reported as `ambiguous: true` with every
`{ issuer, balance }` pair, and the answer says to pass `asset_issuer` to narrow it down.

**Use case:** Verify sufficient funds before payments, monitor account status

**Returns:** Balance information for the specified asset, with the `issuer` the balance belongs to (and a
`note` when the issuer was defaulted)

### 6. list_providers(tags, network, limit)

List available RouteDock providers from the registry, filterable by capability tags (array overlap) and network.

`network` defaults to the network the server itself is configured with (`STELLAR_NETWORK`), so a testnet
server does not surface mainnet providers the agent cannot pay. `limit` is an integer from 1 to 50
(default 50), and rows are ordered verified-first (the flag is set only by an operator, never by a provider registering itself), then most recently seen.

**Use case:** Discover providers by capability, find services for specific needs

**Returns:** `count`, the `network` and `limit` the query used, a `truncated` flag (true when the row cap
was reached, so more providers may exist), optional `registry` health (`{ supabase, onchain, degraded }`), and each provider's `name`, `description`, `base_url`, `modes`,
`tags`, `verified`, and the assets it accepts — `assets` from the provider manifest plus `asset` for its
primary one. The registry's full `manifest` JSONB is never returned.

### 7. quote_provider(url)

Get a provider's price without paying. Backed by the SDK's `client.preflight(url)`, which only fetches the provider's manifest: it never pays and never opens a session.

**Use case:** Choose a `max_amount` for `pay_for_data` or a `max_rate` for `open_session`, or check `min_deposit` before `open_session`, instead of guessing

**Returns:** `modes`, `costs` (one entry per mode: `amount`, `per` — `request` or `voucher` — `asset`, and `min_deposit` for session modes) and `compliance` (`deprecated_modes`, `endpoint_deprecated`, and `sunset_at` / `endpoint_sunset_at` when set)

### 8. get_spend_status()

Show how much of the server's daily spend cap (`ROUTEDOCK_DAILY_CAP`) has been used. Backed by `RouteDockClient.getSpendStatus()`.

**Use case:** Plan a series of paid calls without discovering the cap when one of them fails

**Returns:** `asset`, `daily`, `spentToday`, `remainingToday`, `day` (UTC), optional `registry` health (`{ supabase, onchain, degraded }`) when a provider registry is configured, and, when per-endpoint caps are configured, `endpoints` as `{ cap, spent }` per origin. Spend counts as soon as a payment is reserved, so a payment in flight is included and a failed one is not. `daily` and `remainingToday` are `null` when no cap is configured.

### Tool annotations

Every tool carries MCP `annotations` so hosts can decide what to auto-approve:

| Tool | Annotations |
|------|-------------|
| `check_balance`, `list_providers`, `quote_provider`, `get_spend_status` | `readOnlyHint: true` |
| `pay_for_data`, `open_session`, `stream_session`, `close_session` | `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: true` |

## Quick Start

### Installation

```bash
cd packages/mcp-server
pnpm install
pnpm build
```

### Claude Desktop Configuration

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "routedock": {
      "command": "node",
      "args": ["/absolute/path/to/packages/mcp-server/dist/index.js"],
      "env": {
        "STELLAR_SECRET": "S...",
        "STELLAR_NETWORK": "testnet",
        "ROUTEDOCK_DAILY_CAP": "10",
        "COMMITMENT_SECRET": "S...",
        "SUPABASE_URL": "https://...",
        "SUPABASE_KEY": "..."
      }
    }
  }
}
```

### Example Usage

Once configured, ask Claude:

> "Check my Stellar balance"
> "List providers that offer price data"
> "Pay for data from https://api-a.routedock.xyz/price with a max of 0.01 USDC"
> "Open a session with https://api-b.routedock.xyz/stream/orderbook for streaming orderbook data"

## Implementation Details

### Tool Schema

Each tool follows the MCP tool schema with:
- `name`: Tool identifier
- `description`: Human-readable description for the LLM
- `inputSchema`: JSON Schema for parameters

### Error Handling

All tools return structured error responses:
```json
{
  "success": false,
  "error": "Error message"
}
```

### Environment Variables

- `STELLAR_SECRET`: Required - Wallet secret key (can also be provided via `ROUTEDOCK_WALLET_SECRET`).
- `STELLAR_NETWORK`: Optional - Stellar network to use. Allowed values:
  - `"testnet"` (default)
  - `"mainnet"`
  - `"pubnet"` or `"public"` (accepted as aliases for `"mainnet"` with a warning)
  Any other value will cause the server to exit immediately with an error naming the allowed values.
- `ROUTEDOCK_DAILY_CAP`: Required - Maximum daily spend in USDC to prevent unbounded spending (e.g. `"10"`).
- `COMMITMENT_SECRET`: Optional - Wallet secret for opening payment channels in session mode.
- `ROUTEDOCK_VAULT_CONTRACT`: Optional (AgentVault custody) - AgentVault contract address (`C...` strkey) that pays for `pay_for_data` and enforces the vault's on-chain daily, per-payee and lifetime caps, allowlist, expiry and freeze. Must be set together with `ROUTEDOCK_AGENT_SECRET`.
- `ROUTEDOCK_AGENT_SECRET`: Optional (AgentVault custody) - Agent secret key (`S...`) registered on the vault as `agent_pk`; it signs the vault's `__check_auth`. Must be set together with `ROUTEDOCK_VAULT_CONTRACT`. In this mode `STELLAR_SECRET` is still required, but the wallet only pays transaction fees — the vault contract is the payer. `open_session` and `stream_session` return a tool error in vault custody because session vouchers are signed by a wallet key; use `pay_for_data`.
- `ROUTEDOCK_REGISTRY_ACCOUNTS`: Optional - Comma-separated Stellar public keys of accounts that registered providers on-chain (`routedock_endpoint` data entry). `list_providers` merges them with Supabase, so it works with only this set. For verified listed providers, `pay_for_data` and `open_session` bind the payment to the registered payee and reject a manifest not signed by it; if the configured registry errors or times out without finding a verified listing, payments fail closed unless `ROUTEDOCK_REGISTRY_FAIL_OPEN=true`.
- `ROUTEDOCK_REGISTRY_FAIL_OPEN`: Optional - Set to `"true"` to allow unbound payments in `pay_for_data` and `open_session` when a configured registry source is unavailable (errors or times out). Defaults to `"false"` (fail closed).
- `SUPABASE_URL`: Optional - Supabase project URL for the provider registry.
- `SUPABASE_KEY`: Optional - Supabase anon key for the provider registry (use anon key, not service-role key).
- `ROUTEDOCK_SPEND_STORE_PATH`: Optional - Custom path for the spend tracking file (defaults to `<home>/.routedock/spend.json`). A leading `~` is expanded to the home directory and the path is resolved to an absolute one, so it does not depend on the working directory the server was started from (`.env` files do not expand `~` themselves). The file keeps a separate daily total per network, wallet and asset, so sharing it with the example agent (testnet) does not mix their caps.
- `ROUTEDOCK_ENV_FILE`: Optional - Path to an external `.env` file to load secrets from.

### Security

- All secrets are stored locally in environment variables
- MCP server runs locally on stdio (no network exposure)
- Secrets are never transmitted to external services
- Wallet operations use the existing RouteDock SDK security model

## Testing with Live Providers

The MCP server works with the live RouteDock testnet providers:

- **Provider A**: https://api-a.routedock.xyz
  - Modes: x402, mpp-charge
  - Endpoint: /price
  - Use case: Single price requests

- **Provider B**: https://api-b.routedock.xyz
  - Modes: mpp-session
  - Endpoint: /stream/orderbook
  - Use case: Streaming orderbook data

## Future Enhancements

Potential additions to the MCP server:

1. **Dispute resolution tools**: Expose refund and settlement operations
2. **Transaction history tool**: Query past payments and sessions
3. **Provider manifest tool**: Direct manifest inspection
4. **Multi-wallet support**: Switch between multiple configured wallets

## Comparison: Before vs After

### Before (SDK Implementation)

```typescript
import { RouteDockClient } from '@routedock/routedock'

const client = new RouteDockClient({
  wallet: secretKey,
  network: 'testnet',
  commitmentSecret: commitmentKey
})

const result = await client.pay(url, { preferredMode: 'x402' })
// Handle errors, parse results, manage state...
```

### After (MCP Server)

```
User: "Pay for data from https://api-a.routedock.xyz/price"

Claude: (calls pay_for_data tool automatically)
Result: Payment successful, mode: x402, amount: 0.001 USDC
```

## Impact

The MCP server dramatically lowers the barrier for LLM agents to use Stellar payments:

- **Zero SDK integration**: Agents don't need to implement payment logic
- **Standardized interface**: Works with any MCP-compatible LLM client
- **Security by default**: Local execution, no secret exposure
- **Discovery built-in**: Provider registry integration
- **Mode selection automatic**: Best payment mode chosen automatically

This aligns with the RouteDock thesis: payment infrastructure should be invisible to agents, letting them focus on their core logic while payments happen seamlessly in the background.
