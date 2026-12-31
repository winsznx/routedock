import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { base64ToUtf8, bytesToBase64, bytesToHex, hexToBytes, utf8ToBytes } from './encoding.js'

/**
 * Domain-separated message the vault's agent key signs to authorize recording
 * `session_settled` on a particular agent vault for a particular channel.
 *
 * The commitment signature only covers `(channel, cumulative amount)`, so the
 * vault choice cannot be folded into it. Binding the network, channel and
 * vault into a second signature by the vault's on-chain agent key prevents
 * another party from attaching an unrelated vault to someone else's session.
 */
export const SETTLEMENT_VAULT_DOMAIN = 'routedock:settlement-vault:v1'

export interface SettlementVaultBinding {
  /** Agent vault contract id (C...) the session wants `session_settled` recorded on. */
  vault: string
  /** Hex-encoded ed25519 signature by the vault agent key over the binding message. */
  signature: string
}

export interface SettlementVaultBindingParams {
  network: 'testnet' | 'mainnet'
  channelId: string
  vault: string
}

type KeypairBytes = Parameters<Keypair['sign']>[0]

/** Canonical message signed by the vault agent key to select a vault. */
export function settlementVaultMessage(params: SettlementVaultBindingParams): string {
  return [
    SETTLEMENT_VAULT_DOMAIN,
    `network=${params.network}`,
    `channel=${params.channelId}`,
    `vault=${params.vault}`,
  ].join('\n')
}

/** True for a well-formed hex-encoded ed25519 signature. */
export function isSettlementVaultSignature(signature: unknown): signature is string {
  return typeof signature === 'string' && /^[0-9a-fA-F]{128}$/.test(signature)
}

/** Sign a settlement-vault binding with the vault agent keypair. */
export function signSettlementVaultBinding(
  signerKeypair: Keypair,
  params: SettlementVaultBindingParams,
): SettlementVaultBinding {
  const signature = signerKeypair.sign(utf8ToBytes(settlementVaultMessage(params)) as KeypairBytes)
  return { vault: params.vault, signature: bytesToHex(signature) }
}

/** True only when `signature` is a valid vault agent signature over this binding. */
export function verifySettlementVaultBinding(
  signer: string | null | undefined,
  params: SettlementVaultBindingParams,
  signature: unknown,
): boolean {
  if (!signer || !StrKey.isValidEd25519PublicKey(signer)) return false
  if (!StrKey.isValidContract(params.vault)) return false
  if (!isSettlementVaultSignature(signature)) return false
  try {
    const signatureBytes = hexToBytes(signature)
    if (signatureBytes.length !== 64) return false
    const signerKeypair = Keypair.fromPublicKey(signer)
    return signerKeypair.verify(
      utf8ToBytes(settlementVaultMessage(params)) as KeypairBytes,
      signatureBytes as KeypairBytes,
    )
  } catch {
    return false
  }
}

/**
 * Extract a session's raw settlement-vault claim from a verified credential
 * payload. Returns null only when the payload names no vault; malformed or
 * unsigned values are preserved so the provider fails closed on the claim
 * instead of falling back to a single-tenant override.
 */
export function extractSettlementVaultClaim(payload: unknown): {
  vault: string
  signature: string | null
} | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const fields = payload as Record<string, unknown>
  const rawVault = fields['settlementVault']
  if (rawVault === undefined || rawVault === null || rawVault === '') return null
  const rawSignature = fields['settlementVaultSignature']
  return {
    vault: typeof rawVault === 'string' ? rawVault : 'invalid-settlement-vault',
    signature: typeof rawSignature === 'string' ? rawSignature : null,
  }
}

/** Base64url without padding, matching mppx's credential wire encoding. */
function toBase64Url(text: string): string {
  return bytesToBase64(utf8ToBytes(text))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/**
 * Attach the vault-agent-signed settlement vault and payer address to a
 * serialized mppx credential. Unknown/non-JSON strings are returned unchanged
 * so custom credential transports are never corrupted.
 */
export function attachSettlementVaultToCredential(
  credential: string,
  binding: SettlementVaultBinding,
  payer: string,
): string {
  const match = /^(Payment\s+)(\S+)$/i.exec(credential.trim())
  if (!match) return credential
  let decoded: unknown
  try {
    decoded = JSON.parse(base64ToUtf8(match[2]!))
  } catch {
    return credential
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return credential
  const wire = decoded as { payload?: unknown; source?: unknown }
  if (!wire.payload || typeof wire.payload !== 'object' || Array.isArray(wire.payload)) {
    return credential
  }
  const payload = wire.payload as Record<string, unknown>
  const next = {
    ...wire,
    source: typeof wire.source === 'string' && wire.source.length > 0 ? wire.source : payer,
    payload: {
      ...payload,
      settlementVault: binding.vault,
      settlementVaultSignature: binding.signature,
    },
  }
  return `${match[1]!}${toBase64Url(JSON.stringify(next))}`
}
