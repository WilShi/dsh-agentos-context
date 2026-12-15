import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EVOLUTION_SIGNATURE_DOMAIN,
  EVOLUTION_SIGNER_FILENAME,
  EVOLUTION_SIGNER_HEAD_FILENAME,
  EVOLUTION_SIGNER_SECRET_ENV,
  EvolutionSignerVault,
  verifyEvolutionSignature,
} from '../src/context/evolution-signer.ts'

const NOW = 1_800_000_000_000
const secret = () => randomBytes(32).toString('base64url')
const environment = value => ({ [EVOLUTION_SIGNER_SECRET_ENV]: value })

function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'agentos-evolution-signer-'))
  const vaultDirectory = path.join(directory, 'signer')
  let now = NOW
  const vaults = []
  const storageSecret = options.storageSecret ?? secret()
  const open = async (overrides = {}) => {
    const vault = await EvolutionSignerVault.open({
      directory: vaultDirectory,
      signerId: 'evolution-test',
      env: environment(storageSecret),
      now: () => ++now,
      ...overrides,
    })
    vaults.push(vault)
    return vault
  }
  t.after(async () => {
    for (const vault of vaults.reverse()) await vault.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    directory,
    vaultDirectory,
    storageSecret,
    open,
    vaultPath: path.join(vaultDirectory, EVOLUTION_SIGNER_FILENAME),
    headPath: path.join(vaultDirectory, EVOLUTION_SIGNER_HEAD_FILENAME),
    now: () => now,
  }
}

function code(error, expected) {
  assert.equal(error?.code, expected, error?.stack)
  return true
}

test('create persists only AES-256-GCM ciphertext with 0600 files and never exposes private state', async t => {
  const f = fixture(t)
  const vault = await f.open()
  const signer = vault.getSigner()
  assert.equal(signer.generation, 1)
  assert.equal(signer.signerId, 'evolution-test:g1')
  assert.equal(signer.privateKey.length, 43)
  assert.equal(Object.keys(signer).includes('privateKey'), false)
  assert.equal(JSON.stringify(signer).includes(signer.privateKey), false)
  assert.equal(JSON.stringify(vault.publicState).includes(signer.privateKey), false)
  assert.deepEqual(vault.publicState.keys.map(key => key.status), ['active'])

  const encrypted = readFileSync(f.vaultPath)
  const envelope = JSON.parse(encrypted.toString('utf8'))
  assert.equal(envelope.encryption.algorithm, 'aes-256-gcm')
  assert.equal(envelope.encryption.nonce.length, 16)
  assert.equal(envelope.authTag.length, 22)
  assert.equal(encrypted.includes('PRIVATE KEY'), false)
  assert.equal(encrypted.includes(signer.privateKey), false)
  assert.equal(encrypted.includes(Buffer.from(signer.privateKey, 'base64url')), false)
  assert.equal(encrypted.includes(signer.publicKey), false, 'even the public key is inside authenticated encryption')
  assert.equal(statSync(f.vaultPath).mode & 0o777, 0o600)
  assert.equal(statSync(f.headPath).mode & 0o777, 0o600)
  assert.equal(readFileSync(f.headPath, 'utf8').includes(signer.privateKey), false)
})

test('restart restores the independent key and continues timestamp/sequence/previous-digest chain', async t => {
  const f = fixture(t)
  let vault = await f.open()
  const original = vault.getSigner()
  const first = await vault.sign({ action: 'create', generation: 1 })
  assert.equal(first.domain, EVOLUTION_SIGNATURE_DOMAIN)
  assert.equal(first.sequence, 1)
  assert.equal(first.previous_digest, '')
  assert.equal(first.signed_at, NOW + 2)
  vault.verify(first, { expectedSequence: 1, expectedPreviousDigest: '', now: f.now() })
  await vault.close()

  vault = await f.open()
  assert.equal(vault.getSigner().privateKey, original.privateKey)
  assert.equal(vault.getSigner().publicKey, original.publicKey)
  const second = await vault.sign({ action: 'restart' })
  assert.equal(second.sequence, 2)
  assert.equal(second.previous_digest, first.record_digest)
  assert(second.signed_at >= first.signed_at)
  vault.verify(second, { expectedSequence: 2, expectedPreviousDigest: first.record_digest, now: f.now() })
  assert.throws(() => vault.verify(second, { expectedSequence: 1 }), error => code(error, 'SEQUENCE_MISMATCH'))
  const wrongDomain = structuredClone(second)
  wrongDomain.domain = 'agentos-evolution/release-manifest/v1'
  assert.throws(() => vault.verify(wrongDomain), error => code(error, 'SIGNATURE_INVALID'))
})

test('wrong secret and damaged ciphertext are rejected without replacing the vault', async t => {
  const f = fixture(t)
  const vault = await f.open()
  const originalPublicKey = vault.getSigner().publicKey
  const before = readFileSync(f.vaultPath)
  await vault.close()
  await assert.rejects(
    f.open({ env: environment(secret()) }),
    error => code(error, 'SECRET_MISMATCH'),
  )
  assert(readFileSync(f.vaultPath).equals(before))
  const reopened = await f.open()
  assert.equal(reopened.getSigner().publicKey, originalPublicKey)
  await reopened.close()

  writeFileSync(f.vaultPath, '{', { mode: 0o600 })
  await assert.rejects(f.open(), error => code(error, 'VAULT_CORRUPT'))
})

test('rotation increments generation, revokes old private key, and retains old public key for historical verification', async t => {
  const f = fixture(t)
  const vault = await f.open()
  const oldSigner = vault.getSigner()
  const oldRecord = await vault.sign({ before: 'rotation' })
  const rotated = await vault.rotate()
  const newSigner = vault.getSigner()
  assert.equal(rotated.generation, 2)
  assert.equal(newSigner.generation, 2)
  assert.notEqual(newSigner.privateKey, oldSigner.privateKey)
  assert.notEqual(newSigner.publicKey, oldSigner.publicKey)
  assert.deepEqual(rotated.keys.map(key => key.status), ['revoked', 'active'])
  assert.equal(rotated.keys[0].publicKey, oldSigner.publicKey)
  assert.equal(rotated.keys[0].revokedAt, rotated.keys[1].createdAt)
  assert.equal(vault.verificationKeys()[oldSigner.signerId], oldSigner.publicKey)
  vault.verify(oldRecord, { expectedSequence: 1, expectedPreviousDigest: '', now: f.now() })
  verifyEvolutionSignature(oldRecord, vault.verificationKeys(), { now: f.now() })

  const newRecord = await vault.sign({ after: 'rotation' })
  assert.equal(newRecord.generation, 2)
  assert.equal(newRecord.sequence, 2)
  assert.equal(newRecord.previous_digest, oldRecord.record_digest)
  assert.equal(newRecord.signer_id, newSigner.signerId)
  vault.verify(newRecord, { expectedSequence: 2, expectedPreviousDigest: oldRecord.record_digest, now: f.now() })
  await vault.close()
  const restarted = await f.open()
  restarted.verify(oldRecord)
  assert.equal(restarted.getSigner().publicKey, newSigner.publicKey)
})

test('restoring an older valid encrypted snapshot is rejected by the monotonic head', async t => {
  const f = fixture(t)
  const vault = await f.open()
  await vault.sign({ version: 1 })
  const oldVault = readFileSync(f.vaultPath)
  await vault.rotate()
  await vault.sign({ version: 2 })
  await vault.close()
  writeFileSync(f.vaultPath, oldVault, { mode: 0o600 })
  await assert.rejects(f.open(), error => code(error, 'ROLLBACK_DETECTED'))
})

test('missing secure source is explicitly UNAVAILABLE and creates no plaintext key or file', async t => {
  const f = fixture(t)
  const missingDirectory = path.join(f.directory, 'must-not-exist')
  await assert.rejects(EvolutionSignerVault.open({ directory: missingDirectory, env: {} }), error => code(error, 'UNAVAILABLE'))
  assert.equal(existsSync(missingDirectory), false)
  await assert.rejects(EvolutionSignerVault.open({
    directory: missingDirectory,
    env: {},
    keychain: { getSecret: () => null },
  }), error => code(error, 'UNAVAILABLE'))
  assert.equal(existsSync(missingDirectory), false)
})

test('injected OS keychain adapter bootstraps and reopens without environment secrets', async t => {
  const f = fixture(t)
  const secrets = new Map()
  const keychain = {
    getSecret(service, account) { return secrets.get(service + '/' + account) },
    setSecret(service, account, value) { secrets.set(service + '/' + account, value) },
  }
  let vault = await f.open({ env: {}, keychain, keychainAccount: 'test-account' })
  const publicKey = vault.getSigner().publicKey
  assert.equal(secrets.size, 1)
  assert.equal([...secrets.values()][0].length, 43)
  await vault.close()
  vault = await f.open({ env: {}, keychain, keychainAccount: 'test-account' })
  assert.equal(vault.getSigner().publicKey, publicKey)
  assert.equal(secrets.size, 1)
})

test('close wipes vault-owned key material and rejects subsequent trusted operations', async t => {
  const f = fixture(t)
  const vault = await f.open()
  const record = await vault.sign({ close: 'test' })
  await vault.close()
  await vault.close()
  assert.throws(() => vault.getSigner(), error => code(error, 'CLOSED'))
  await assert.rejects(vault.sign({ denied: true }), error => code(error, 'CLOSED'))
  await assert.rejects(vault.rotate(), error => code(error, 'CLOSED'))
  assert.throws(() => vault.verify(record), error => code(error, 'CLOSED'))
  assert.equal(JSON.stringify(vault.publicState).includes('privateKey'), false)
})
