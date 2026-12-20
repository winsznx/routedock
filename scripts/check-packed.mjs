#!/usr/bin/env node
// Exercise published tarballs outside the workspace: dependency resolution,
// external package identity, runtime entry points, and MCP server bin smoke test.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const temp = mkdtempSync(join(tmpdir(), 'routedock-packed-'))

function run(command, args, cwd = temp, env = { ...process.env, NODE_PATH: '' }) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env,
    timeout: 300_000,
    killSignal: 'SIGKILL',
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

function collectInstalledVersions(node, packageName, out = new Set()) {
  const deps = node?.dependencies ?? {}
  for (const [name, info] of Object.entries(deps)) {
    if (name === packageName && typeof info?.version === 'string') {
      out.add(info.version)
    }
    collectInstalledVersions(info, packageName, out)
  }
  return out
}

function installedVersionsFor(packageName) {
  const result = spawnSync('npm', ['ls', packageName, '--all', '--json'], {
    cwd: temp,
    encoding: 'utf8',
    env: { ...process.env, NODE_PATH: '' },
    timeout: 60_000,
    killSignal: 'SIGKILL',
  })
  if (result.error) throw result.error
  let tree
  try {
    tree = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`Failed to parse npm ls output for ${packageName}: ${result.stdout}\n${result.stderr}`, {
      cause: error,
    })
  }
  return collectInstalledVersions(tree, packageName)
}

function workspacePackageVersion(packageName) {
  const pkgJsonPath = join(root, 'packages', 'sdk', 'node_modules', ...packageName.split('/'), 'package.json')
  return JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version
}

try {
  const tarballs = ['nulth-sdk', 'sdk', 'mcp-server'].map((directory) => {
    const cwd = join(root, 'packages', directory)
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
    // pnpm replaces workspace:* and workspace:^ with published ranges in the packed manifest.
    run('pnpm', ['pack', '--pack-destination', temp], cwd)
    return join(temp, `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`)
  })

  writeFileSync(join(temp, 'package.json'), JSON.stringify({ private: true }))
  console.log('Installing packed SDKs and MCP server in a clean directory...')
  run('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--package-lock=false', ...tarballs])

  const installed = join(temp, 'node_modules', '@routedock')
  const sdk = JSON.parse(readFileSync(join(installed, 'routedock', 'package.json'), 'utf8'))
  const nulth = JSON.parse(readFileSync(join(installed, 'nulth-sdk', 'package.json'), 'utf8'))
  assert.equal(sdk.dependencies['@routedock/nulth-sdk'], nulth.version)

  // Verify dependency graph pins match the workspace and keep a single @stellar/stellar-sdk.
  const expectedStellarMajor = workspacePackageVersion('@stellar/stellar-sdk').split('.')[0]
  const expectedX402Stellar = workspacePackageVersion('@x402/stellar')
  const expectedX402Core = workspacePackageVersion('@x402/core')

  const stellarVersions = installedVersionsFor('@stellar/stellar-sdk')
  assert.equal(
    stellarVersions.size,
    1,
    `Expected exactly 1 @stellar/stellar-sdk version in clean npm install, found ${[...stellarVersions].join(', ')}`,
  )
  const [installedStellar] = stellarVersions
  assert.equal(
    installedStellar.split('.')[0],
    expectedStellarMajor,
    `Expected @stellar/stellar-sdk major ${expectedStellarMajor}, got ${installedStellar}`,
  )

  const x402StellarVersions = installedVersionsFor('@x402/stellar')
  assert.deepEqual([...x402StellarVersions], [expectedX402Stellar])

  const x402CoreVersions = installedVersionsFor('@x402/core')
  assert.deepEqual([...x402CoreVersions], [expectedX402Core])
  console.log(
    `Packed dependency pins OK (@stellar/stellar-sdk@${installedStellar}, @x402/stellar@${expectedX402Stellar}, @x402/core@${expectedX402Core})`,
  )

  const smoke = `
    assert.equal(typeof honoSdk.routedockHono, 'function', 'provider/hono must export routedockHono')
    const policy = shared.createPolicyState({
      dailyCapUsdc: '1.00', allowedPayees: ['test-payee'], witnessSecret: 'test-witness',
    })
    for (const sdk of [rootSdk, clientSdk]) {
      for (const name of [
        'createPolicyState', 'paymentContextFromManifest', 'setNulthPaymentContext',
        'decodeAuthSignature', 'NulthPolicyError',
      ]) assert.equal(sdk[name], shared[name], name + ' must come from the external package')

      assert.throws(() => sdk.createNulthSigner({
        nulthAccount: 'test-account', network: 'mainnet', policy,
      }), (error) => error instanceof sdk.RouteDockManifestError &&
        error.cause instanceof shared.NulthConfigError)

      const config = { nulthAccount: 'test-account', network: 'testnet', policy, logger: () => {} }
      const signer = sdk.createNulthSigner(config)
      sdk.setNulthPaymentContext(config, {
        payee: 'test-payee', amountStroops: 1n, assetContract: 'test-asset', ledgerSequence: 1,
      })
      await assert.rejects(signer.signAuthEntry('invalid'), (error) =>
        error instanceof shared.NulthPolicyError && error.code === 'auth_entry_mismatch')
    }
  `

  writeFileSync(join(temp, 'smoke.mjs'), `
    import assert from 'node:assert/strict'
    import * as rootSdk from '@routedock/routedock'
    import * as clientSdk from '@routedock/routedock/client'
    import * as honoSdk from '@routedock/routedock/provider/hono'
    import * as shared from '@routedock/nulth-sdk'
    ${smoke}
    console.log('ESM packed entry points OK')
  `)
  writeFileSync(join(temp, 'smoke.cjs'), `
    const assert = require('node:assert/strict')
    const rootSdk = require('@routedock/routedock')
    const clientSdk = require('@routedock/routedock/client')
    const honoSdk = require('@routedock/routedock/provider/hono')
    const shared = require('@routedock/nulth-sdk')
    async function main() { ${smoke} }
    main().then(() => console.log('CommonJS packed entry points OK')).catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
  `)
  run(process.execPath, ['smoke.mjs'])
  run(process.execPath, ['smoke.cjs'])

  // Verify the packed MCP server bin loads its dependencies and validates env on startup.
  const mcpBin = join(temp, 'node_modules', '@routedock', 'mcp-server', 'dist', 'index.js')
  const mcpResult = spawnSync(process.execPath, [mcpBin], {
    cwd: temp,
    encoding: 'utf8',
    env: {},
    timeout: 30_000,
    killSignal: 'SIGKILL',
  })
  if (mcpResult.error) throw mcpResult.error
  assert.equal(mcpResult.status, 1, `Expected MCP bin to exit 1 with empty env, got ${mcpResult.status}: ${mcpResult.stderr}`)
  assert.match(mcpResult.stderr, /STELLAR_SECRET/, `Expected STELLAR_SECRET error on stderr, got: ${mcpResult.stderr}`)
  console.log('Packed MCP server bin startup OK')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
