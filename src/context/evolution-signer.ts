import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as ed25519Sign,
  verify as ed25519Verify,
} from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { jcs, sha256Canonical } from '../evidence/canonical.ts'

export const EVOLUTION_SIGNER_FORMAT = 'EvolutionSignerVault' as const
export const EVOLUTION_SIGNER_SCHEMA_VERSION = 1 as const
export const EVOLUTION_SIGNER_FILENAME = 'evolution-signer-vault.json' as const
export const EVOLUTION_SIGNER_HEAD_FILENAME = 'evolution-signer-head.json' as const
export const EVOLUTION_SIGNER_SECRET_ENV = 'AGENTOS_EVOLUTION_SIGNER_SECRET' as const
export const EVOLUTION_SIGNATURE_DOMAIN = 'agentos-evolution/signer/v1' as const
export const EVOLUTION_SIGNATURE_SCHEMA = 'evolution-signature/v1' as const

const PAYLOAD_FORMAT = 'EvolutionSignerVaultPayload' as const
const HEAD_FORMAT = 'EvolutionSignerHead' as const
const MAX_FILE_BYTES = 2 * 1024 * 1024
const KEYCHAIN_SERVICE = 'agentos/evolution-signer/v1'

export type EvolutionSignerSecret = string | Uint8Array

/** The adapter belongs to the host OS integration; this module never picks a keychain backend. */
export interface EvolutionSignerKeychainAdapter {
  getSecret(service: string, account: string): EvolutionSignerSecret | null | undefined | Promise<EvolutionSignerSecret | null | undefined>
  /** Required only when the adapter should bootstrap a new random 256-bit storage secret. */
  setSecret?(service: string, account: string, secret: string): void | Promise<void>
}

export interface EvolutionSignerVaultOptions {
  /** Dedicated private directory. It is created only after a secure storage secret exists. */
  directory: string
  signerId?: string
  /** Explicit secret injection. Normally populated by the host from a dedicated environment variable. */
  secret?: EvolutionSignerSecret
  /** Defaults to process.env. Only secretEnv is read; ordinary settings are never consulted. */
  env?: Readonly<Record<string, string | undefined>>
  secretEnv?: string
  keychain?: EvolutionSignerKeychainAdapter
  keychainAccount?: string
  now?: number | (() => number)
}

export interface EvolutionSigner {
  signerId: string
  generation: number
  publicKey: string
  /** Trusted in-memory use only. Non-enumerable to avoid accidental JSON/log serialization. */
  privateKey: string
}

export interface EvolutionSignerPublicKey {
  keyId: string
  generation: number
  publicKey: string
  status: 'active' | 'revoked'
  createdAt: number
  revokedAt: number | null
}

export interface EvolutionSignerPublicState {
  format: 'EvolutionSignerPublicState'
  schemaVersion: 1
  vaultId: string
  signerId: string
  generation: number
  activeKeyId: string
  sequence: number
  previousDigest: string
  keys: EvolutionSignerPublicKey[]
}

export interface EvolutionSignedRecord {
  schema_version: typeof EVOLUTION_SIGNATURE_SCHEMA
  domain: typeof EVOLUTION_SIGNATURE_DOMAIN
  signer_id: string
  generation: number
  signed_at: number
  sequence: number
  previous_digest: string
  payload: unknown
  payload_digest: string
  record_digest: string
  signature: string
}

export interface EvolutionSignatureExpectations {
  expectedSequence?: number
  expectedPreviousDigest?: string
  now?: number
}

interface ActiveKey {
  keyId: string
  generation: number
  publicKey: string
  privateKey: Buffer
  createdAt: number
}

interface VaultState {
  vaultId: string
  signerId: string
  generation: number
  sequence: number
  previousDigest: string
  lastSignedAt: number
  active: ActiveKey
  keys: EvolutionSignerPublicKey[]
}

interface VaultEnvelope {
  format: typeof EVOLUTION_SIGNER_FORMAT
  schemaVersion: typeof EVOLUTION_SIGNER_SCHEMA_VERSION
  vaultId: string
  generation: number
  sequence: number
  encryption: { algorithm: 'aes-256-gcm', nonce: string }
  ciphertext: string
  authTag: string
}

interface VaultHead {
  format: typeof HEAD_FORMAT
  schemaVersion: typeof EVOLUTION_SIGNER_SCHEMA_VERSION
  vaultId: string
  generation: number
  sequence: number
  vaultDigest: string
}

export class EvolutionSignerError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'EvolutionSignerError'
    this.code = code
  }
}

function fail(code: string, message: string, options?: ErrorOptions): never {
  throw new EvolutionSignerError(code, message, options)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) fail('VAULT_CORRUPT', field + ' must be an object')
  return value
}

function exactFields(value: Record<string, unknown>, fields: readonly string[], field: string): void {
  const actual = Object.keys(value).sort()
  const expected = [...fields].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail('VAULT_CORRUPT', field + ' has missing or unknown fields')
  }
}

function uint(value: unknown, field: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) fail('VAULT_CORRUPT', field + ' is not a safe integer')
  return value as number
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.length || value.length > 512 || value.includes('\0')) fail('VAULT_CORRUPT', field + ' is invalid')
  return value
}

function base64Url(value: unknown, bytes: number, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value)) fail('VAULT_CORRUPT', field + ' is not base64url')
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.length !== bytes || decoded.toString('base64url') !== value) fail('VAULT_CORRUPT', field + ' has an invalid encoding')
  return value
}

function digest(value: unknown, field: string, allowEmpty = false): string {
  if (allowEmpty && value === '') return ''
  if (typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(value)) fail('VAULT_CORRUPT', field + ' is not a SHA-256 digest')
  return value
}

function validateSignerId(value: string | undefined): string {
  const signerId = value ?? 'evolution-signer'
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(signerId)) fail('INVALID_INPUT', 'signerId is invalid')
  return signerId
}

function keyId(signerId: string, generation: number): string {
  return signerId + ':g' + generation
}

function secretBytes(value: EvolutionSignerSecret): Buffer {
  if (value instanceof Uint8Array) {
    if (value.byteLength !== 32) fail('SECRET_INVALID', 'The evolution signer storage secret must contain exactly 32 bytes')
    return Buffer.from(value)
  }
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value)) {
    fail('SECRET_INVALID', 'The evolution signer storage secret must be canonical base64url for exactly 32 bytes')
  }
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.length !== 32 || decoded.toString('base64url') !== value) fail('SECRET_INVALID', 'The evolution signer storage secret is invalid')
  return decoded
}

async function resolveStorageKey(options: EvolutionSignerVaultOptions): Promise<Buffer> {
  if (options.secret !== undefined) return secretBytes(options.secret)
  const env = options.env ?? process.env
  const secretEnv = options.secretEnv ?? EVOLUTION_SIGNER_SECRET_ENV
  if (Object.hasOwn(env, secretEnv) && env[secretEnv] !== undefined) return secretBytes(env[secretEnv] as string)
  const keychain = options.keychain
  if (!keychain) fail('UNAVAILABLE', 'Evolution signer is UNAVAILABLE without an explicit environment secret or OS keychain adapter')
  const service = KEYCHAIN_SERVICE
  const account = options.keychainAccount ?? 'default'
  let existing: EvolutionSignerSecret | null | undefined
  try {
    existing = await keychain.getSecret(service, account)
  } catch (error) {
    return fail('UNAVAILABLE', 'The OS keychain could not provide an evolution signer secret', { cause: error })
  }
  if (existing !== null && existing !== undefined) return secretBytes(existing)
  if (!keychain.setSecret) fail('UNAVAILABLE', 'Evolution signer is UNAVAILABLE because the OS keychain has no storage secret')
  const generated = randomBytes(32)
  try {
    await keychain.setSecret(service, account, generated.toString('base64url'))
    return Buffer.from(generated)
  } catch (error) {
    generated.fill(0)
    return fail('UNAVAILABLE', 'The OS keychain could not store a new evolution signer secret', { cause: error })
  }
}

function makeKeyPair(signerId: string, generation: number, createdAt: number): ActiveKey {
  const pair = generateKeyPairSync('ed25519')
  const publicJwk = pair.publicKey.export({ format: 'jwk' })
  const privateJwk = pair.privateKey.export({ format: 'jwk' })
  if (!publicJwk.x || !privateJwk.d) fail('KEY_GENERATION_FAILED', 'Could not generate an Ed25519 evolution signer')
  return {
    keyId: keyId(signerId, generation),
    generation,
    publicKey: publicJwk.x,
    privateKey: Buffer.from(privateJwk.d, 'base64url'),
    createdAt,
  }
}

function privateObject(active: ActiveKey) {
  return createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: active.privateKey.toString('base64url'), x: active.publicKey }, format: 'jwk' })
}

function assertMatchingPair(active: ActiveKey): void {
  try {
    const actual = createPublicKey(privateObject(active)).export({ format: 'jwk' }).x
    if (actual !== active.publicKey) fail('VAULT_CORRUPT', 'The active Ed25519 key pair does not match')
  } catch (error) {
    if (error instanceof EvolutionSignerError) throw error
    fail('VAULT_CORRUPT', 'The active Ed25519 private key is invalid', { cause: error })
  }
}

function publicHistory(active: ActiveKey, status: 'active' | 'revoked', revokedAt: number | null): EvolutionSignerPublicKey {
  return {
    keyId: active.keyId,
    generation: active.generation,
    publicKey: active.publicKey,
    status,
    createdAt: active.createdAt,
    revokedAt,
  }
}

function envelopeAad(envelope: Omit<VaultEnvelope, 'ciphertext' | 'authTag'>): Buffer {
  return Buffer.from(jcs(envelope), 'utf8')
}

function serializeState(state: VaultState): unknown {
  return {
    format: PAYLOAD_FORMAT,
    schemaVersion: EVOLUTION_SIGNER_SCHEMA_VERSION,
    vaultId: state.vaultId,
    signerId: state.signerId,
    generation: state.generation,
    sequence: state.sequence,
    previousDigest: state.previousDigest,
    lastSignedAt: state.lastSignedAt,
    active: {
      keyId: state.active.keyId,
      generation: state.active.generation,
      publicKey: state.active.publicKey,
      privateKey: state.active.privateKey.toString('base64url'),
      createdAt: state.active.createdAt,
    },
    keys: state.keys.map(key => ({ ...key })),
  }
}

function sealState(state: VaultState, storageKey: Buffer): string {
  const nonce = randomBytes(12).toString('base64url')
  const header = {
    format: EVOLUTION_SIGNER_FORMAT,
    schemaVersion: EVOLUTION_SIGNER_SCHEMA_VERSION,
    vaultId: state.vaultId,
    generation: state.generation,
    sequence: state.sequence,
    encryption: { algorithm: 'aes-256-gcm' as const, nonce },
  }
  const cipher = createCipheriv('aes-256-gcm', storageKey, Buffer.from(nonce, 'base64url'))
  cipher.setAAD(envelopeAad(header))
  const plaintext = Buffer.from(JSON.stringify(serializeState(state)), 'utf8')
  let ciphertext: Buffer
  try {
    ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  } finally {
    plaintext.fill(0)
  }
  return JSON.stringify({ ...header, ciphertext: ciphertext.toString('base64url'), authTag: cipher.getAuthTag().toString('base64url') }, null, 2) + '\n'
}

function parseEnvelope(value: unknown): VaultEnvelope {
  const envelope = record(value, 'envelope')
  exactFields(envelope, ['format', 'schemaVersion', 'vaultId', 'generation', 'sequence', 'encryption', 'ciphertext', 'authTag'], 'envelope')
  if (envelope.format !== EVOLUTION_SIGNER_FORMAT || envelope.schemaVersion !== EVOLUTION_SIGNER_SCHEMA_VERSION) fail('VAULT_CORRUPT', 'Unsupported evolution signer vault schema')
  const encryption = record(envelope.encryption, 'envelope.encryption')
  exactFields(encryption, ['algorithm', 'nonce'], 'envelope.encryption')
  if (encryption.algorithm !== 'aes-256-gcm') fail('VAULT_CORRUPT', 'Unsupported evolution signer cipher')
  const ciphertext = base64UrlVariable(envelope.ciphertext, 'envelope.ciphertext')
  return {
    format: EVOLUTION_SIGNER_FORMAT,
    schemaVersion: EVOLUTION_SIGNER_SCHEMA_VERSION,
    vaultId: base64Url(envelope.vaultId, 16, 'envelope.vaultId'),
    generation: uint(envelope.generation, 'envelope.generation', 1),
    sequence: uint(envelope.sequence, 'envelope.sequence'),
    encryption: { algorithm: 'aes-256-gcm', nonce: base64Url(encryption.nonce, 12, 'envelope.encryption.nonce') },
    ciphertext,
    authTag: base64Url(envelope.authTag, 16, 'envelope.authTag'),
  }
}

function base64UrlVariable(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value)) fail('VAULT_CORRUPT', field + ' is not base64url')
  const decoded = Buffer.from(value, 'base64url')
  if (!decoded.length || decoded.toString('base64url') !== value) fail('VAULT_CORRUPT', field + ' has an invalid encoding')
  return value
}

function parsePublicKey(value: unknown, index: number): EvolutionSignerPublicKey {
  const field = 'payload.keys.' + index
  const key = record(value, field)
  exactFields(key, ['keyId', 'generation', 'publicKey', 'status', 'createdAt', 'revokedAt'], field)
  if (key.status !== 'active' && key.status !== 'revoked') fail('VAULT_CORRUPT', field + '.status is invalid')
  return {
    keyId: text(key.keyId, field + '.keyId'),
    generation: uint(key.generation, field + '.generation', 1),
    publicKey: base64Url(key.publicKey, 32, field + '.publicKey'),
    status: key.status,
    createdAt: uint(key.createdAt, field + '.createdAt'),
    revokedAt: key.revokedAt === null ? null : uint(key.revokedAt, field + '.revokedAt'),
  }
}

function parseState(value: unknown, envelope: VaultEnvelope): VaultState {
  const payload = record(value, 'payload')
  exactFields(payload, ['format', 'schemaVersion', 'vaultId', 'signerId', 'generation', 'sequence', 'previousDigest', 'lastSignedAt', 'active', 'keys'], 'payload')
  if (payload.format !== PAYLOAD_FORMAT || payload.schemaVersion !== EVOLUTION_SIGNER_SCHEMA_VERSION) fail('VAULT_CORRUPT', 'Unsupported evolution signer payload')
  const signerId = validateSignerId(text(payload.signerId, 'payload.signerId'))
  const generation = uint(payload.generation, 'payload.generation', 1)
  const sequence = uint(payload.sequence, 'payload.sequence')
  if (payload.vaultId !== envelope.vaultId || generation !== envelope.generation || sequence !== envelope.sequence) fail('ROLLBACK_DETECTED', 'Evolution signer header and payload generations differ')
  const activeRecord = record(payload.active, 'payload.active')
  exactFields(activeRecord, ['keyId', 'generation', 'publicKey', 'privateKey', 'createdAt'], 'payload.active')
  const active: ActiveKey = {
    keyId: text(activeRecord.keyId, 'payload.active.keyId'),
    generation: uint(activeRecord.generation, 'payload.active.generation', 1),
    publicKey: base64Url(activeRecord.publicKey, 32, 'payload.active.publicKey'),
    privateKey: Buffer.from(base64Url(activeRecord.privateKey, 32, 'payload.active.privateKey'), 'base64url'),
    createdAt: uint(activeRecord.createdAt, 'payload.active.createdAt'),
  }
  try {
    if (active.generation !== generation || active.keyId !== keyId(signerId, generation)) fail('VAULT_CORRUPT', 'The active evolution signer identity is inconsistent')
    assertMatchingPair(active)
    if (!Array.isArray(payload.keys) || payload.keys.length !== generation) fail('VAULT_CORRUPT', 'Evolution signer public history is incomplete')
    const keys = payload.keys.map(parsePublicKey)
    for (let index = 0; index < keys.length; index++) {
      const expectedGeneration = index + 1
      const item = keys[index]
      const expectedStatus = expectedGeneration === generation ? 'active' : 'revoked'
      if (item.generation !== expectedGeneration || item.keyId !== keyId(signerId, expectedGeneration) || item.status !== expectedStatus) fail('VAULT_CORRUPT', 'Evolution signer public history is inconsistent')
      if (expectedGeneration === generation) {
        if (item.publicKey !== active.publicKey || item.createdAt !== active.createdAt || item.revokedAt !== null) fail('VAULT_CORRUPT', 'The active public key does not match its history')
      } else if (item.revokedAt === null || item.revokedAt < item.createdAt) fail('VAULT_CORRUPT', 'A revoked public key has an invalid revocation time')
    }
    return {
      vaultId: envelope.vaultId,
      signerId,
      generation,
      sequence,
      previousDigest: digest(payload.previousDigest, 'payload.previousDigest', true),
      lastSignedAt: uint(payload.lastSignedAt, 'payload.lastSignedAt'),
      active,
      keys,
    }
  } catch (error) {
    active.privateKey.fill(0)
    throw error
  }
}

function openState(envelope: VaultEnvelope, storageKey: Buffer): VaultState {
  const header = {
    format: envelope.format,
    schemaVersion: envelope.schemaVersion,
    vaultId: envelope.vaultId,
    generation: envelope.generation,
    sequence: envelope.sequence,
    encryption: envelope.encryption,
  }
  const decipher = createDecipheriv('aes-256-gcm', storageKey, Buffer.from(envelope.encryption.nonce, 'base64url'))
  decipher.setAAD(envelopeAad(header))
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64url'))
  let plaintext: Buffer
  try {
    plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64url')), decipher.final()])
  } catch (error) {
    return fail('SECRET_MISMATCH', 'The evolution signer secret is wrong or the encrypted vault was modified', { cause: error })
  }
  try {
    return parseState(JSON.parse(plaintext.toString('utf8')), envelope)
  } catch (error) {
    if (error instanceof EvolutionSignerError) throw error
    fail('VAULT_CORRUPT', 'The evolution signer plaintext is invalid', { cause: error })
  } finally {
    plaintext.fill(0)
  }
}

function bytesDigest(bytes: Buffer): string {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex')
}

function headFor(envelope: VaultEnvelope, vaultBytes: Buffer): VaultHead {
  return {
    format: HEAD_FORMAT,
    schemaVersion: EVOLUTION_SIGNER_SCHEMA_VERSION,
    vaultId: envelope.vaultId,
    generation: envelope.generation,
    sequence: envelope.sequence,
    vaultDigest: bytesDigest(vaultBytes),
  }
}

function parseHead(value: unknown): VaultHead {
  const head = record(value, 'head')
  exactFields(head, ['format', 'schemaVersion', 'vaultId', 'generation', 'sequence', 'vaultDigest'], 'head')
  if (head.format !== HEAD_FORMAT || head.schemaVersion !== EVOLUTION_SIGNER_SCHEMA_VERSION) fail('VAULT_CORRUPT', 'Unsupported evolution signer head schema')
  return {
    format: HEAD_FORMAT,
    schemaVersion: EVOLUTION_SIGNER_SCHEMA_VERSION,
    vaultId: base64Url(head.vaultId, 16, 'head.vaultId'),
    generation: uint(head.generation, 'head.generation', 1),
    sequence: uint(head.sequence, 'head.sequence'),
    vaultDigest: digest(head.vaultDigest, 'head.vaultDigest'),
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function readRegular(filePath: string): Promise<Buffer> {
  const stat = await lstat(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) fail('VAULT_CORRUPT', 'Evolution signer files must be bounded regular files')
  if ((stat.mode & 0o777) !== 0o600) fail('VAULT_FILE_PERMISSIONS', 'Evolution signer files must have mode 0600')
  return readFile(filePath)
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  let handle
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  } finally {
    await handle?.close()
  }
}

async function atomicWrite(filePath: string, data: string): Promise<void> {
  const temporary = filePath + '.' + process.pid + '.' + randomBytes(12).toString('base64url') + '.tmp'
  let handle
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.writeFile(data, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, filePath)
    await chmod(filePath, 0o600)
    await syncDirectory(path.dirname(filePath))
  } catch (error) {
    try { await handle?.close() } catch {}
    try { await unlink(temporary) } catch {}
    throw error
  }
}

function parseJson(bytes: Buffer, field: string): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    return fail('VAULT_CORRUPT', field + ' is not valid JSON', { cause: error })
  }
}

function normalizedPayload(payload: unknown): unknown {
  try {
    return JSON.parse(jcs(payload))
  } catch (error) {
    return fail('INVALID_INPUT', 'An evolution signature payload must be bounded JSON-compatible data', { cause: error })
  }
}

function signatureBody(recordValue: EvolutionSignedRecord): Record<string, unknown> {
  const { signature, ...body } = recordValue
  return body
}

function publicKeyObject(publicKey: string) {
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' })
}

/** Verifies current and revoked public keys; revocation never invalidates historical evidence. */
export function verifyEvolutionSignature(
  value: EvolutionSignedRecord,
  signers: Readonly<Record<string, string>>,
  expectations: EvolutionSignatureExpectations = {},
): EvolutionSignedRecord {
  if (!isRecord(value) || value.schema_version !== EVOLUTION_SIGNATURE_SCHEMA || value.domain !== EVOLUTION_SIGNATURE_DOMAIN) fail('SIGNATURE_INVALID', 'Evolution signature schema or domain is invalid')
  if (typeof value.signer_id !== 'string' || !Number.isSafeInteger(value.generation) || value.generation < 1) fail('SIGNATURE_INVALID', 'Evolution signer identity is invalid')
  if (!Number.isSafeInteger(value.sequence) || value.sequence < 1 || !Number.isSafeInteger(value.signed_at) || value.signed_at < 0) fail('SIGNATURE_INVALID', 'Evolution signature timestamp or sequence is invalid')
  digest(value.previous_digest, 'previous_digest', true)
  if (typeof value.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/u.test(value.signature)) fail('SIGNATURE_INVALID', 'Evolution signature encoding is invalid')
  const publicKey = signers[value.signer_id]
  if (!publicKey) fail('UNTRUSTED_SIGNER', 'The evolution signer public key is not trusted')
  let normalized: unknown
  try {
    normalized = normalizedPayload(value.payload)
    if (value.payload_digest !== sha256Canonical(normalized)) fail('SIGNATURE_INVALID', 'Evolution payload digest does not match')
    const body: Record<string, unknown> = { ...value }
    delete body.signature
    delete body.record_digest
    if (value.record_digest !== sha256Canonical(body)) fail('SIGNATURE_INVALID', 'Evolution record digest does not match')
    const payloadBytes = Buffer.concat([Buffer.from(EVOLUTION_SIGNATURE_DOMAIN + '\0', 'utf8'), Buffer.from(jcs(signatureBody(value)), 'utf8')])
    if (!ed25519Verify(null, payloadBytes, publicKeyObject(publicKey), Buffer.from(value.signature, 'base64url'))) fail('SIGNATURE_INVALID', 'Evolution Ed25519 signature is invalid')
  } catch (error) {
    if (error instanceof EvolutionSignerError) throw error
    fail('SIGNATURE_INVALID', 'Evolution signature verification failed', { cause: error })
  }
  if (expectations.expectedSequence !== undefined && value.sequence !== expectations.expectedSequence) fail('SEQUENCE_MISMATCH', 'Evolution signature sequence does not match the chain head')
  if (expectations.expectedPreviousDigest !== undefined && value.previous_digest !== expectations.expectedPreviousDigest) fail('CHAIN_MISMATCH', 'Evolution signature previous digest does not match')
  if (expectations.now !== undefined) {
    if (!Number.isSafeInteger(expectations.now) || expectations.now < 0) fail('INVALID_INPUT', 'now must be a non-negative safe integer')
    if (value.signed_at > expectations.now) fail('TIMESTAMP_INVALID', 'Evolution signature was issued in the future')
  }
  return value
}

export class EvolutionSignerVault {
  readonly directory: string
  readonly vaultPath: string
  readonly headPath: string

  private state: VaultState
  private readonly storageKey: Buffer
  private readonly clock: () => number
  private lastVaultBytes: Buffer
  private lastHead: VaultHead
  private tail: Promise<void> = Promise.resolve()
  private closing = false
  private closed = false

  private constructor(options: {
    directory: string
    state: VaultState
    storageKey: Buffer
    clock: () => number
    vaultBytes: Buffer
    head: VaultHead
  }) {
    this.directory = options.directory
    this.vaultPath = path.join(options.directory, EVOLUTION_SIGNER_FILENAME)
    this.headPath = path.join(options.directory, EVOLUTION_SIGNER_HEAD_FILENAME)
    this.state = options.state
    this.storageKey = options.storageKey
    this.clock = options.clock
    this.lastVaultBytes = options.vaultBytes
    this.lastHead = options.head
  }

  static async open(options: EvolutionSignerVaultOptions): Promise<EvolutionSignerVault> {
    if (!options || typeof options.directory !== 'string' || !options.directory) fail('INVALID_INPUT', 'A dedicated evolution signer directory is required')
    const directory = path.resolve(options.directory)
    const signerId = validateSignerId(options.signerId)
    const configuredNow = options.now
    const clock: () => number = typeof configuredNow === 'function' ? configuredNow : () => configuredNow ?? Date.now()
    // Resolve the storage secret before creating directories or generating any signing key.
    const storageKey = await resolveStorageKey(options)
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const vaultPath = path.join(directory, EVOLUTION_SIGNER_FILENAME)
      const headPath = path.join(directory, EVOLUTION_SIGNER_HEAD_FILENAME)
      const hasVault = await pathExists(vaultPath)
      const hasHead = await pathExists(headPath)
      if (hasVault !== hasHead) fail('VAULT_CORRUPT', 'Evolution signer vault and rollback head must both exist')
      if (!hasVault) {
        const createdAt = readClock(clock)
        const active = makeKeyPair(signerId, 1, createdAt)
        const state: VaultState = {
          vaultId: randomBytes(16).toString('base64url'),
          signerId,
          generation: 1,
          sequence: 0,
          previousDigest: '',
          lastSignedAt: 0,
          active,
          keys: [publicHistory(active, 'active', null)],
        }
        const vaultBytes = Buffer.from(sealState(state, storageKey), 'utf8')
        const envelope = parseEnvelope(parseJson(vaultBytes, 'vault'))
        const head = headFor(envelope, vaultBytes)
        await atomicWrite(vaultPath, vaultBytes.toString('utf8'))
        await atomicWrite(headPath, JSON.stringify(head, null, 2) + '\n')
        return new EvolutionSignerVault({ directory, state, storageKey, clock, vaultBytes, head })
      }
      const vaultBytes = await readRegular(vaultPath)
      const headBytes = await readRegular(headPath)
      const envelope = parseEnvelope(parseJson(vaultBytes, 'vault'))
      const head = parseHead(parseJson(headBytes, 'head'))
      assertHead(head, envelope, vaultBytes)
      const state = openState(envelope, storageKey)
      if (options.signerId !== undefined && state.signerId !== signerId) {
        state.active.privateKey.fill(0)
        fail('VAULT_CORRUPT', 'The requested signerId does not match the persisted evolution signer')
      }
      return new EvolutionSignerVault({ directory, state, storageKey, clock, vaultBytes, head })
    } catch (error) {
      storageKey.fill(0)
      throw error
    }
  }

  private assertOpen(): void {
    if (this.closing || this.closed) fail('CLOSED', 'Evolution signer vault is closed')
  }

  private now(): number {
    return readClock(this.clock)
  }

  private snapshot(): EvolutionSignerPublicState {
    const state = this.state
    return deepFreeze({
      format: 'EvolutionSignerPublicState' as const,
      schemaVersion: 1 as const,
      vaultId: state.vaultId,
      signerId: state.signerId,
      generation: state.generation,
      activeKeyId: state.active.keyId,
      sequence: state.sequence,
      previousDigest: state.previousDigest,
      keys: state.keys.map(key => ({ ...key })),
    })
  }

  get publicState(): EvolutionSignerPublicState {
    return this.snapshot()
  }

  getPublicState(): EvolutionSignerPublicState {
    return this.snapshot()
  }

  verificationKeys(): Readonly<Record<string, string>> {
    return Object.freeze(Object.fromEntries(this.state.keys.map(key => [key.keyId, key.publicKey])))
  }

  getSigner(): EvolutionSigner {
    this.assertOpen()
    const active = this.state.active
    const signer = {
      signerId: active.keyId,
      generation: active.generation,
      publicKey: active.publicKey,
    } as EvolutionSigner
    Object.defineProperty(signer, 'privateKey', {
      value: active.privateKey.toString('base64url'),
      enumerable: false,
      writable: false,
      configurable: false,
    })
    Object.defineProperty(signer, 'toJSON', {
      value: () => ({ signerId: active.keyId, generation: active.generation, publicKey: active.publicKey }),
      enumerable: false,
    })
    return Object.freeze(signer)
  }

  private async assertFilesCurrent(): Promise<void> {
    const vaultBytes = await readRegular(this.vaultPath)
    const headBytes = await readRegular(this.headPath)
    const envelope = parseEnvelope(parseJson(vaultBytes, 'vault'))
    const head = parseHead(parseJson(headBytes, 'head'))
    assertHead(head, envelope, vaultBytes)
    if (head.vaultDigest !== this.lastHead.vaultDigest || head.generation !== this.lastHead.generation || head.sequence !== this.lastHead.sequence || !vaultBytes.equals(this.lastVaultBytes)) {
      fail('ROLLBACK_DETECTED', 'Evolution signer files changed outside this vault instance')
    }
  }

  private async commit(state: VaultState): Promise<{ vaultBytes: Buffer, head: VaultHead }> {
    const vaultBytes = Buffer.from(sealState(state, this.storageKey), 'utf8')
    const envelope = parseEnvelope(parseJson(vaultBytes, 'vault'))
    const head = headFor(envelope, vaultBytes)
    await atomicWrite(this.vaultPath, vaultBytes.toString('utf8'))
    await atomicWrite(this.headPath, JSON.stringify(head, null, 2) + '\n')
    this.lastVaultBytes = vaultBytes
    this.lastHead = head
    return { vaultBytes, head }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.assertOpen()
    const result = this.tail.then(operation)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  async sign(payload: unknown): Promise<EvolutionSignedRecord> {
    return this.enqueue(async () => {
      this.assertOpen()
      await this.assertFilesCurrent()
      if (this.state.sequence >= Number.MAX_SAFE_INTEGER) fail('SEQUENCE_EXHAUSTED', 'Evolution signature sequence is exhausted')
      const signedAt = this.now()
      if (signedAt < this.state.lastSignedAt) fail('TIME_REGRESSION', 'Evolution signature timestamps cannot regress')
      const normalized = normalizedPayload(payload)
      const sequence = this.state.sequence + 1
      const body = {
        schema_version: EVOLUTION_SIGNATURE_SCHEMA,
        domain: EVOLUTION_SIGNATURE_DOMAIN,
        signer_id: this.state.active.keyId,
        generation: this.state.generation,
        signed_at: signedAt,
        sequence,
        previous_digest: this.state.previousDigest,
        payload: normalized,
        payload_digest: sha256Canonical(normalized),
      }
      const recordDigest = sha256Canonical(body)
      const unsigned = { ...body, record_digest: recordDigest }
      const payloadBytes = Buffer.concat([Buffer.from(EVOLUTION_SIGNATURE_DOMAIN + '\0', 'utf8'), Buffer.from(jcs(unsigned), 'utf8')])
      const signature = ed25519Sign(null, payloadBytes, privateObject(this.state.active)).toString('base64url')
      const signed: EvolutionSignedRecord = { ...unsigned, signature }
      const next: VaultState = {
        ...this.state,
        sequence,
        previousDigest: recordDigest,
        lastSignedAt: signedAt,
        keys: this.state.keys.map(key => ({ ...key })),
      }
      await this.commit(next)
      this.state = next
      return deepFreeze(structuredClone(signed))
    })
  }

  async rotate(): Promise<EvolutionSignerPublicState> {
    return this.enqueue(async () => {
      this.assertOpen()
      await this.assertFilesCurrent()
      if (this.state.generation >= Number.MAX_SAFE_INTEGER) fail('GENERATION_EXHAUSTED', 'Evolution signer generation is exhausted')
      const revokedAt = this.now()
      const nextGeneration = this.state.generation + 1
      const active = makeKeyPair(this.state.signerId, nextGeneration, revokedAt)
      try {
        const keys = this.state.keys.map(key => ({ ...key }))
        const current = keys[keys.length - 1]
        current.status = 'revoked'
        current.revokedAt = revokedAt
        keys.push(publicHistory(active, 'active', null))
        const next: VaultState = { ...this.state, generation: nextGeneration, active, keys }
        await this.commit(next)
        const previous = this.state.active
        this.state = next
        previous.privateKey.fill(0)
        return this.snapshot()
      } catch (error) {
        active.privateKey.fill(0)
        throw error
      }
    })
  }

  verify(value: EvolutionSignedRecord, expectations: EvolutionSignatureExpectations = {}): EvolutionSignedRecord {
    this.assertOpen()
    return verifyEvolutionSignature(value, this.verificationKeys(), expectations)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closing = true
    await this.tail
    if (this.closed) return
    this.closed = true
    this.state.active.privateKey.fill(0)
    this.storageKey.fill(0)
    this.lastVaultBytes.fill(0)
  }
}

function readClock(clock: () => number): number {
  const value = clock()
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_INPUT', 'The evolution signer clock must return a non-negative safe integer')
  return value
}

function assertHead(head: VaultHead, envelope: VaultEnvelope, vaultBytes: Buffer): void {
  const actualDigest = bytesDigest(vaultBytes)
  if (head.vaultId !== envelope.vaultId || head.generation !== envelope.generation || head.sequence !== envelope.sequence || head.vaultDigest !== actualDigest) {
    fail('ROLLBACK_DETECTED', 'Evolution signer vault does not match its monotonic rollback head')
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

export async function createEvolutionSignerVault(options: EvolutionSignerVaultOptions): Promise<EvolutionSignerVault> {
  return EvolutionSignerVault.open(options)
}
