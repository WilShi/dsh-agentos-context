import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  scrypt as scryptCallback,
} from 'node:crypto'
import { lstat, mkdir, open, chmod, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import {
  createDeviceRoster,
  createScopeKey as createE2eeScopeKey,
  generateDeviceKeyPair,
  generateRootKeyPair,
  rotateScopeKey as rotateE2eeScopeKey,
  verifyDeviceRoster,
} from './e2ee.ts'
import type {
  DeviceKeyPair,
  DevicePublicKeys,
  DeviceRoster,
  DeviceStatus,
  RootKeyPair,
  RotationReason,
  RosterDeviceInput,
  ScopeKeyMaterial,
} from './e2ee.ts'

export const KEY_VAULT_FORMAT = 'EncryptedKeyVault' as const
export const KEY_VAULT_SCHEMA_VERSION = 1 as const
export const KEY_VAULT_FILENAME = 'key-vault.json' as const
export const DEVICE_ROSTER_FILENAME = 'device-roster.json' as const
export const KEY_VAULT_KDF = Object.freeze({
  name: 'scrypt',
  version: 1,
  N: 16384,
  r: 8,
  p: 1,
  keyLength: 32,
  maxmem: 64 * 1024 * 1024,
})
export const KEY_VAULT_SECURITY_SEMANTICS = Object.freeze({
  revocation: 'Revocation rotates every readable current scope/source DEK to a new securityEpoch and omits the revoked device from new wrapping keys.',
  historicalCiphertext: 'Historical DEKs remain available for explicitly requested historical epochs when the caller has the matching historical signed roster.',
  offlinePlaintext: 'Previously downloaded, decrypted, exported, photographed, or backed-up plaintext is irrevocable.',
  recoverySecret: 'The 256-bit recovery secret is returned only by first-time creation. It is never written to either file or retained by the vault.',
  rollback: 'AEAD detects modification, not a coordinated rollback of both files. Sync/backup integration must persist monotonic rosterEpoch and revocationCounter policy.',
})

const PAYLOAD_FORMAT = 'EncryptedKeyVaultPayload' as const
const DEFAULT_SCOPE = 'local'
const DEFAULT_ROSTER_TTL_MS = 365 * 24 * 60 * 60 * 1000
const MAX_VAULT_BYTES = 16 * 1024 * 1024
const MAX_ROSTER_BYTES = 16 * 1024 * 1024

type KdfParameters = {
  name: 'scrypt'
  version: 1
  N: number
  r: number
  p: number
  keyLength: number
  maxmem: number
  salt: string
}

type VaultEnvelope = {
  format: typeof KEY_VAULT_FORMAT
  schemaVersion: typeof KEY_VAULT_SCHEMA_VERSION
  vaultId: string
  revision: number
  kdf: KdfParameters
  encryption: { algorithm: 'aes-256-gcm', nonce: string }
  ciphertext: string
  authTag: string
}

type VaultState = {
  revision: number
  vaultId: string
  root: RootKeyPair
  device: DeviceKeyPair
  deviceGeneration: number
  roster: DeviceRoster
  previousRoster: DeviceRoster | null
  scopeKeys: ScopeKeyMaterial[]
}

type SerializedState = Omit<VaultState, 'scopeKeys'> & {
  format: typeof PAYLOAD_FORMAT
  schemaVersion: typeof KEY_VAULT_SCHEMA_VERSION
  scopeKeys: Array<Omit<ScopeKeyMaterial, 'dek'> & { dek: string }>
}

export class KeyVaultError extends Error {
  readonly code: string
  readonly field?: string

  constructor(code: string, field?: string, options?: ErrorOptions) {
    super(code, options)
    this.name = 'KeyVaultError'
    this.code = code
    if (field) this.field = field
  }
}

export interface KeyVaultOptions {
  /** Dedicated local directory. Created with mode 0700 when absent. */
  directory: string
  /** Required for creation; on reopen, a mismatch is rejected. */
  deviceId?: string
  /** Canonical base64url encoding of exactly 32 bytes, or the bytes themselves. */
  recoverySecret?: string | Uint8Array
  scope?: string
  notAfter?: number
  /** Primarily for deterministic tests. Defaults to Date.now(). */
  now?: number
}

export interface KeyVaultIdentity {
  vaultId: string
  root: RootKeyPair
  device: DeviceKeyPair
  deviceGeneration: number
  roster: DeviceRoster
}

export interface KeyVaultOpenResult {
  vault: KeyVault
  identity: KeyVaultIdentity
  created: boolean
  /** Present only when created is true. Back this up offline immediately. */
  recoverySecret?: string
}

export interface GetScopeKeyInput {
  scope: string
  source: string
  securityEpoch?: number
  recipients?: string[]
  now?: number
}

export interface RotateScopeKeyInput {
  previousKey: ScopeKeyMaterial
  securityEpoch?: number
  reason?: RotationReason
  recipients?: string[]
  now?: number
}

export interface AddDeviceInput {
  device: DevicePublicKeys
  deviceGeneration?: number
  scope?: string
  status?: DeviceStatus
  notAfter?: number
  now?: number
}

export interface RevokeDeviceInput {
  deviceId: string
  notAfter?: number
  now?: number
}

function fail(code: string, field?: string, options?: ErrorOptions): never {
  throw new KeyVaultError(code, field, options)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('VAULT_PAYLOAD_INVALID', field)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail('VAULT_PAYLOAD_INVALID', field)
  return value as Record<string, unknown>
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.length || value.length > 4096 || value.includes('\u0000')) fail('VAULT_PAYLOAD_INVALID', field)
  return value
}

function integer(value: unknown, field: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) fail('VAULT_PAYLOAD_INVALID', field)
  return value as number
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail('VAULT_PAYLOAD_INVALID', field)
}

function base64Url(value: unknown, bytes: number, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value)) fail('VAULT_PAYLOAD_INVALID', field)
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.length !== bytes || decoded.toString('base64url') !== value) fail('VAULT_PAYLOAD_INVALID', field)
  return value
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const source = value as Record<string, unknown>
  return '{' + Object.keys(source).sort().map(key => JSON.stringify(key) + ':' + canonical(source[key])).join(',') + '}'
}

function cloneRoster(roster: DeviceRoster): DeviceRoster {
  return structuredClone(roster)
}

function cloneScopeKey(key: ScopeKeyMaterial): ScopeKeyMaterial {
  return {
    ...key,
    dek: Buffer.from(key.dek),
    wrappedKeys: structuredClone(key.wrappedKeys),
  }
}

function cloneIdentity(state: VaultState): KeyVaultIdentity {
  return {
    vaultId: state.vaultId,
    root: { ...state.root },
    device: { ...state.device },
    deviceGeneration: state.deviceGeneration,
    roster: cloneRoster(state.roster),
  }
}

function scopeKeyId(dek: Buffer): string {
  return createHash('sha256').update(Buffer.concat([Buffer.from('agentos-e2ee-dek-id-v1\u0000'), dek])).digest('hex')
}

function recoverySecret(value: string | Uint8Array): string {
  if (typeof value === 'string') {
    try {
      return base64Url(value, 32, 'recoverySecret')
    } catch {
      return fail('RECOVERY_SECRET_INVALID', 'recoverySecret')
    }
  }
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) fail('RECOVERY_SECRET_INVALID', 'recoverySecret')
  return Buffer.from(value).toString('base64url')
}

async function deriveKey(secret: string, kdf: KdfParameters): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCallback(secret, Buffer.from(kdf.salt, 'base64url'), kdf.keyLength, {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      maxmem: kdf.maxmem,
    }, (error, derived) => error ? reject(error) : resolve(Buffer.from(derived)))
  })
}

function newKdf(): KdfParameters {
  return { ...KEY_VAULT_KDF, salt: randomBytes(16).toString('base64url') }
}

function parseKdf(input: unknown): KdfParameters {
  const kdf = record(input, 'kdf')
  exactKeys(kdf, ['name', 'version', 'N', 'r', 'p', 'keyLength', 'maxmem', 'salt'], 'kdf')
  if (kdf.name !== KEY_VAULT_KDF.name || kdf.version !== KEY_VAULT_KDF.version) fail('UNSUPPORTED_VAULT_KDF', 'kdf.version')
  if (kdf.N !== KEY_VAULT_KDF.N || kdf.r !== KEY_VAULT_KDF.r || kdf.p !== KEY_VAULT_KDF.p || kdf.keyLength !== KEY_VAULT_KDF.keyLength || kdf.maxmem !== KEY_VAULT_KDF.maxmem) fail('UNSUPPORTED_VAULT_KDF', 'kdf')
  return {
    name: 'scrypt', version: 1, N: kdf.N, r: kdf.r, p: kdf.p,
    keyLength: kdf.keyLength, maxmem: kdf.maxmem,
    salt: base64Url(kdf.salt, 16, 'kdf.salt'),
  }
}

function serializeState(state: VaultState): SerializedState {
  return {
    format: PAYLOAD_FORMAT,
    schemaVersion: KEY_VAULT_SCHEMA_VERSION,
    revision: state.revision,
    vaultId: state.vaultId,
    root: { ...state.root },
    device: { ...state.device },
    deviceGeneration: state.deviceGeneration,
    roster: cloneRoster(state.roster),
    previousRoster: state.previousRoster ? cloneRoster(state.previousRoster) : null,
    scopeKeys: state.scopeKeys.map(key => ({ ...cloneScopeKey(key), dek: key.dek.toString('base64url') })),
  }
}

function assertPrivatePair(privateRaw: string, publicRaw: string, curve: 'Ed25519' | 'X25519', field: string): void {
  base64Url(privateRaw, 32, field + '.private')
  base64Url(publicRaw, 32, field + '.public')
  try {
    const privateKey = createPrivateKey({ key: { kty: 'OKP', crv: curve, d: privateRaw, x: publicRaw }, format: 'jwk' })
    const actual = createPublicKey(privateKey).export({ format: 'jwk' }).x
    if (actual !== publicRaw) fail('VAULT_PAYLOAD_INVALID', field)
  } catch (error) {
    if (error instanceof KeyVaultError) throw error
    fail('VAULT_PAYLOAD_INVALID', field)
  }
}

function parseScopeKey(input: unknown, index: number, vaultId: string): ScopeKeyMaterial {
  const field = 'scopeKeys.' + index
  const key = record(input, field)
  exactKeys(key, ['dek', 'keyId', 'vaultId', 'scope', 'source', 'securityEpoch', 'rosterEpoch', 'revocationCounter', 'wrappedKeys'], field)
  const dek = Buffer.from(base64Url(key.dek, 32, field + '.dek'), 'base64url')
  const keyId = stringValue(key.keyId, field + '.keyId')
  if (scopeKeyId(dek) !== keyId) {
    dek.fill(0)
    fail('VAULT_PAYLOAD_INVALID', field + '.keyId')
  }
  if (stringValue(key.vaultId, field + '.vaultId') !== vaultId) fail('VAULT_PAYLOAD_INVALID', field + '.vaultId')
  if (!Array.isArray(key.wrappedKeys)) fail('VAULT_PAYLOAD_INVALID', field + '.wrappedKeys')
  return {
    dek,
    keyId,
    vaultId,
    scope: stringValue(key.scope, field + '.scope'),
    source: stringValue(key.source, field + '.source'),
    securityEpoch: integer(key.securityEpoch, field + '.securityEpoch'),
    rosterEpoch: integer(key.rosterEpoch, field + '.rosterEpoch'),
    revocationCounter: integer(key.revocationCounter, field + '.revocationCounter'),
    wrappedKeys: structuredClone(key.wrappedKeys) as ScopeKeyMaterial['wrappedKeys'],
  }
}

function parseState(input: unknown, envelope: VaultEnvelope, now: number): VaultState {
  const payload = record(input, 'payload')
  exactKeys(payload, ['format', 'schemaVersion', 'revision', 'vaultId', 'root', 'device', 'deviceGeneration', 'roster', 'previousRoster', 'scopeKeys'], 'payload')
  if (payload.format !== PAYLOAD_FORMAT || payload.schemaVersion !== KEY_VAULT_SCHEMA_VERSION) fail('UNSUPPORTED_VAULT_SCHEMA', 'schemaVersion')
  if (payload.revision !== envelope.revision || payload.vaultId !== envelope.vaultId) fail('VAULT_PAYLOAD_INVALID', 'revision')
  const rootRecord = record(payload.root, 'root')
  exactKeys(rootRecord, ['rootPublicKey', 'rootPrivateKey'], 'root')
  const root: RootKeyPair = {
    rootPublicKey: stringValue(rootRecord.rootPublicKey, 'root.rootPublicKey'),
    rootPrivateKey: stringValue(rootRecord.rootPrivateKey, 'root.rootPrivateKey'),
  }
  assertPrivatePair(root.rootPrivateKey, root.rootPublicKey, 'Ed25519', 'root')
  const deviceRecord = record(payload.device, 'device')
  exactKeys(deviceRecord, ['deviceId', 'signingPublicKey', 'signingPrivateKey', 'encryptionPublicKey', 'encryptionPrivateKey'], 'device')
  const device: DeviceKeyPair = {
    deviceId: stringValue(deviceRecord.deviceId, 'device.deviceId'),
    signingPublicKey: stringValue(deviceRecord.signingPublicKey, 'device.signingPublicKey'),
    signingPrivateKey: stringValue(deviceRecord.signingPrivateKey, 'device.signingPrivateKey'),
    encryptionPublicKey: stringValue(deviceRecord.encryptionPublicKey, 'device.encryptionPublicKey'),
    encryptionPrivateKey: stringValue(deviceRecord.encryptionPrivateKey, 'device.encryptionPrivateKey'),
  }
  assertPrivatePair(device.signingPrivateKey, device.signingPublicKey, 'Ed25519', 'device.signing')
  assertPrivatePair(device.encryptionPrivateKey, device.encryptionPublicKey, 'X25519', 'device.encryption')
  const deviceGeneration = integer(payload.deviceGeneration, 'deviceGeneration', 1)
  const roster = verifyDeviceRoster(payload.roster, {
    rootPublicKey: root.rootPublicKey,
    expectedVaultId: envelope.vaultId,
    now,
  })
  const rosterDevice = roster.devices.find(entry => entry.deviceId === device.deviceId)
  if (!rosterDevice || rosterDevice.deviceGeneration !== deviceGeneration || rosterDevice.signingPublicKey !== device.signingPublicKey || rosterDevice.encryptionPublicKey !== device.encryptionPublicKey) fail('VAULT_PAYLOAD_INVALID', 'device')
  let previousRoster: DeviceRoster | null = null
  if (payload.previousRoster !== null) {
    // A previous roster is used only to recognize an interrupted publish, never as
    // an encryption-policy fallback. Validate its signature without expiry policy.
    previousRoster = verifyDeviceRoster(payload.previousRoster, {
      rootPublicKey: root.rootPublicKey,
      expectedVaultId: envelope.vaultId,
      now: 1,
    })
    if (previousRoster.rosterEpoch >= roster.rosterEpoch) fail('VAULT_PAYLOAD_INVALID', 'previousRoster')
  }
  if (!Array.isArray(payload.scopeKeys) || payload.scopeKeys.length > 10000) fail('VAULT_PAYLOAD_INVALID', 'scopeKeys')
  const scopeKeys = payload.scopeKeys.map((key, index) => parseScopeKey(key, index, envelope.vaultId))
  const seen = new Set<string>()
  for (const key of scopeKeys) {
    const id = key.scope + '\u0000' + key.source + '\u0000' + key.securityEpoch
    if (seen.has(id) || key.rosterEpoch > roster.rosterEpoch || key.revocationCounter > roster.revocationCounter) fail('VAULT_PAYLOAD_INVALID', 'scopeKeys')
    seen.add(id)
  }
  return {
    revision: envelope.revision,
    vaultId: envelope.vaultId,
    root,
    device,
    deviceGeneration,
    roster: cloneRoster(roster),
    previousRoster: previousRoster ? cloneRoster(previousRoster) : null,
    scopeKeys,
  }
}

function sealState(state: VaultState, key: Buffer, kdf: KdfParameters): string {
  const nonce = randomBytes(12).toString('base64url')
  const header = {
    format: KEY_VAULT_FORMAT,
    schemaVersion: KEY_VAULT_SCHEMA_VERSION,
    vaultId: state.vaultId,
    revision: state.revision,
    kdf,
    encryption: { algorithm: 'aes-256-gcm' as const, nonce },
  }
  const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'))
  cipher.setAAD(Buffer.from(canonical(header)))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(serializeState(state)))), cipher.final()])
  const envelope: VaultEnvelope = {
    ...header,
    ciphertext: ciphertext.toString('base64url'),
    authTag: cipher.getAuthTag().toString('base64url'),
  }
  return JSON.stringify(envelope, null, 2) + '\n'
}

function parseEnvelope(input: unknown): VaultEnvelope {
  const envelope = record(input, 'envelope')
  exactKeys(envelope, ['format', 'schemaVersion', 'vaultId', 'revision', 'kdf', 'encryption', 'ciphertext', 'authTag'], 'envelope')
  if (envelope.format !== KEY_VAULT_FORMAT || envelope.schemaVersion !== KEY_VAULT_SCHEMA_VERSION) fail('UNSUPPORTED_VAULT_SCHEMA', 'schemaVersion')
  const encryption = record(envelope.encryption, 'encryption')
  exactKeys(encryption, ['algorithm', 'nonce'], 'encryption')
  if (encryption.algorithm !== 'aes-256-gcm') fail('UNSUPPORTED_VAULT_CIPHER', 'encryption.algorithm')
  if (typeof envelope.ciphertext !== 'string' || !envelope.ciphertext.length || envelope.ciphertext.length > MAX_VAULT_BYTES * 2) fail('VAULT_PAYLOAD_INVALID', 'ciphertext')
  const ciphertext = envelope.ciphertext
  if (!/^[A-Za-z0-9_-]+$/u.test(ciphertext) || Buffer.from(ciphertext, 'base64url').toString('base64url') !== ciphertext) fail('VAULT_PAYLOAD_INVALID', 'ciphertext')
  return {
    format: KEY_VAULT_FORMAT,
    schemaVersion: KEY_VAULT_SCHEMA_VERSION,
    vaultId: stringValue(envelope.vaultId, 'vaultId'),
    revision: integer(envelope.revision, 'revision'),
    kdf: parseKdf(envelope.kdf),
    encryption: { algorithm: 'aes-256-gcm', nonce: base64Url(encryption.nonce, 12, 'encryption.nonce') },
    ciphertext,
    authTag: base64Url(envelope.authTag, 16, 'authTag'),
  }
}

async function readRegular(filePath: string, maximum: number, privateFile: boolean): Promise<Buffer> {
  const stat = await lstat(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) fail(privateFile ? 'VAULT_FILE_INVALID' : 'ROSTER_FILE_INVALID', filePath)
  if (privateFile && (stat.mode & 0o777) !== 0o600) fail('VAULT_FILE_PERMISSIONS', filePath)
  return readFile(filePath)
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

async function atomicWrite(filePath: string, data: string, mode: number): Promise<void> {
  const temporary = filePath + '.' + process.pid + '.' + randomBytes(12).toString('base64url') + '.tmp'
  let handle
  try {
    handle = await open(temporary, 'wx', mode)
    await handle.writeFile(data, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, filePath)
    await chmod(filePath, mode)
    await syncDirectory(path.dirname(filePath))
  } catch (error) {
    try { await handle?.close() } catch {}
    try { await unlink(temporary) } catch {}
    throw error
  }
}

function rosterBytes(roster: DeviceRoster): string {
  return JSON.stringify(roster, null, 2) + '\n'
}

function rosterInputs(roster: DeviceRoster): RosterDeviceInput[] {
  return roster.devices.map(entry => ({
    device: {
      deviceId: entry.deviceId,
      signingPublicKey: entry.signingPublicKey,
      encryptionPublicKey: entry.encryptionPublicKey,
    },
    deviceGeneration: entry.deviceGeneration,
    scope: entry.scope,
    status: entry.status,
  }))
}

function latestKeys(keys: ScopeKeyMaterial[]): Map<string, ScopeKeyMaterial> {
  const latest = new Map<string, ScopeKeyMaterial>()
  for (const key of keys) {
    const id = key.scope + '\u0000' + key.source
    if ((latest.get(id)?.securityEpoch ?? -1) < key.securityEpoch) latest.set(id, key)
  }
  return latest
}

function zeroState(state: VaultState): void {
  for (const key of state.scopeKeys) key.dek.fill(0)
}

export class KeyVault {
  private state: VaultState
  private readonly masterKey: Buffer
  private readonly kdf: KdfParameters
  private readonly clock: () => number
  private lastVaultBytes: string
  private lastRosterBytes: string
  private tail: Promise<void> = Promise.resolve()
  private closing = false
  private closed = false

  readonly directory: string
  readonly vaultPath: string
  readonly rosterPath: string

  private constructor(options: {
    directory: string
    state: VaultState
    masterKey: Buffer
    kdf: KdfParameters
    now?: number
    vaultBytes: string
    rosterBytes: string
  }) {
    this.directory = options.directory
    this.vaultPath = path.join(options.directory, KEY_VAULT_FILENAME)
    this.rosterPath = path.join(options.directory, DEVICE_ROSTER_FILENAME)
    this.state = options.state
    this.masterKey = options.masterKey
    this.kdf = options.kdf
    this.clock = options.now === undefined ? Date.now : () => options.now as number
    this.lastVaultBytes = options.vaultBytes
    this.lastRosterBytes = options.rosterBytes
  }

  static async getOrCreateIdentity(options: KeyVaultOptions): Promise<KeyVaultOpenResult> {
    if (!options || typeof options.directory !== 'string' || !options.directory) fail('INVALID_INPUT', 'directory')
    const directory = path.resolve(options.directory)
    const vaultPath = path.join(directory, KEY_VAULT_FILENAME)
    const rosterPath = path.join(directory, DEVICE_ROSTER_FILENAME)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const hasVault = await pathExists(vaultPath)
    const hasRoster = await pathExists(rosterPath)
    if (hasVault) {
      if (options.recoverySecret === undefined) fail('RECOVERY_SECRET_REQUIRED', 'recoverySecret')
      const vaultBytes = (await readRegular(vaultPath, MAX_VAULT_BYTES, true)).toString('utf8')
      let envelope: VaultEnvelope
      try {
        envelope = parseEnvelope(JSON.parse(vaultBytes))
      } catch (error) {
        if (error instanceof KeyVaultError) throw error
        fail('VAULT_PAYLOAD_INVALID', 'envelope')
      }
      const secret = recoverySecret(options.recoverySecret)
      const masterKey = await deriveKey(secret, envelope.kdf)
      let state: VaultState
      try {
        const { ciphertext, authTag, ...header } = envelope
        const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(envelope.encryption.nonce, 'base64url'))
        decipher.setAAD(Buffer.from(canonical(header)))
        decipher.setAuthTag(Buffer.from(authTag, 'base64url'))
        const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()])
        state = parseState(JSON.parse(plaintext.toString('utf8')), envelope, options.now ?? Date.now())
      } catch (error) {
        masterKey.fill(0)
        if (error instanceof KeyVaultError && !['VAULT_PAYLOAD_INVALID'].includes(error.code)) throw error
        fail('VAULT_AUTHENTICATION_FAILED', 'recoverySecret', { cause: error })
      }
      if (options.deviceId !== undefined && options.deviceId !== state.device.deviceId) {
        masterKey.fill(0)
        zeroState(state)
        fail('DEVICE_ID_MISMATCH', 'deviceId')
      }
      let currentRosterBytes: string | null = null
      if (hasRoster) currentRosterBytes = (await readRegular(rosterPath, MAX_ROSTER_BYTES, false)).toString('utf8')
      const currentBytes = rosterBytes(state.roster)
      if (currentRosterBytes !== currentBytes) {
        let publishCurrent = currentRosterBytes === null
          ? state.previousRoster === null
          : state.previousRoster !== null && currentRosterBytes === rosterBytes(state.previousRoster)
        if (!publishCurrent && currentRosterBytes !== null) {
          // Preserve signature-specific errors for public-file tampering. A mere
          // formatting difference of the same signed roster is safe to normalize.
          try {
            const publicRoster = verifyDeviceRoster(JSON.parse(currentRosterBytes), {
              rootPublicKey: state.root.rootPublicKey,
              expectedVaultId: state.vaultId,
              now: options.now ?? Date.now(),
            })
            publishCurrent = canonical(publicRoster) === canonical(state.roster)
          } catch (error) {
            masterKey.fill(0)
            zeroState(state)
            throw error
          }
        }
        if (!publishCurrent) {
          masterKey.fill(0)
          zeroState(state)
          fail('ROSTER_VAULT_MISMATCH', 'roster')
        }
        // This also repairs a crash after the private commit but before the
        // matching public-roster rename (recognized via previousRoster).
        await atomicWrite(rosterPath, currentBytes, 0o644)
        currentRosterBytes = currentBytes
      }
      const vault = new KeyVault({
        directory, state, masterKey, kdf: envelope.kdf, now: options.now,
        vaultBytes, rosterBytes: currentRosterBytes,
      })
      return { vault, identity: cloneIdentity(state), created: false }
    }
    if (hasRoster) fail('ORPHANED_DEVICE_ROSTER', 'roster')
    if (options.deviceId === undefined) fail('DEVICE_ID_REQUIRED', 'deviceId')

    const generatedSecret = randomBytes(32).toString('base64url')
    const secret = recoverySecret(options.recoverySecret ?? generatedSecret)
    const kdf = newKdf()
    const masterKey = await deriveKey(secret, kdf)
    const root = generateRootKeyPair()
    const device = generateDeviceKeyPair(options.deviceId)
    const vaultId = 'vault:' + randomBytes(16).toString('base64url')
    const now = options.now ?? Date.now()
    const notAfter = options.notAfter ?? now + DEFAULT_ROSTER_TTL_MS
    const roster = createDeviceRoster({
      root,
      vaultId,
      rosterEpoch: 1,
      revocationCounter: 0,
      notAfter,
      devices: [{ device, deviceGeneration: 1, scope: options.scope ?? DEFAULT_SCOPE }],
    })
    const state: VaultState = {
      revision: 1, vaultId, root, device, deviceGeneration: 1,
      roster, previousRoster: null, scopeKeys: [],
    }
    const encrypted = sealState(state, masterKey, kdf)
    const publicRoster = rosterBytes(roster)
    try {
      await atomicWrite(vaultPath, encrypted, 0o600)
      await atomicWrite(rosterPath, publicRoster, 0o644)
    } catch (error) {
      try { await unlink(vaultPath) } catch {}
      try { await unlink(rosterPath) } catch {}
      masterKey.fill(0)
      zeroState(state)
      throw new KeyVaultError('VAULT_CREATE_FAILED', undefined, { cause: error })
    }
    const vault = new KeyVault({
      directory, state, masterKey, kdf, now: options.now,
      vaultBytes: encrypted, rosterBytes: publicRoster,
    })
    return { vault, identity: cloneIdentity(state), created: true, recoverySecret: secret }
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing || this.closed) return Promise.reject(new KeyVaultError('VAULT_CLOSED'))
    const result = this.tail.then(operation, operation)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  private now(override?: number): number {
    const value = override ?? this.clock()
    if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_INPUT', 'now')
    return value
  }

  private async assertUnchanged(): Promise<void> {
    const vaultBytes = (await readRegular(this.vaultPath, MAX_VAULT_BYTES, true)).toString('utf8')
    const publicBytes = (await readRegular(this.rosterPath, MAX_ROSTER_BYTES, false)).toString('utf8')
    if (vaultBytes !== this.lastVaultBytes || publicBytes !== this.lastRosterBytes) fail('VAULT_CONCURRENT_MODIFICATION')
  }

  private async commit(next: VaultState): Promise<void> {
    await this.assertUnchanged()
    const encrypted = sealState(next, this.masterKey, this.kdf)
    const publicRoster = rosterBytes(next.roster)
    const previousVault = this.lastVaultBytes
    const previousRoster = this.lastRosterBytes
    try {
      await atomicWrite(this.vaultPath, encrypted, 0o600)
      await atomicWrite(this.rosterPath, publicRoster, 0o644)
    } catch (error) {
      try {
        await atomicWrite(this.vaultPath, previousVault, 0o600)
        await atomicWrite(this.rosterPath, previousRoster, 0o644)
      } catch (rollbackError) {
        this.closed = true
        throw new KeyVaultError('VAULT_COMMIT_INCOMPLETE', undefined, { cause: { error, rollbackError } })
      }
      zeroState(next)
      throw new KeyVaultError('VAULT_COMMIT_FAILED', undefined, { cause: error })
    }
    zeroState(this.state)
    this.state = next
    this.lastVaultBytes = encrypted
    this.lastRosterBytes = publicRoster
  }

  getOrCreateIdentity(): KeyVaultIdentity {
    if (this.closed) fail('VAULT_CLOSED')
    return cloneIdentity(this.state)
  }

  getRoster(options: { now?: number } = {}): DeviceRoster {
    if (this.closed) fail('VAULT_CLOSED')
    return cloneRoster(verifyDeviceRoster(this.state.roster, {
      rootPublicKey: this.state.root.rootPublicKey,
      expectedVaultId: this.state.vaultId,
      now: this.now(options.now),
    }))
  }

  getScopeKey(input: GetScopeKeyInput): Promise<ScopeKeyMaterial> {
    return this.run(async () => {
      const existing = this.state.scopeKeys
        .filter(key => key.scope === input.scope && key.source === input.source)
        .sort((a, b) => a.securityEpoch - b.securityEpoch)
      const latest = existing.at(-1)
      if (input.securityEpoch !== undefined) {
        const exact = existing.find(key => key.securityEpoch === input.securityEpoch)
        if (exact) return cloneScopeKey(exact)
        if (latest && input.securityEpoch <= latest.securityEpoch) fail('SCOPE_KEY_NOT_FOUND', 'securityEpoch')
      }
      if (latest && input.securityEpoch === undefined && latest.rosterEpoch === this.state.roster.rosterEpoch && latest.revocationCounter === this.state.roster.revocationCounter) return cloneScopeKey(latest)
      const now = this.now(input.now)
      const nextKey = latest
        ? rotateE2eeScopeKey({
            previousKey: latest,
            roster: this.state.roster,
            rootPublicKey: this.state.root.rootPublicKey,
            securityEpoch: input.securityEpoch ?? latest.securityEpoch + 1,
            reason: 'scheduled',
            recipients: input.recipients,
            now,
          })
        : createE2eeScopeKey({
            roster: this.state.roster,
            rootPublicKey: this.state.root.rootPublicKey,
            scope: input.scope,
            source: input.source,
            securityEpoch: input.securityEpoch ?? 1,
            recipients: input.recipients,
            now,
          })
      const next: VaultState = {
        ...this.state,
        revision: this.state.revision + 1,
        roster: cloneRoster(this.state.roster),
        previousRoster: this.state.previousRoster ? cloneRoster(this.state.previousRoster) : null,
        scopeKeys: [...this.state.scopeKeys.map(cloneScopeKey), nextKey],
      }
      await this.commit(next)
      return cloneScopeKey(nextKey)
    })
  }

  rotateScopeKey(input: RotateScopeKeyInput): Promise<ScopeKeyMaterial> {
    return this.run(async () => {
      const owned = this.state.scopeKeys.find(key => key.scope === input.previousKey.scope && key.source === input.previousKey.source && key.securityEpoch === input.previousKey.securityEpoch)
      if (!owned || !owned.dek.equals(input.previousKey.dek) || owned.keyId !== input.previousKey.keyId) fail('UNKNOWN_PREVIOUS_KEY', 'previousKey')
      const reason = input.reason ?? 'scheduled'
      if (reason !== 'scheduled') {
        const requiredRosterEpoch = owned.rosterEpoch + 1
        if (this.state.roster.rosterEpoch < requiredRosterEpoch) fail('ROSTER_ROTATION_REQUIRED', 'rosterEpoch')
      }
      const nextKey = rotateE2eeScopeKey({
        previousKey: owned,
        roster: this.state.roster,
        rootPublicKey: this.state.root.rootPublicKey,
        securityEpoch: input.securityEpoch ?? owned.securityEpoch + 1,
        reason,
        recipients: input.recipients,
        now: this.now(input.now),
      })
      const next: VaultState = {
        ...this.state,
        revision: this.state.revision + 1,
        roster: cloneRoster(this.state.roster),
        previousRoster: this.state.previousRoster ? cloneRoster(this.state.previousRoster) : null,
        scopeKeys: [...this.state.scopeKeys.map(cloneScopeKey), nextKey],
      }
      await this.commit(next)
      return cloneScopeKey(nextKey)
    })
  }

  private async commitRoster(roster: DeviceRoster, reason: RotationReason, now: number): Promise<void> {
    verifyDeviceRoster(roster, {
      rootPublicKey: this.state.root.rootPublicKey,
      expectedVaultId: this.state.vaultId,
      now,
      minimumRosterEpoch: this.state.roster.rosterEpoch + 1,
      minimumRevocationCounter: this.state.roster.revocationCounter,
    })
    const replacements = new Map<string, ScopeKeyMaterial>()
    for (const [id, previousKey] of latestKeys(this.state.scopeKeys)) {
      const hasRecipients = roster.devices.some(entry => entry.status === 'active' && entry.scope === previousKey.scope)
      if (!hasRecipients) continue
      replacements.set(id, rotateE2eeScopeKey({
        previousKey,
        roster,
        rootPublicKey: this.state.root.rootPublicKey,
        securityEpoch: previousKey.securityEpoch + 1,
        reason,
        now,
      }))
    }
    const next: VaultState = {
      ...this.state,
      revision: this.state.revision + 1,
      roster: cloneRoster(roster),
      previousRoster: cloneRoster(this.state.roster),
      // Keep every historical DEK for explicitly authorized historical reads.
      scopeKeys: [
        ...this.state.scopeKeys.map(cloneScopeKey),
        ...[...replacements.values()].map(cloneScopeKey),
      ],
    }
    await this.commit(next)
  }

  addDevice(input: AddDeviceInput): Promise<DeviceRoster> {
    return this.run(async () => {
      const now = this.now(input.now)
      const generation = input.deviceGeneration ?? 1
      const entries = rosterInputs(this.state.roster)
      const index = entries.findIndex(entry => entry.device.deviceId === input.device.deviceId)
      if (index >= 0) {
        if (input.device.deviceId === this.state.device.deviceId) fail('CURRENT_DEVICE_IDENTITY_IMMUTABLE', 'deviceId')
        if (generation <= entries[index].deviceGeneration) fail('DEVICE_GENERATION_NOT_ADVANCED', 'deviceGeneration')
        entries[index] = { device: input.device, deviceGeneration: generation, scope: input.scope ?? entries[index].scope, status: input.status ?? 'active' }
      } else {
        entries.push({ device: input.device, deviceGeneration: generation, scope: input.scope ?? this.state.roster.devices[0]?.scope ?? DEFAULT_SCOPE, status: input.status ?? 'active' })
      }
      const roster = createDeviceRoster({
        root: this.state.root,
        vaultId: this.state.vaultId,
        rosterEpoch: this.state.roster.rosterEpoch + 1,
        revocationCounter: this.state.roster.revocationCounter,
        notAfter: input.notAfter ?? now + DEFAULT_ROSTER_TTL_MS,
        devices: entries,
      })
      await this.commitRoster(roster, index >= 0 ? 'device-generation' : 'scheduled', now)
      return cloneRoster(roster)
    })
  }

  revokeDevice(input: RevokeDeviceInput | string): Promise<DeviceRoster> {
    return this.run(async () => {
      const normalized = typeof input === 'string' ? { deviceId: input } : input
      const now = this.now(normalized.now)
      const entries = rosterInputs(this.state.roster)
      const entry = entries.find(candidate => candidate.device.deviceId === normalized.deviceId)
      if (!entry) fail('UNKNOWN_DEVICE', 'deviceId')
      if (entry.status !== 'revoked') entry.status = 'revoked'
      const roster = createDeviceRoster({
        root: this.state.root,
        vaultId: this.state.vaultId,
        rosterEpoch: this.state.roster.rosterEpoch + 1,
        revocationCounter: this.state.roster.revocationCounter + 1,
        notAfter: normalized.notAfter ?? now + DEFAULT_ROSTER_TTL_MS,
        devices: entries,
      })
      await this.commitRoster(roster, 'revocation', now)
      return cloneRoster(roster)
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closing = true
    await this.tail
    zeroState(this.state)
    this.masterKey.fill(0)
    this.closed = true
  }
}

/** Create a vault or reopen one. The recovery secret appears only on creation. */
export async function getOrCreateIdentity(options: KeyVaultOptions): Promise<KeyVaultOpenResult> {
  return KeyVault.getOrCreateIdentity(options)
}

/** Read the independent public roster without decrypting the private vault. */
export async function readPublicDeviceRoster(options: {
  directory: string
  rootPublicKey: string
  now?: number
  expectedVaultId?: string
  minimumRosterEpoch?: number
  minimumRevocationCounter?: number
}): Promise<DeviceRoster> {
  const filePath = path.join(path.resolve(options.directory), DEVICE_ROSTER_FILENAME)
  const data = (await readRegular(filePath, MAX_ROSTER_BYTES, false)).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch (error) {
    throw new KeyVaultError('ROSTER_FILE_INVALID', 'roster', { cause: error })
  }
  return verifyDeviceRoster(parsed, {
    rootPublicKey: options.rootPublicKey,
    now: options.now,
    expectedVaultId: options.expectedVaultId,
    minimumRosterEpoch: options.minimumRosterEpoch,
    minimumRevocationCounter: options.minimumRevocationCounter,
  })
}
