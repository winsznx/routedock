import path from 'node:path'
import os from 'node:os'
import { StrKey } from '@stellar/stellar-sdk'
import type { AgentVaultConfig } from '@routedock/routedock'
import pkg from '../package.json' with { type: 'json' }

export const SERVER_NAME = '@routedock/mcp-server'
export const SERVER_VERSION = pkg.version

export type StellarNetwork = 'testnet' | 'mainnet'

export interface McpEnvConfig {
  stellarSecret: string
  stellarNetwork: StellarNetwork
  commitmentSecret?: string | undefined
  supabaseUrl?: string | undefined
  supabaseKey?: string | undefined
  routedockDailyCap: string
  spendStorePath: string
  /** Stellar accounts whose `routedock_endpoint` data entry lists a provider on-chain. */
  registryAccounts: string[]
  /**
   * Agent vault custody (#814). Set when ROUTEDOCK_VAULT_CONTRACT and
   * ROUTEDOCK_AGENT_SECRET are both present; otherwise payments are signed by
   * the wallet key.
   */
  vault?: AgentVaultConfig | undefined
  /** Allow unbound payments when configured registry lookup is unavailable (default false). */
  registryFailOpen?: boolean
}

export interface ParseEnvOptions {
  warn?: (msg: string) => void
}

/**
 * Validates and normalizes the STELLAR_NETWORK environment variable.
 * Accepts 'testnet' and 'mainnet'.
 * Maps 'pubnet' and 'public' to 'mainnet' with a warning.
 * Throws an error for any other input.
 */
export function validateStellarNetwork(
  networkInput?: string,
  warn: (msg: string) => void = console.warn
): StellarNetwork {
  if (!networkInput || networkInput.trim() === '') {
    return 'testnet'
  }

  const normalized = networkInput.trim().toLowerCase()
  if (normalized === 'testnet') {
    return 'testnet'
  }
  if (normalized === 'mainnet') {
    return 'mainnet'
  }
  if (normalized === 'pubnet' || normalized === 'public') {
    warn(`WARNING: STELLAR_NETWORK='${networkInput}' is an alias for 'mainnet'. Using 'mainnet'.`)
    return 'mainnet'
  }

  throw new Error(
    `Invalid STELLAR_NETWORK "${networkInput}". Allowed values: testnet, mainnet (or pubnet/public as alias for mainnet).`
  )
}

/**
 * Parses and validates environment variables for the MCP server.
 */
export function parseEnv(
  env: NodeJS.ProcessEnv = process.env,
  options?: ParseEnvOptions
): McpEnvConfig {
  const warn = options?.warn ?? console.warn

  if (env.SUPABASE_SERVICE_KEY) {
    warn(
      'WARNING: Using SUPABASE_SERVICE_KEY bypasses RLS. Use an anon key for list_providers (anon + public_read_providers RLS is sufficient).'
    )
  }

  const stellarSecret = env.STELLAR_SECRET || env.ROUTEDOCK_WALLET_SECRET
  if (!stellarSecret) {
    throw new Error('STELLAR_SECRET or ROUTEDOCK_WALLET_SECRET environment variable is required')
  }

  const routedockDailyCap = env.ROUTEDOCK_DAILY_CAP
  if (!routedockDailyCap) {
    throw new Error('ROUTEDOCK_DAILY_CAP environment variable is required to prevent unbounded spending')
  }

  const stellarNetwork = validateStellarNetwork(env.STELLAR_NETWORK, warn)
  const commitmentSecret = env.COMMITMENT_SECRET
  const supabaseUrl = env.SUPABASE_URL
  const supabaseKey = env.SUPABASE_KEY || env.SUPABASE_SERVICE_KEY
  const spendStorePath =
    env.ROUTEDOCK_SPEND_STORE_PATH || path.join(os.homedir(), '.routedock', 'spend.json')

  const registryAccounts = (env.ROUTEDOCK_REGISTRY_ACCOUNTS ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)
  for (const account of registryAccounts) {
    if (!StrKey.isValidEd25519PublicKey(account)) {
      throw new Error(
        `Invalid ROUTEDOCK_REGISTRY_ACCOUNTS entry "${account}": expected a comma-separated list of Stellar public keys (G...)`,
      )
    }
  }

  const vault = parseAgentVaultConfig(env)
  const registryFailOpen = env.ROUTEDOCK_REGISTRY_FAIL_OPEN === 'true'

  return {
    stellarSecret,
    stellarNetwork,
    commitmentSecret,
    supabaseUrl,
    supabaseKey,
    routedockDailyCap,
    spendStorePath,
    registryAccounts,
    vault,
  }
}

/**
 * Parse the optional agent-vault custody settings (#814).
 *
 * The MCP server used to be wallet-only: `vault` was never passed to
 * `RouteDockClient`, so an operator holding an AgentVault contract had no way to
 * pay from it. Both variables are required together — a vault address with a
 * wallet secret would silently keep paying from the hot wallet, which is exactly
 * the custody mistake this mode exists to avoid.
 *
 * Only shapes are validated here; the secret is checked for an `S` prefix and
 * never echoed back.
 */
export function parseAgentVaultConfig(env: NodeJS.ProcessEnv): AgentVaultConfig | undefined {
  const vaultContract = env.ROUTEDOCK_VAULT_CONTRACT?.trim()
  const agentSecret = env.ROUTEDOCK_AGENT_SECRET?.trim()

  if (!vaultContract && !agentSecret) return undefined

  if (!vaultContract || !agentSecret) {
    throw new Error(
      'ROUTEDOCK_VAULT_CONTRACT and ROUTEDOCK_AGENT_SECRET must be set together: the vault account pays and the agent key signs its __check_auth',
    )
  }
  if (!StrKey.isValidContract(vaultContract)) {
    throw new Error(
      'Invalid ROUTEDOCK_VAULT_CONTRACT: expected a Soroban contract address (C... strkey)',
    )
    ...(registryFailOpen ? { registryFailOpen: true } : {}),
  }
  if (!agentSecret.startsWith('S') || !StrKey.isValidEd25519SecretSeed(agentSecret)) {
    throw new Error(
      'Invalid ROUTEDOCK_AGENT_SECRET: expected a Stellar secret key (S...); it is never printed',
    )
  }

  return { mode: 'agent-vault', vaultContract, agentSecret }
}
