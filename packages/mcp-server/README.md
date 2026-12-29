# @routedock/mcp-server

Model Context Protocol (MCP) server for RouteDock Stellar payments. Exposes RouteDock's payment functionality as standardized tools that LLM agents can use directly.

## Requirements

Node.js **22 or newer**, matching the supported runtime of all RouteDock npm packages.

## Overview

This MCP server implements the thesis that base payment infrastructure should be built for machines, not humans. Instead of requiring every LLM agent to implement the full RouteDock SDK, agents can simply connect to this MCP server and use standardized tools:

- `pay_for_data(url, max_amount)` - Pay for a single data request (optional `method`, `headers`, `body` for POST providers)
- `open_session(url)` - Open a sustained MPP session for streaming
- `stream_session(channel_id)` - Pull streamed data from an open session
- `close_session(channel_id)` - Settle and close an open session
- `check_balance()` - Check wallet balance
- `list_providers(tags)` - Discover available providers
- `quote_provider(url)` - Get a provider's price per mode without paying
- `get_spend_status()` - Show today's spend and the remaining daily cap

## Installation

```bash
npm install -g @routedock/mcp-server
```

Or build from source:

```bash
cd packages/mcp-server
pnpm install
pnpm build
```

## Configuration

For security, it is highly recommended to store your secrets in an external `.env` file rather than inline in the Claude Desktop configuration.

Create a `.env` file (e.g., `~/.routedock/.env`):

```bash
# Required
STELLAR_SECRET="SDU5..."  # Use a dedicated low-balance testnet key for safety
STELLAR_NETWORK="testnet"  # "testnet" (default) or "mainnet" (aliases: "pubnet", "public")
ROUTEDOCK_DAILY_CAP="1.00" # Required: Maximum daily spend in USDC

# Optional (for session mode)
COMMITMENT_SECRET="S..."  # Ed25519 secret for channel commitments

# Optional (AgentVault custody). Set both together; otherwise payments use the wallet key.
# The vault contract pays and enforces its on-chain spend policies, while the agent key
# signs the vault's __check_auth. STELLAR_SECRET is still required: in this mode the
# wallet only pays transaction fees. Session tools (open_session, stream_session) are
# not available in vault custody.
ROUTEDOCK_VAULT_CONTRACT="C..."  # AgentVault contract address (C... strkey)
ROUTEDOCK_AGENT_SECRET="S..."    # Agent key registered on the vault

# Optional (for provider registry). Configure Supabase, on-chain accounts, or both.
ROUTEDOCK_REGISTRY_ACCOUNTS="G...,G..."  # Stellar accounts that registered providers on-chain
SUPABASE_URL="https://..."
# Note: Use the anon key (anon + public_read_providers RLS is sufficient). Do NOT use the service-role key.
SUPABASE_KEY="..."
# Optional: allow unbound payments if the configured registry errors or times out (default: false / fail closed)
ROUTEDOCK_REGISTRY_FAIL_OPEN="false"
```

## Available Tools

### pay_for_data

Pay for a single data request from a RouteDock provider. Automatically selects the best payment mode.

**Parameters:**
- `url` (required): Full URL of the provider endpoint
- `max_amount` (required): Maximum USDC amount to pay, as a decimal string such as `"0.01"`: a positive
  number with at most 7 decimal places and no currency symbol. Anything else (missing, `"$0.01"`, `"0"`,
  a JSON number) is rejected before the provider is contacted.
- `preferred_mode` (optional): Preferred payment mode (`x402`, `mpp-charge`, `mpp-session`)
- `method` (optional): HTTP method for the paid request, one of `GET` (default), `POST`, `PUT`, `PATCH`, `DELETE`
- `headers` (optional): Extra request headers as a name-to-string map. `Authorization` and `x-payment*`
  headers are rejected, because RouteDock sets the payment headers itself.
- `body` (optional): Request body string, at most 64 KiB. Requires a method other than `GET`.
- `expected_payee` (optional): Trusted Stellar payee (`G...`). Pass the `expected_payee` returned by
  `list_providers` for a verified provider to bind this call to that account, including cached manifests.

**Returns:** Payment result with mode, amount, transaction hash, and response data

### open_session

Open a sustained MPP session for streaming data. Requires `COMMITMENT_SECRET`. RouteDock channels
are pre-deployed and funded out-of-band before the agent runs, so `initial_deposit` is a safety
check against the provider's `min_deposit`, not a fund transfer. Pass the returned `channel_id` to
`stream_session` and `close_session` — the channel's collateral cannot be settled otherwise.

**Parameters:**
- `url` (required): The provider's streaming endpoint, e.g. `https://api-b.routedock.xyz/stream/orderbook`.
  Vouchers and the closing `DELETE` are sent to this exact URL. A bare origin such as
  `https://api-b.routedock.xyz` is also accepted: the server reads the provider's
  `/.well-known/routedock.json` and uses `endpoints.stream`, or the only endpoint if there is just one.
  The endpoint must be `GET` and on the same origin. If none qualifies, the call fails without opening
  a session and lists the manifest's endpoints so you can retry with a full URL.
- `initial_deposit` (optional): Amount in USDC you intend the channel to be funded with
- `expected_payee` (optional): Trusted Stellar payee (`G...`), as returned for verified records by
  `list_providers`. A mismatched manifest is rejected before the SDK opens the session or signs a voucher.

**Returns:** `channel_id`, open transaction hash, and `endpoint_url` (the URL the session streams from)

### stream_session

Pull the next batch of streamed responses from a session opened with `open_session`. Each message
sends a voucher and waits for the provider's response.

**Parameters:**
- `channel_id` (required): The `channel_id` returned by `open_session`
- `max_messages` (optional): Maximum number of messages to pull in this call (1 to 50, default 1)

**Returns:** The pulled messages. If a voucher fails partway through the batch (local spend cap
reached, provider 4xx/5xx), the call still returns `isError: true` with the messages that were
already paid for, plus `count` and `stats`, instead of discarding the batch.

### close_session

Close a session opened with `open_session`, settling the channel on-chain with the highest signed
voucher. Required to release the session's locked collateral.

**Parameters:**
- `channel_id` (required): The `channel_id` returned by `open_session`

**Returns:** Close transaction hash, total amount paid, and vouchers issued

### check_balance

Check the Stellar wallet balance for the configured account.

**Parameters:**
- `asset_code` (optional): Asset code to check (e.g., "USDC")
- `asset_issuer` (optional): Asset issuer address for non-native assets

**Returns:** Balance information for the specified asset, with the issuer that balance belongs to.

Asset codes are not unique — anyone can issue an asset named `USDC`. Without `asset_issuer`, `USDC` is
matched to the canonical Circle issuer for the configured network and lookalikes are ignored. Any other
code held from several issuers comes back as `ambiguous: true` with every issuer and balance listed, so the
caller can pass `asset_issuer` instead of trusting whichever entry happened to come first.

### list_providers

List available RouteDock providers from the registry. Supabase (`SUPABASE_URL` / `SUPABASE_KEY`) and the
on-chain registry (`ROUTEDOCK_REGISTRY_ACCOUNTS`, a comma-separated list of payee accounts) are merged by
origin, so listing keeps working with only one of them configured. At least one is required.

**Parameters:**
- `tags` (optional): Comma-separated tags for filtering (e.g., "price,stellar,dex")
- `network` (optional): Filter by network (`testnet` or `mainnet`). Defaults to the network this server is
  configured with (`STELLAR_NETWORK`), so providers on the other network are not returned.
- `limit` (optional): Maximum number of providers to return (1 to 50, default 50)

**Returns:** `count`, the `network` and `limit` that were applied, a `truncated` flag, optional `registry`
health (`{ supabase, onchain, degraded }`), and each provider's
capabilities, `verified` state, registered `payee`, `source` (`supabase` or `onchain`) and accepted `assets` (with
`asset` as its primary one). Operator-verified providers are listed first, then the most recently seen. Unverified
providers are listed too, flagged `verified: false`. Verified records with a valid Stellar payee also
include `expected_payee`: pass it to `pay_for_data` or `open_session` for that provider. Unverified records
do not supply a trust anchor. All providers still share the server client's daily spend cap.

**Payee binding.** When `pay_for_data` or `open_session` targets the origin of a listed provider, the payment
itself is bound to that provider's registered `payee` (verified providers only): a manifest signed by a different key is rejected with
`RouteDockSignatureError` before anything is estimated, paid or signed. If all configured registry sources error or
time out for that origin (and no healthy source lists it), the call fails closed (`isError: true`) instead of silently
making an unbound payment; set `ROUTEDOCK_REGISTRY_FAIL_OPEN=true` only if you explicitly want unbound fallback during
registry outages.

### quote_provider

Get a provider's price without paying. Only the provider's manifest is fetched: no payment is made and no
session is opened.

**Parameters:**
- `url` (required): Full URL of the provider endpoint

**Returns:** `modes`, `costs` (per mode: `amount`, `per`, `asset`, and `min_deposit` for session modes) and
`compliance` (deprecated modes and sunset flags)

### get_spend_status

Show how much of the daily spend cap (`ROUTEDOCK_DAILY_CAP`) has been used today.

**Parameters:** none

**Returns:** `asset`, `daily`, `spentToday`, `remainingToday`, `day` (UTC), optional `registry` health (`{ supabase, onchain, degraded }`) when a provider registry is configured, and, when per-endpoint caps are
configured, `endpoints` with each origin's `cap` and `spent`. A payment in flight counts; a failed one does not.

### Tool annotations

`check_balance`, `list_providers`, `quote_provider` and `get_spend_status` are marked `readOnlyHint: true`.
`pay_for_data`, `open_session`, `stream_session` and `close_session` are marked `destructiveHint: true`,
`idempotentHint: false` and `openWorldHint: true`, so MCP hosts can auto-approve the read-only tools while
still confirming the ones that spend.

## Claude Desktop Configuration

Add this to your Claude Desktop config file:

**macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "routedock": {
      "command": "node",
      "args": ["/path/to/@routedock/mcp-server/dist/index.js"],
      "env": {
        "ROUTEDOCK_ENV_FILE": "/absolute/path/to/your/.env"
      }
    }
  }
}
```

## Example Usage

Once configured, you can ask Claude to:

> "Check my Stellar balance"
> "List providers that offer price data"
> "Pay for data from https://api-a.routedock.xyz/price with a max of 0.01 USDC"
> "Open a session with https://api-b.routedock.xyz/stream/orderbook for streaming orderbook data"
> "Pull the next few messages from that session"
> "Close the session and settle the channel"

## Development

```bash
# Install dependencies
pnpm install

# Build
pnpm build

# Watch mode
pnpm dev

# Type check
pnpm typecheck

# Run directly
pnpm start
```

## Architecture

The MCP server wraps the existing `@routedock/routedock` SDK and exposes its functionality through the Model Context Protocol. This allows any MCP-compatible LLM client (Claude Desktop, etc.) to interact with Stellar payments without implementing the SDK directly.

```
LLM Agent → MCP Protocol → @routedock/mcp-server → @routedock/routedock SDK → Stellar Network
```

## License

MIT
