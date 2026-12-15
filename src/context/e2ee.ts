import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'

export const E2EE_SCHEMA_VERSION = 1 as const
export const DEVICE_ROSTER_FORMAT = 'DeviceRoster' as const
export const ENCRYPTED_SYNC_ENVELOPE_FORMAT = 'SyncEnvelope' as const
export const E2EE_ALGORITHM = Object.freeze({
  payload: 'aes-256-gcm',
  wrapping: 'x25519-hkdf-sha256+aes-256-gcm',
  deviceSignature: 'ed25519',
  rootSignature: 'ed25519',
})

/**
 * Explicit security boundaries. Relay metadata is routing data, not authenticated
 * plaintext. No cryptography here can hide network metadata or recall a copy that
 * a recipient has already decrypted, exported, photographed, or backed up.
 */
export const E2EE_SECURITY_SEMANTICS = Object.freeze({
  revocation: 'A revoked or demoted device receives no wrapping for newly rotated security epochs; old ciphertext and old DEKs are not retroactively secret.',
  rotation: 'Revocation, demotion, mode downgrade, and device-generation changes require a newer signed roster and a newer securityEpoch with a fresh random DEK.',
  rosterExpiry: 'A roster is rejected after notAfter. There is no unsigned or expired-roster fallback.',
  replay: 'eventId and nonce replay are rejected only when a ReplayGuard is supplied; the guard must be persisted atomically with sync application for restart safety.',
  offlinePlaintext: 'Previously downloaded or exported plaintext is irrevocable.',
  relayVisibleMetadata: Object.freeze([
    'eventId and origin (vaultId, deviceId, deviceGeneration, sourceId)',
    'scope, source, securityEpoch, rosterEpoch, nonce, payloadHash, bindingHash, keyId',
    'recipient device ids/generations and X25519 wrapping metadata',
    'ciphertext length, authentication tags, algorithms, and Ed25519 signature',
    'payloadHash can confirm guesses about low-entropy canonical payloads',
  ]),
  unavoidableDisclosures: Object.freeze([
    'relay/network observers can learn source and destination IP addresses',
    'connection and message timing, ordering, frequency, and traffic patterns',
    'ciphertext and packet sizes; plaintext length is only obscured by the small AEAD overhead unless padding is added separately',
  ]),
})

export type DeviceStatus = 'active' | 'revoked' | 'suspended'

export interface RootKeyPair {
  rootPublicKey: string
  rootPrivateKey: string
}

export interface DevicePublicKeys {
  deviceId: string
  signingPublicKey: string
  encryptionPublicKey: string
}

export interface DeviceKeyPair extends DevicePublicKeys {
  signingPrivateKey: string
  encryptionPrivateKey: string
}

export interface DeviceRosterEntry {
  deviceId: string
  deviceGeneration: number
  scope: string
  rosterEpoch: number
  revocationCounter: number
  notAfter: number
  status: DeviceStatus
  signingPublicKey: string
  encryptionPublicKey: string
}

export interface DeviceRoster {
  format: typeof DEVICE_ROSTER_FORMAT
  schemaVersion: typeof E2EE_SCHEMA_VERSION
  vaultId: string
  rootPublicKey: string
  rosterEpoch: number
  revocationCounter: number
  notAfter: number
  devices: DeviceRosterEntry[]
  signature: string
}

export interface RosterVerificationOptions {
  rootPublicKey: string
  now?: number
  expectedVaultId?: string
  minimumRosterEpoch?: number
  minimumRevocationCounter?: number
}

export interface RosterDeviceInput {
  /** Only recipient public keys are needed to author a roster. */
  device: DevicePublicKeys
  deviceGeneration: number
  scope: string
  status?: DeviceStatus
}

export interface CreateDeviceRosterInput {
  root: RootKeyPair
  vaultId: string
  rosterEpoch: number
  revocationCounter: number
  notAfter: number
  devices: RosterDeviceInput[]
}

export interface ScopeKeyMaterial {
  /** Secret key material: never serialize this object into a SyncEnvelope or BackupManifest. */
  dek: Buffer
  keyId: string
  vaultId: string
  scope: string
  source: string
  securityEpoch: number
  rosterEpoch: number
  revocationCounter: number
  wrappedKeys: WrappedDek[]
}

export interface WrappedDek {
  keyId: string
  vaultId: string
  scope: string
  source: string
  securityEpoch: number
  rosterEpoch: number
  deviceId: string
  deviceGeneration: number
  recipientPublicKey: string
  ephemeralPublicKey: string
  salt: string
  nonce: string
  wrappedDek: string
  authTag: string
}

export interface SyncOrigin {
  vaultId: string
  deviceId: string
  deviceGeneration: number
  sourceId: string
}

export interface SyncEvent {
  eventId: string
  origin: SyncOrigin
  payloadHash?: string
  payload: unknown
  [key: string]: unknown
}

export interface EncryptedSyncEnvelope {
  format: typeof ENCRYPTED_SYNC_ENVELOPE_FORMAT
  schemaVersion: typeof E2EE_SCHEMA_VERSION
  eventId: string
  origin: SyncOrigin
  scope: string
  source: string
  securityEpoch: number
  rosterEpoch: number
  nonce: string
  payloadHash: string
  bindingHash: string
  keyId: string
  wrappedKeys: WrappedDek[]
  ciphertext: string
  authTag: string
  security: {
    encryption: 'aes-256-gcm'
    keyWrapping: 'x25519-hkdf-sha256'
    signature: 'ed25519'
  }
  signature: string
}

export interface EnvelopeVerificationOptions extends RosterVerificationOptions {
  roster: DeviceRoster
  expectedScope?: string
  expectedSource?: string
  expectedSecurityEpoch?: number
  expectedRosterEpoch?: number
}

export interface ReplayIdentity {
  eventId: string
  nonce: string
}

export interface ReplayGuard {
  checkAndRecord(identity: ReplayIdentity): void
}

export interface DecryptSyncEnvelopeOptions extends EnvelopeVerificationOptions {
  device: DeviceKeyPair
  deviceGeneration: number
  replayGuard?: ReplayGuard
}

interface CloneState {
  seen: Set<object>
  nodes: number
}

export class E2eeError extends Error {
  readonly code: string
  readonly field?: string

  constructor(code: string, field?: string) {
    super(code)
    this.name = 'E2eeError'
    this.code = code
    if (field) this.field = field
  }
}

function fail(code: string, field?: string): never {
  throw new E2eeError(code, field)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function cloneJson(value: unknown, state: CloneState = { seen: new Set(), nodes: 0 }, depth = 0): unknown {
  if (++state.nodes > 20000 || depth > 50) fail('INVALID_INPUT', 'input')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('INVALID_INPUT', 'input')
    return value
  }
  if (typeof value === 'string') {
    const wellFormed = (value as string & { isWellFormed?: () => boolean }).isWellFormed
    if ((wellFormed && !wellFormed.call(value)) || value.includes('\u0000')) fail('INVALID_INPUT', 'input')
    return value
  }
  if (typeof value !== 'object' || state.seen.has(value)) fail('INVALID_INPUT', 'input')
  state.seen.add(value)
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) fail('INVALID_INPUT', 'input')
    const result = value.map(item => cloneJson(item, state, depth + 1))
    state.seen.delete(value)
    return result
  }
  if (!isPlainObject(value)) fail('INVALID_INPUT', 'input')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const result: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(value).sort()) {
    if (typeof key !== 'string') fail('INVALID_INPUT', 'input')
    const descriptor = descriptors[key]
    if (['__proto__', 'constructor', 'prototype'].includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail('INVALID_INPUT', key)
    result[key] = cloneJson(descriptor.value, state, depth + 1)
  }
  state.seen.delete(value)
  return result
}

function canonical(value: unknown): string {
  return JSON.stringify(cloneJson(value))
}

function sha256(value: unknown): string {
  return createHash('sha256').update(Buffer.isBuffer(value) ? value : canonical(value)).digest('hex')
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Buffer.isBuffer(value) && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.length || value.length > 512 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) fail('INVALID_INPUT', field)
  return value
}

function integer(value: unknown, field: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) fail('INVALID_INPUT', field)
  return value as number
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[], field: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail('INVALID_INPUT', field + '.' + key)
  for (const key of required) if (!Object.hasOwn(value, key)) fail('INVALID_INPUT', field + '.' + key)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail('INVALID_INPUT', field)
  return value
}

function base64Url(value: unknown, bytes: number, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) fail('INVALID_INPUT', field)
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.length !== bytes || decoded.toString('base64url') !== value) fail('INVALID_INPUT', field)
  return value
}

function hexHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('INVALID_INPUT', field)
  return value
}

function variableBase64Url(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) fail('INVALID_INPUT', field)
  const decoded = Buffer.from(value, 'base64url')
  if (!decoded.length || decoded.toString('base64url') !== value) fail('INVALID_INPUT', field)
  return value
}

function publicKey(raw: string, curve: 'Ed25519' | 'X25519'): KeyObject {
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: curve, x: raw }, format: 'jwk' })
  } catch {
    return fail('INVALID_PUBLIC_KEY', curve)
  }
}

function privateKey(raw: string, rawPublic: string, curve: 'Ed25519' | 'X25519'): KeyObject {
  try {
    return createPrivateKey({ key: { kty: 'OKP', crv: curve, d: raw, x: rawPublic }, format: 'jwk' })
  } catch {
    return fail('INVALID_PRIVATE_KEY', curve)
  }
}

function generateOkp(curve: 'ed25519' | 'x25519'): { publicKey: string, privateKey: string } {
  const pair = curve === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('x25519')
  const publicJwk = pair.publicKey.export({ format: 'jwk' })
  const privateJwk = pair.privateKey.export({ format: 'jwk' })
  if (!publicJwk.x || !privateJwk.d) fail('KEY_GENERATION_FAILED', curve)
  return { publicKey: publicJwk.x, privateKey: privateJwk.d }
}

function assertMatchingPair(privateRaw: string, publicRaw: string, curve: 'Ed25519' | 'X25519'): void {
  base64Url(privateRaw, 32, 'privateKey')
  base64Url(publicRaw, 32, 'publicKey')
  const derived = privateKey(privateRaw, publicRaw, curve)
  let actual: string | undefined
  try {
    actual = createPublicKey(derived).export({ format: 'jwk' }).x
  } catch {
    fail('INVALID_PRIVATE_KEY', curve)
  }
  if (actual !== publicRaw) fail('KEY_PAIR_MISMATCH', curve)
}

export function generateRootKeyPair(): RootKeyPair {
  const pair = generateOkp('ed25519')
  return Object.freeze({ rootPublicKey: pair.publicKey, rootPrivateKey: pair.privateKey })
}

export function generateDeviceKeyPair(deviceId: string): DeviceKeyPair {
  identifier(deviceId, 'deviceId')
  const signing = generateOkp('ed25519')
  const encryption = generateOkp('x25519')
  return Object.freeze({
    deviceId,
    signingPublicKey: signing.publicKey,
    signingPrivateKey: signing.privateKey,
    encryptionPublicKey: encryption.publicKey,
    encryptionPrivateKey: encryption.privateKey,
  })
}

function rosterBody(roster: Omit<DeviceRoster, 'signature'>): string {
  return canonical(roster)
}

function rosterSignatureInput(body: string): Buffer {
  return Buffer.concat([Buffer.from('agentos-device-roster-signature-v1\0'), Buffer.from(body)])
}

export function createDeviceRoster(input: CreateDeviceRosterInput): DeviceRoster {
  const data = record(cloneJson(input), 'input')
  exactKeys(data, ['root', 'vaultId', 'rosterEpoch', 'revocationCounter', 'notAfter', 'devices'], ['root', 'vaultId', 'rosterEpoch', 'revocationCounter', 'notAfter', 'devices'], 'input')
  const root = record(data.root, 'root')
  exactKeys(root, ['rootPublicKey', 'rootPrivateKey'], ['rootPublicKey', 'rootPrivateKey'], 'root')
  const rootPublicKey = base64Url(root.rootPublicKey, 32, 'root.rootPublicKey')
  const rootPrivateKey = base64Url(root.rootPrivateKey, 32, 'root.rootPrivateKey')
  assertMatchingPair(rootPrivateKey, rootPublicKey, 'Ed25519')
  const vaultId = identifier(data.vaultId, 'vaultId')
  const rosterEpoch = integer(data.rosterEpoch, 'rosterEpoch')
  const revocationCounter = integer(data.revocationCounter, 'revocationCounter')
  const notAfter = integer(data.notAfter, 'notAfter', 1)
  if (!Array.isArray(data.devices) || data.devices.length < 1 || data.devices.length > 10000) fail('INVALID_INPUT', 'devices')
  const seen = new Set<string>()
  const devices: DeviceRosterEntry[] = data.devices.map((raw, index) => {
    const entry = record(raw, 'devices.' + index)
    exactKeys(entry, ['device', 'deviceGeneration', 'scope', 'status'], ['device', 'deviceGeneration', 'scope'], 'devices.' + index)
    const device = record(entry.device, 'devices.' + index + '.device')
    const deviceId = identifier(device.deviceId, 'devices.' + index + '.deviceId')
    if (seen.has(deviceId)) fail('DUPLICATE_DEVICE', deviceId)
    seen.add(deviceId)
    const status = entry.status ?? 'active'
    if (!['active', 'revoked', 'suspended'].includes(status as string)) fail('INVALID_INPUT', 'devices.' + index + '.status')
    const signingPublicKey = base64Url(device.signingPublicKey, 32, 'devices.' + index + '.signingPublicKey')
    const encryptionPublicKey = base64Url(device.encryptionPublicKey, 32, 'devices.' + index + '.encryptionPublicKey')
    return {
      deviceId,
      deviceGeneration: integer(entry.deviceGeneration, 'devices.' + index + '.deviceGeneration', 1),
      scope: identifier(entry.scope, 'devices.' + index + '.scope'),
      rosterEpoch,
      revocationCounter,
      notAfter,
      status: status as DeviceStatus,
      signingPublicKey,
      encryptionPublicKey,
    }
  }).sort((a, b) => a.deviceId.localeCompare(b.deviceId))
  const unsigned: Omit<DeviceRoster, 'signature'> = {
    format: DEVICE_ROSTER_FORMAT,
    schemaVersion: E2EE_SCHEMA_VERSION,
    vaultId,
    rootPublicKey,
    rosterEpoch,
    revocationCounter,
    notAfter,
    devices,
  }
  const signature = sign(null, rosterSignatureInput(rosterBody(unsigned)), privateKey(rootPrivateKey, rootPublicKey, 'Ed25519')).toString('base64url')
  return deepFreeze({ ...unsigned, signature })
}

function normalizeRoster(input: unknown): DeviceRoster {
  const roster = record(cloneJson(input), 'roster')
  exactKeys(roster,
    ['format', 'schemaVersion', 'vaultId', 'rootPublicKey', 'rosterEpoch', 'revocationCounter', 'notAfter', 'devices', 'signature'],
    ['format', 'schemaVersion', 'vaultId', 'rootPublicKey', 'rosterEpoch', 'revocationCounter', 'notAfter', 'devices', 'signature'], 'roster')
  if (roster.format !== DEVICE_ROSTER_FORMAT || roster.schemaVersion !== E2EE_SCHEMA_VERSION) fail('UNSUPPORTED_ROSTER', 'schemaVersion')
  const vaultId = identifier(roster.vaultId, 'roster.vaultId')
  const rootPublicKey = base64Url(roster.rootPublicKey, 32, 'roster.rootPublicKey')
  const rosterEpoch = integer(roster.rosterEpoch, 'roster.rosterEpoch')
  const revocationCounter = integer(roster.revocationCounter, 'roster.revocationCounter')
  const notAfter = integer(roster.notAfter, 'roster.notAfter', 1)
  const signature = base64Url(roster.signature, 64, 'roster.signature')
  if (!Array.isArray(roster.devices) || roster.devices.length < 1) fail('INVALID_INPUT', 'roster.devices')
  const seen = new Set<string>()
  const devices = roster.devices.map((raw, index) => {
    const entry = record(raw, 'roster.devices.' + index)
    exactKeys(entry,
      ['deviceId', 'deviceGeneration', 'scope', 'rosterEpoch', 'revocationCounter', 'notAfter', 'status', 'signingPublicKey', 'encryptionPublicKey'],
      ['deviceId', 'deviceGeneration', 'scope', 'rosterEpoch', 'revocationCounter', 'notAfter', 'status', 'signingPublicKey', 'encryptionPublicKey'], 'roster.devices.' + index)
    const deviceId = identifier(entry.deviceId, 'roster.devices.' + index + '.deviceId')
    if (seen.has(deviceId)) fail('DUPLICATE_DEVICE', deviceId)
    seen.add(deviceId)
    if (entry.rosterEpoch !== rosterEpoch || entry.revocationCounter !== revocationCounter || entry.notAfter !== notAfter) fail('ROSTER_ENTRY_BINDING_MISMATCH', deviceId)
    if (!['active', 'revoked', 'suspended'].includes(entry.status as string)) fail('INVALID_INPUT', 'roster.devices.' + index + '.status')
    return {
      deviceId,
      deviceGeneration: integer(entry.deviceGeneration, 'roster.devices.' + index + '.deviceGeneration', 1),
      scope: identifier(entry.scope, 'roster.devices.' + index + '.scope'),
      rosterEpoch,
      revocationCounter,
      notAfter,
      status: entry.status as DeviceStatus,
      signingPublicKey: base64Url(entry.signingPublicKey, 32, 'roster.devices.' + index + '.signingPublicKey'),
      encryptionPublicKey: base64Url(entry.encryptionPublicKey, 32, 'roster.devices.' + index + '.encryptionPublicKey'),
    }
  })
  return { format: DEVICE_ROSTER_FORMAT, schemaVersion: E2EE_SCHEMA_VERSION, vaultId, rootPublicKey, rosterEpoch, revocationCounter, notAfter, devices, signature }
}

export function verifyDeviceRoster(input: unknown, options: RosterVerificationOptions): DeviceRoster {
  const roster = normalizeRoster(input)
  const trustedRoot = base64Url(options.rootPublicKey, 32, 'rootPublicKey')
  if (roster.rootPublicKey !== trustedRoot) fail('ROOT_KEY_MISMATCH', 'rootPublicKey')
  const now = options.now ?? Date.now()
  integer(now, 'now')
  if (now > roster.notAfter) fail('ROSTER_EXPIRED', 'notAfter')
  if (options.expectedVaultId !== undefined && roster.vaultId !== options.expectedVaultId) fail('VAULT_MISMATCH', 'vaultId')
  if (options.minimumRosterEpoch !== undefined && roster.rosterEpoch < integer(options.minimumRosterEpoch, 'minimumRosterEpoch')) fail('ROSTER_ROLLBACK', 'rosterEpoch')
  if (options.minimumRevocationCounter !== undefined && roster.revocationCounter < integer(options.minimumRevocationCounter, 'minimumRevocationCounter')) fail('REVOCATION_ROLLBACK', 'revocationCounter')
  const { signature, ...unsigned } = roster
  let valid = false
  try {
    valid = verify(null, rosterSignatureInput(rosterBody(unsigned)), publicKey(trustedRoot, 'Ed25519'), Buffer.from(signature, 'base64url'))
  } catch {
    valid = false
  }
  if (!valid) fail('ROSTER_SIGNATURE_INVALID', 'signature')
  return deepFreeze(roster)
}

function wrapContext(input: {
  keyId: string
  vaultId: string
  scope: string
  source: string
  securityEpoch: number
  rosterEpoch: number
  deviceId: string
  deviceGeneration: number
  recipientPublicKey: string
  ephemeralPublicKey: string
  salt: string
  nonce: string
}): Record<string, unknown> {
  return { domain: 'agentos-e2ee-dek-wrap-v1', ...input }
}

function wrapDek(dek: Buffer, keyId: string, entry: DeviceRosterEntry, vaultId: string, source: string, securityEpoch: number): WrappedDek {
  const ephemeral = generateOkp('x25519')
  const salt = randomBytes(32).toString('base64url')
  const nonce = randomBytes(12).toString('base64url')
  const context = wrapContext({
    keyId, vaultId, scope: entry.scope, source, securityEpoch, rosterEpoch: entry.rosterEpoch,
    deviceId: entry.deviceId, deviceGeneration: entry.deviceGeneration,
    recipientPublicKey: entry.encryptionPublicKey, ephemeralPublicKey: ephemeral.publicKey, salt, nonce,
  })
  const shared = diffieHellman({
    privateKey: privateKey(ephemeral.privateKey, ephemeral.publicKey, 'X25519'),
    publicKey: publicKey(entry.encryptionPublicKey, 'X25519'),
  })
  const wrappingKey = Buffer.from(hkdfSync('sha256', shared, Buffer.from(salt, 'base64url'), Buffer.from(canonical(context)), 32))
  try {
    const cipher = createCipheriv('aes-256-gcm', wrappingKey, Buffer.from(nonce, 'base64url'))
    cipher.setAAD(Buffer.from(canonical(context)))
    const wrappedDek = Buffer.concat([cipher.update(dek), cipher.final()])
    return {
      keyId, vaultId, scope: entry.scope, source, securityEpoch, rosterEpoch: entry.rosterEpoch,
      deviceId: entry.deviceId, deviceGeneration: entry.deviceGeneration,
      recipientPublicKey: entry.encryptionPublicKey, ephemeralPublicKey: ephemeral.publicKey,
      salt, nonce, wrappedDek: wrappedDek.toString('base64url'), authTag: cipher.getAuthTag().toString('base64url'),
    }
  } finally {
    shared.fill(0)
    wrappingKey.fill(0)
  }
}

function createScopeKeyFromVerifiedRoster(roster: DeviceRoster, scope: string, source: string, securityEpoch: number, recipients?: string[]): ScopeKeyMaterial {
  identifier(scope, 'scope')
  identifier(source, 'source')
  integer(securityEpoch, 'securityEpoch')
  const selected = new Set(recipients ?? roster.devices.filter(entry => entry.status === 'active' && entry.scope === scope).map(entry => entry.deviceId))
  if (!selected.size) fail('NO_AUTHORIZED_RECIPIENTS', 'recipients')
  const entries = roster.devices.filter(entry => selected.has(entry.deviceId))
  if (entries.length !== selected.size) fail('UNKNOWN_DEVICE', 'recipients')
  for (const entry of entries) {
    if (entry.status !== 'active') fail('DEVICE_NOT_ACTIVE', entry.deviceId)
    if (entry.scope !== scope) fail('DEVICE_SCOPE_MISMATCH', entry.deviceId)
  }
  entries.sort((a, b) => a.deviceId.localeCompare(b.deviceId))
  const dek = randomBytes(32)
  const keyId = sha256(Buffer.concat([Buffer.from('agentos-e2ee-dek-id-v1\0'), dek]))
  const wrappedKeys = entries.map(entry => wrapDek(dek, keyId, entry, roster.vaultId, source, securityEpoch))
  return { dek, keyId, vaultId: roster.vaultId, scope, source, securityEpoch, rosterEpoch: roster.rosterEpoch, revocationCounter: roster.revocationCounter, wrappedKeys }
}

export function createScopeKey(input: {
  roster: DeviceRoster
  rootPublicKey: string
  scope: string
  source: string
  securityEpoch: number
  recipients?: string[]
  now?: number
  minimumRosterEpoch?: number
  minimumRevocationCounter?: number
}): ScopeKeyMaterial {
  const roster = verifyDeviceRoster(input.roster, {
    rootPublicKey: input.rootPublicKey,
    now: input.now,
    minimumRosterEpoch: input.minimumRosterEpoch,
    minimumRevocationCounter: input.minimumRevocationCounter,
  })
  return createScopeKeyFromVerifiedRoster(roster, input.scope, input.source, input.securityEpoch, input.recipients)
}

export type RotationReason = 'scheduled' | 'revocation' | 'demotion' | 'mode-downgrade' | 'device-generation'

export function rotateScopeKey(input: {
  previousKey: ScopeKeyMaterial
  roster: DeviceRoster
  rootPublicKey: string
  securityEpoch: number
  reason: RotationReason
  recipients?: string[]
  now?: number
}): ScopeKeyMaterial {
  if (!['scheduled', 'revocation', 'demotion', 'mode-downgrade', 'device-generation'].includes(input.reason)) fail('INVALID_INPUT', 'reason')
  if (!Number.isSafeInteger(input.securityEpoch) || input.securityEpoch <= input.previousKey.securityEpoch) fail('SECURITY_EPOCH_NOT_ADVANCED', 'securityEpoch')
  const roster = verifyDeviceRoster(input.roster, {
    rootPublicKey: input.rootPublicKey,
    now: input.now,
    expectedVaultId: input.previousKey.vaultId,
    minimumRosterEpoch: input.previousKey.rosterEpoch,
    minimumRevocationCounter: input.previousKey.revocationCounter,
  })
  if (input.reason !== 'scheduled' && roster.rosterEpoch <= input.previousKey.rosterEpoch) fail('ROSTER_ROTATION_REQUIRED', 'rosterEpoch')
  const next = createScopeKeyFromVerifiedRoster(roster, input.previousKey.scope, input.previousKey.source, input.securityEpoch, input.recipients)
  if (next.dek.equals(input.previousKey.dek) || next.keyId === input.previousKey.keyId) fail('DEK_ROTATION_FAILED', 'dek')
  return next
}

function normalizeWrappedDek(input: unknown, index = 0): WrappedDek {
  const wrapped = record(cloneJson(input), 'wrappedKeys.' + index)
  const keys = ['keyId', 'vaultId', 'scope', 'source', 'securityEpoch', 'rosterEpoch', 'deviceId', 'deviceGeneration', 'recipientPublicKey', 'ephemeralPublicKey', 'salt', 'nonce', 'wrappedDek', 'authTag']
  exactKeys(wrapped, keys, keys, 'wrappedKeys.' + index)
  return {
    keyId: hexHash(wrapped.keyId, 'wrappedKeys.' + index + '.keyId'),
    vaultId: identifier(wrapped.vaultId, 'wrappedKeys.' + index + '.vaultId'),
    scope: identifier(wrapped.scope, 'wrappedKeys.' + index + '.scope'),
    source: identifier(wrapped.source, 'wrappedKeys.' + index + '.source'),
    securityEpoch: integer(wrapped.securityEpoch, 'wrappedKeys.' + index + '.securityEpoch'),
    rosterEpoch: integer(wrapped.rosterEpoch, 'wrappedKeys.' + index + '.rosterEpoch'),
    deviceId: identifier(wrapped.deviceId, 'wrappedKeys.' + index + '.deviceId'),
    deviceGeneration: integer(wrapped.deviceGeneration, 'wrappedKeys.' + index + '.deviceGeneration', 1),
    recipientPublicKey: base64Url(wrapped.recipientPublicKey, 32, 'wrappedKeys.' + index + '.recipientPublicKey'),
    ephemeralPublicKey: base64Url(wrapped.ephemeralPublicKey, 32, 'wrappedKeys.' + index + '.ephemeralPublicKey'),
    salt: base64Url(wrapped.salt, 32, 'wrappedKeys.' + index + '.salt'),
    nonce: base64Url(wrapped.nonce, 12, 'wrappedKeys.' + index + '.nonce'),
    wrappedDek: base64Url(wrapped.wrappedDek, 32, 'wrappedKeys.' + index + '.wrappedDek'),
    authTag: base64Url(wrapped.authTag, 16, 'wrappedKeys.' + index + '.authTag'),
  }
}

function unwrapDek(input: unknown, device: DeviceKeyPair, deviceGeneration: number, expected: {
  keyId: string
  vaultId: string
  scope: string
  source: string
  securityEpoch: number
  rosterEpoch: number
}): Buffer {
  const wrapped = normalizeWrappedDek(input)
  for (const key of ['keyId', 'vaultId', 'scope', 'source', 'securityEpoch', 'rosterEpoch'] as const) {
    if (wrapped[key] !== expected[key]) fail('KEY_WRAP_BINDING_MISMATCH', key)
  }
  if (wrapped.deviceId !== device.deviceId) fail('DEVICE_NOT_KEY_RECIPIENT', 'deviceId')
  if (wrapped.deviceGeneration !== deviceGeneration) fail('DEVICE_GENERATION_MISMATCH', 'deviceGeneration')
  assertMatchingPair(device.encryptionPrivateKey, device.encryptionPublicKey, 'X25519')
  if (wrapped.recipientPublicKey !== device.encryptionPublicKey) fail('DEVICE_KEY_MISMATCH', 'encryptionPublicKey')
  const context = wrapContext({
    keyId: wrapped.keyId, vaultId: wrapped.vaultId, scope: wrapped.scope, source: wrapped.source,
    securityEpoch: wrapped.securityEpoch, rosterEpoch: wrapped.rosterEpoch,
    deviceId: wrapped.deviceId, deviceGeneration: wrapped.deviceGeneration,
    recipientPublicKey: wrapped.recipientPublicKey, ephemeralPublicKey: wrapped.ephemeralPublicKey,
    salt: wrapped.salt, nonce: wrapped.nonce,
  })
  const shared = diffieHellman({
    privateKey: privateKey(device.encryptionPrivateKey, device.encryptionPublicKey, 'X25519'),
    publicKey: publicKey(wrapped.ephemeralPublicKey, 'X25519'),
  })
  const wrappingKey = Buffer.from(hkdfSync('sha256', shared, Buffer.from(wrapped.salt, 'base64url'), Buffer.from(canonical(context)), 32))
  try {
    const decipher = createDecipheriv('aes-256-gcm', wrappingKey, Buffer.from(wrapped.nonce, 'base64url'))
    decipher.setAAD(Buffer.from(canonical(context)))
    decipher.setAuthTag(Buffer.from(wrapped.authTag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(wrapped.wrappedDek, 'base64url')), decipher.final()])
  } catch {
    return fail('DEK_UNWRAP_FAILED', 'wrappedDek')
  } finally {
    shared.fill(0)
    wrappingKey.fill(0)
  }
}

function normalizeOrigin(input: unknown): SyncOrigin {
  const origin = record(input, 'origin')
  exactKeys(origin, ['vaultId', 'deviceId', 'deviceGeneration', 'sourceId'], ['vaultId', 'deviceId', 'deviceGeneration', 'sourceId'], 'origin')
  return {
    vaultId: identifier(origin.vaultId, 'origin.vaultId'),
    deviceId: identifier(origin.deviceId, 'origin.deviceId'),
    deviceGeneration: integer(origin.deviceGeneration, 'origin.deviceGeneration', 1),
    sourceId: identifier(origin.sourceId, 'origin.sourceId'),
  }
}

function envelopeBinding(input: {
  eventId: string
  origin: SyncOrigin
  scope: string
  source: string
  securityEpoch: number
  rosterEpoch: number
  nonce: string
  payloadHash: string
}): Record<string, unknown> {
  return {
    format: ENCRYPTED_SYNC_ENVELOPE_FORMAT,
    schemaVersion: E2EE_SCHEMA_VERSION,
    ...input,
  }
}

function envelopeAad(binding: Record<string, unknown>, bindingHash: string, keyId: string): Buffer {
  return Buffer.from(canonical({ domain: 'agentos-sync-envelope-aad-v1', binding, bindingHash, keyId }))
}

function envelopeSignatureInput(envelope: Omit<EncryptedSyncEnvelope, 'signature'>): Buffer {
  return Buffer.concat([Buffer.from('agentos-sync-envelope-signature-v1\0'), Buffer.from(canonical(envelope))])
}

function rosterDevice(roster: DeviceRoster, deviceId: string, deviceGeneration: number, scope: string): DeviceRosterEntry {
  const entry = roster.devices.find(candidate => candidate.deviceId === deviceId)
  if (!entry) fail('UNKNOWN_DEVICE', deviceId)
  if (entry.deviceGeneration !== deviceGeneration) fail('DEVICE_GENERATION_MISMATCH', deviceId)
  if (entry.status !== 'active') fail('DEVICE_NOT_ACTIVE', deviceId)
  if (entry.scope !== scope) fail('DEVICE_SCOPE_MISMATCH', deviceId)
  return entry
}

function validateEnvelope(input: unknown): { envelope: EncryptedSyncEnvelope, binding: Record<string, unknown> } {
  const value = record(cloneJson(input), 'envelope')
  const allowed = ['format', 'schemaVersion', 'eventId', 'origin', 'scope', 'source', 'securityEpoch', 'rosterEpoch', 'nonce', 'payloadHash', 'bindingHash', 'keyId', 'wrappedKeys', 'ciphertext', 'authTag', 'security', 'signature']
  exactKeys(value, allowed, allowed, 'envelope')
  if (value.format !== ENCRYPTED_SYNC_ENVELOPE_FORMAT || value.schemaVersion !== E2EE_SCHEMA_VERSION) fail('UNSUPPORTED_SYNC_SCHEMA', 'schemaVersion')
  const origin = normalizeOrigin(value.origin)
  const eventId = identifier(value.eventId, 'eventId')
  const scope = identifier(value.scope, 'scope')
  const source = identifier(value.source, 'source')
  if (origin.sourceId !== source) fail('SOURCE_BINDING_MISMATCH', 'source')
  const securityEpoch = integer(value.securityEpoch, 'securityEpoch')
  const rosterEpoch = integer(value.rosterEpoch, 'rosterEpoch')
  const nonce = base64Url(value.nonce, 12, 'nonce')
  const payloadHash = hexHash(value.payloadHash, 'payloadHash')
  const bindingHash = hexHash(value.bindingHash, 'bindingHash')
  const keyId = hexHash(value.keyId, 'keyId')
  const binding = envelopeBinding({ eventId, origin, scope, source, securityEpoch, rosterEpoch, nonce, payloadHash })
  if (sha256(binding) !== bindingHash) fail('ENVELOPE_BINDING_MISMATCH', 'bindingHash')
  if (!Array.isArray(value.wrappedKeys) || !value.wrappedKeys.length) fail('INVALID_INPUT', 'wrappedKeys')
  const wrappedKeys = value.wrappedKeys.map((wrapped, index) => normalizeWrappedDek(wrapped, index))
  const recipients = new Set<string>()
  for (const wrapped of wrappedKeys) {
    const id = wrapped.deviceId + ':' + wrapped.deviceGeneration
    if (recipients.has(id)) fail('DUPLICATE_KEY_WRAP', id)
    recipients.add(id)
    if (wrapped.keyId !== keyId || wrapped.vaultId !== origin.vaultId || wrapped.scope !== scope || wrapped.source !== source || wrapped.securityEpoch !== securityEpoch || wrapped.rosterEpoch !== rosterEpoch) fail('KEY_WRAP_BINDING_MISMATCH', id)
  }
  const security = record(value.security, 'security')
  exactKeys(security, ['encryption', 'keyWrapping', 'signature'], ['encryption', 'keyWrapping', 'signature'], 'security')
  if (security.encryption !== 'aes-256-gcm' || security.keyWrapping !== 'x25519-hkdf-sha256' || security.signature !== 'ed25519') fail('UNSUPPORTED_ALGORITHM', 'security')
  const envelope: EncryptedSyncEnvelope = {
    format: ENCRYPTED_SYNC_ENVELOPE_FORMAT,
    schemaVersion: E2EE_SCHEMA_VERSION,
    eventId, origin, scope, source, securityEpoch, rosterEpoch, nonce, payloadHash, bindingHash, keyId, wrappedKeys,
    ciphertext: variableBase64Url(value.ciphertext, 'ciphertext'),
    authTag: base64Url(value.authTag, 16, 'authTag'),
    security: { encryption: 'aes-256-gcm', keyWrapping: 'x25519-hkdf-sha256', signature: 'ed25519' },
    signature: base64Url(value.signature, 64, 'signature'),
  }
  return { envelope, binding }
}

function checkEnvelopePolicy(envelope: EncryptedSyncEnvelope, roster: DeviceRoster, options: EnvelopeVerificationOptions): DeviceRosterEntry {
  if (roster.rosterEpoch !== envelope.rosterEpoch) fail('ROSTER_EPOCH_MISMATCH', 'rosterEpoch')
  if (roster.vaultId !== envelope.origin.vaultId) fail('VAULT_MISMATCH', 'origin.vaultId')
  if (options.expectedScope !== undefined && options.expectedScope !== envelope.scope) fail('SCOPE_MISMATCH', 'scope')
  if (options.expectedSource !== undefined && options.expectedSource !== envelope.source) fail('SOURCE_MISMATCH', 'source')
  if (options.expectedSecurityEpoch !== undefined && options.expectedSecurityEpoch !== envelope.securityEpoch) fail('SECURITY_EPOCH_MISMATCH', 'securityEpoch')
  if (options.expectedRosterEpoch !== undefined && options.expectedRosterEpoch !== envelope.rosterEpoch) fail('ROSTER_EPOCH_MISMATCH', 'rosterEpoch')
  return rosterDevice(roster, envelope.origin.deviceId, envelope.origin.deviceGeneration, envelope.scope)
}

function verifyEnvelope(input: unknown, options: EnvelopeVerificationOptions): { envelope: EncryptedSyncEnvelope, binding: Record<string, unknown>, roster: DeviceRoster } {
  const { envelope, binding } = validateEnvelope(input)
  const roster = verifyDeviceRoster(options.roster, {
    rootPublicKey: options.rootPublicKey,
    now: options.now,
    expectedVaultId: envelope.origin.vaultId,
    minimumRosterEpoch: options.minimumRosterEpoch,
    minimumRevocationCounter: options.minimumRevocationCounter,
  })
  const device = checkEnvelopePolicy(envelope, roster, options)
  const { signature, ...unsigned } = envelope
  let valid = false
  try {
    valid = verify(null, envelopeSignatureInput(unsigned), publicKey(device.signingPublicKey, 'Ed25519'), Buffer.from(signature, 'base64url'))
  } catch {
    valid = false
  }
  if (!valid) fail('INVALID_SIGNATURE', 'signature')
  return { envelope, binding, roster }
}

export function verifyEncryptedSyncEnvelope(input: unknown, options: EnvelopeVerificationOptions): EncryptedSyncEnvelope {
  return deepFreeze(verifyEnvelope(input, options).envelope)
}

export function encryptSyncEnvelope(input: {
  event: SyncEvent
  scopeKey: ScopeKeyMaterial
  device: DeviceKeyPair
  deviceGeneration: number
  roster: DeviceRoster
  rootPublicKey: string
  now?: number
  minimumRosterEpoch?: number
  minimumRevocationCounter?: number
}): EncryptedSyncEnvelope {
  const event = record(cloneJson(input.event), 'event') as SyncEvent
  const origin = normalizeOrigin(event.origin)
  const eventId = identifier(event.eventId, 'event.eventId')
  if (!Object.hasOwn(event, 'payload')) fail('INVALID_INPUT', 'event.payload')
  const payloadHash = sha256(event.payload)
  if (event.payloadHash !== undefined && event.payloadHash !== payloadHash) fail('PAYLOAD_HASH_MISMATCH', 'event.payloadHash')
  const key = input.scopeKey
  if (!isPlainObject(key) || !Buffer.isBuffer(key.dek) || key.dek.length !== 32) fail('INVALID_SCOPE_KEY', 'dek')
  if (key.keyId !== sha256(Buffer.concat([Buffer.from('agentos-e2ee-dek-id-v1\0'), key.dek]))) fail('INVALID_SCOPE_KEY', 'keyId')
  if (origin.vaultId !== key.vaultId || origin.sourceId !== key.source) fail('SCOPE_KEY_BINDING_MISMATCH', 'origin')
  const roster = verifyDeviceRoster(input.roster, {
    rootPublicKey: input.rootPublicKey,
    now: input.now,
    expectedVaultId: origin.vaultId,
    minimumRosterEpoch: input.minimumRosterEpoch,
    minimumRevocationCounter: input.minimumRevocationCounter,
  })
  if (key.rosterEpoch !== roster.rosterEpoch) fail('ROSTER_EPOCH_MISMATCH', 'scopeKey.rosterEpoch')
  const sender = rosterDevice(roster, input.device.deviceId, input.deviceGeneration, key.scope)
  if (origin.deviceId !== input.device.deviceId || origin.deviceGeneration !== input.deviceGeneration) fail('ORIGIN_DEVICE_MISMATCH', 'origin')
  if (sender.signingPublicKey !== input.device.signingPublicKey || sender.encryptionPublicKey !== input.device.encryptionPublicKey) fail('DEVICE_KEY_MISMATCH', input.device.deviceId)
  assertMatchingPair(input.device.signingPrivateKey, input.device.signingPublicKey, 'Ed25519')
  assertMatchingPair(input.device.encryptionPrivateKey, input.device.encryptionPublicKey, 'X25519')
  const nonce = randomBytes(12).toString('base64url')
  const binding = envelopeBinding({
    eventId, origin, scope: key.scope, source: key.source,
    securityEpoch: key.securityEpoch, rosterEpoch: key.rosterEpoch, nonce, payloadHash,
  })
  const bindingHash = sha256(binding)
  const cipher = createCipheriv('aes-256-gcm', key.dek, Buffer.from(nonce, 'base64url'))
  cipher.setAAD(envelopeAad(binding, bindingHash, key.keyId))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(canonical(event))), cipher.final()])
  const unsigned: Omit<EncryptedSyncEnvelope, 'signature'> = {
    format: ENCRYPTED_SYNC_ENVELOPE_FORMAT,
    schemaVersion: E2EE_SCHEMA_VERSION,
    eventId, origin, scope: key.scope, source: key.source,
    securityEpoch: key.securityEpoch, rosterEpoch: key.rosterEpoch,
    nonce, payloadHash, bindingHash, keyId: key.keyId,
    wrappedKeys: cloneJson(key.wrappedKeys) as WrappedDek[],
    ciphertext: ciphertext.toString('base64url'),
    authTag: cipher.getAuthTag().toString('base64url'),
    security: { encryption: 'aes-256-gcm', keyWrapping: 'x25519-hkdf-sha256', signature: 'ed25519' },
  }
  const signature = sign(null, envelopeSignatureInput(unsigned), privateKey(input.device.signingPrivateKey, input.device.signingPublicKey, 'Ed25519')).toString('base64url')
  return deepFreeze({ ...unsigned, signature })
}

export function decryptSyncEnvelope(input: unknown, options: DecryptSyncEnvelopeOptions): {
  event: SyncEvent
  payload: unknown
  keyId: string
  scope: string
  source: string
  securityEpoch: number
  rosterEpoch: number
} {
  const { envelope, binding, roster } = verifyEnvelope(input, options)
  if (options.device.deviceId !== envelope.origin.deviceId && !roster.devices.some(entry => entry.deviceId === options.device.deviceId)) fail('UNKNOWN_DEVICE', options.device.deviceId)
  const recipient = rosterDevice(roster, options.device.deviceId, options.deviceGeneration, envelope.scope)
  if (recipient.encryptionPublicKey !== options.device.encryptionPublicKey) fail('DEVICE_KEY_MISMATCH', 'encryptionPublicKey')
  const wrapped = envelope.wrappedKeys.find(candidate => candidate.deviceId === options.device.deviceId)
  if (!wrapped) fail('DEVICE_NOT_KEY_RECIPIENT', options.device.deviceId)
  const dek = unwrapDek(wrapped, options.device, options.deviceGeneration, {
    keyId: envelope.keyId,
    vaultId: envelope.origin.vaultId,
    scope: envelope.scope,
    source: envelope.source,
    securityEpoch: envelope.securityEpoch,
    rosterEpoch: envelope.rosterEpoch,
  })
  try {
    if (sha256(Buffer.concat([Buffer.from('agentos-e2ee-dek-id-v1\0'), dek])) !== envelope.keyId) fail('DEK_UNWRAP_FAILED', 'keyId')
    const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(envelope.nonce, 'base64url'))
    decipher.setAAD(envelopeAad(binding, envelope.bindingHash, envelope.keyId))
    decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64url'))
    let event: SyncEvent
    try {
      const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64url')), decipher.final()])
      event = record(JSON.parse(plaintext.toString('utf8')), 'event') as SyncEvent
    } catch (error) {
      if (error instanceof E2eeError) throw error
      fail('DECRYPTION_FAILED', 'ciphertext')
    }
    event = cloneJson(event) as SyncEvent
    const eventOrigin = normalizeOrigin(event.origin)
    if (event.eventId !== envelope.eventId || canonical(eventOrigin) !== canonical(envelope.origin)) fail('EVENT_BINDING_MISMATCH', 'event')
    if (sha256(event.payload) !== envelope.payloadHash || (event.payloadHash !== undefined && event.payloadHash !== envelope.payloadHash)) fail('PAYLOAD_HASH_MISMATCH', 'payloadHash')
    if (options.replayGuard) {
      try {
        options.replayGuard.checkAndRecord({ eventId: envelope.eventId, nonce: envelope.nonce })
      } catch (error) {
        if (error instanceof E2eeError) throw error
        fail('REPLAY_CHECK_FAILED', 'replayGuard')
      }
    }
    return deepFreeze({
      event,
      payload: event.payload,
      keyId: envelope.keyId,
      scope: envelope.scope,
      source: envelope.source,
      securityEpoch: envelope.securityEpoch,
      rosterEpoch: envelope.rosterEpoch,
    })
  } finally {
    dek.fill(0)
  }
}

/** Process-local default; snapshot/restore it and commit with sync writes in integration. */
export function createReplayGuard(initial: { eventIds?: Iterable<string>, nonces?: Iterable<string> } = {}): ReplayGuard & {
  hasEvent(eventId: string): boolean
  hasNonce(nonce: string): boolean
  snapshot(): { eventIds: string[], nonces: string[] }
} {
  const eventIds = new Set(initial.eventIds)
  const nonces = new Set(initial.nonces)
  return Object.freeze({
    checkAndRecord(identity: ReplayIdentity): void {
      identifier(identity.eventId, 'eventId')
      base64Url(identity.nonce, 12, 'nonce')
      if (eventIds.has(identity.eventId)) fail('REPLAYED_EVENT', 'eventId')
      if (nonces.has(identity.nonce)) fail('REPLAYED_NONCE', 'nonce')
      eventIds.add(identity.eventId)
      nonces.add(identity.nonce)
    },
    hasEvent(eventId: string): boolean { return eventIds.has(eventId) },
    hasNonce(nonce: string): boolean { return nonces.has(nonce) },
    snapshot(): { eventIds: string[], nonces: string[] } {
      return { eventIds: [...eventIds].sort(), nonces: [...nonces].sort() }
    },
  })
}

/** Returns only cleartext routing metadata; all fields remain untrusted before verification. */
export function getRelayMetadata(input: unknown): Record<string, unknown> {
  const { envelope } = validateEnvelope(input)
  return deepFreeze({
    format: envelope.format,
    schemaVersion: envelope.schemaVersion,
    eventId: envelope.eventId,
    origin: envelope.origin,
    scope: envelope.scope,
    source: envelope.source,
    securityEpoch: envelope.securityEpoch,
    rosterEpoch: envelope.rosterEpoch,
    nonce: envelope.nonce,
    payloadHash: envelope.payloadHash,
    bindingHash: envelope.bindingHash,
    keyId: envelope.keyId,
    security: envelope.security,
  })
}
