import type { DeviceKeyPair, RootKeyPair } from '../e2ee.ts'
import {
  ZERO_DIGEST,
  canonical,
  cloneJson,
  deepFreeze,
  digestString,
  fail,
  identifier,
  integer,
  isPlainObject,
  randomId,
  sha256,
  signDigest,
  verifyDigest,
} from './crypto.ts'
import { deviceKey, roleFor } from './roster.ts'
import type {
  RecoveryChallenge,
  SignedDeviceRoster,
  SyncHead,
  SyncRecord,
  VersionVector,
} from './types.ts'

const RECORD_DOMAIN = 'agentos-sync-record-v1'
const HEAD_DOMAIN = 'agentos-sync-head-v1'
const CHALLENGE_DOMAIN = 'agentos-recovery-challenge-v1'

export function normalizeVersionVector(input: unknown): VersionVector {
  if (!isPlainObject(input)) fail('INVALID_VERSION_VECTOR')
  const vector: VersionVector = {}
  for (const [key, value] of Object.entries(input)) {
    identifier(key, 'versionVector.device')
    vector[key] = integer(value, 'versionVector.' + key)
  }
  return vector
}

export function compareVersionVectors(leftInput: VersionVector, rightInput: VersionVector): 'equal' | 'ahead' | 'behind' | 'concurrent' {
  const left = normalizeVersionVector(leftInput)
  const right = normalizeVersionVector(rightInput)
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  let leftGreater = false
  let rightGreater = false
  for (const key of keys) {
    const a = left[key] ?? 0
    const b = right[key] ?? 0
    if (a > b) leftGreater = true
    if (b > a) rightGreater = true
  }
  if (!leftGreater && !rightGreater) return 'equal'
  if (leftGreater && !rightGreater) return 'ahead'
  if (rightGreater && !leftGreater) return 'behind'
  return 'concurrent'
}

export function mergeVersionVectors(...inputs: VersionVector[]): VersionVector {
  const merged: VersionVector = {}
  for (const input of inputs) {
    const vector = normalizeVersionVector(input)
    for (const [key, sequence] of Object.entries(vector)) merged[key] = Math.max(merged[key] ?? 0, sequence)
  }
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)))
}

function recordBody(record: SyncRecord): Omit<SyncRecord, 'digest' | 'signature'> {
  const { digest: _digest, signature: _signature, ...body } = record
  return body
}

function headBody(head: SyncHead): Omit<SyncHead, 'headDigest' | 'signature'> {
  const { headDigest: _headDigest, signature: _signature, ...body } = head
  return body
}

function challengeBody(challenge: RecoveryChallenge): Omit<RecoveryChallenge, 'digest' | 'signature'> {
  const { digest: _digest, signature: _signature, ...body } = challenge
  return body
}

export function createSyncRecord(input: {
  vaultId: string
  device: DeviceKeyPair
  deviceGeneration: number
  sequence: number
  previousDigest: string
  payload: unknown
  versionVector: VersionVector
  roster: SignedDeviceRoster
  recordedAt: number
}): SyncRecord {
  const deviceEntry = input.roster.roster.devices.find(entry => entry.deviceId === input.device.deviceId)
  if (!deviceEntry || deviceEntry.deviceGeneration !== input.deviceGeneration) fail('DEVICE_GENERATION_MISMATCH')
  if (deviceEntry.status !== 'active') fail('DEVICE_NOT_ACTIVE')
  if (deviceEntry.signingPublicKey !== input.device.signingPublicKey || deviceEntry.encryptionPublicKey !== input.device.encryptionPublicKey) fail('DEVICE_KEY_MISMATCH')
  if (!['writer', 'admin'].includes(roleFor(input.roster, input.device.deviceId, input.deviceGeneration))) fail('DEVICE_READ_ONLY')
  const sequence = integer(input.sequence, 'sequence', 1)
  const versionVector = normalizeVersionVector(input.versionVector)
  if (versionVector[deviceKey(input.device.deviceId, input.deviceGeneration)] !== sequence) fail('VERSION_VECTOR_MISMATCH')
  const body: Omit<SyncRecord, 'digest' | 'signature'> = {
    format: 'SyncRecord',
    schemaVersion: 1,
    vaultId: identifier(input.vaultId, 'vaultId'),
    deviceId: input.device.deviceId,
    deviceGeneration: integer(input.deviceGeneration, 'deviceGeneration', 1),
    sequence,
    previousDigest: sequence === 1 ? ZERO_DIGEST : digestString(input.previousDigest, 'previousDigest'),
    eventId: 'event:' + sha256({ vaultId: input.vaultId, deviceId: input.device.deviceId, deviceGeneration: input.deviceGeneration, sequence, payload: input.payload }),
    payload: cloneJson(input.payload),
    versionVector,
    rosterEpoch: input.roster.roster.rosterEpoch,
    revocationCounter: input.roster.roster.revocationCounter,
    recordedAt: integer(input.recordedAt, 'recordedAt'),
  }
  const digest = sha256(recordBody(body as SyncRecord))
  return deepFreeze({
    ...body,
    digest,
    signature: signDigest(RECORD_DOMAIN, digest, input.device.signingPrivateKey, input.device.signingPublicKey),
  })
}

export function verifySyncRecord(input: unknown, roster: SignedDeviceRoster): SyncRecord {
  const record = cloneJson(input) as SyncRecord
  if (!record || record.format !== 'SyncRecord' || record.schemaVersion !== 1) fail('INVALID_SYNC_RECORD')
  if (record.vaultId !== roster.roster.vaultId || record.rosterEpoch !== roster.roster.rosterEpoch || record.revocationCounter !== roster.roster.revocationCounter) {
    fail('RECORD_ROSTER_BINDING_MISMATCH')
  }
  integer(record.sequence, 'record.sequence', 1)
  integer(record.deviceGeneration, 'record.deviceGeneration', 1)
  integer(record.recordedAt, 'record.recordedAt')
  identifier(record.eventId, 'record.eventId')
  digestString(record.digest, 'record.digest')
  digestString(record.previousDigest, 'record.previousDigest')
  if (record.sequence === 1 && record.previousDigest !== ZERO_DIGEST) fail('PREDECESSOR_DIGEST_MISMATCH')
  const vector = normalizeVersionVector(record.versionVector)
  if (vector[deviceKey(record.deviceId, record.deviceGeneration)] !== record.sequence) fail('VERSION_VECTOR_MISMATCH')
  const expectedEventId = 'event:' + sha256({ vaultId: record.vaultId, deviceId: record.deviceId, deviceGeneration: record.deviceGeneration, sequence: record.sequence, payload: record.payload })
  if (record.eventId !== expectedEventId) fail('EVENT_IDENTITY_MISMATCH')
  if (sha256(recordBody(record)) !== record.digest) fail('RECORD_DIGEST_MISMATCH')
  const device = roster.roster.devices.find(entry => entry.deviceId === record.deviceId)
  if (!device || device.deviceGeneration !== record.deviceGeneration) fail('DEVICE_GENERATION_MISMATCH')
  if (device.status !== 'active') fail('DEVICE_NOT_ACTIVE')
  if (!['writer', 'admin'].includes(roleFor(roster, record.deviceId, record.deviceGeneration))) fail('DEVICE_READ_ONLY')
  if (!verifyDigest(RECORD_DOMAIN, record.digest, record.signature, device.signingPublicKey)) fail('INVALID_RECORD_SIGNATURE')
  return deepFreeze(record)
}

export function createSyncHead(input: {
  record: SyncRecord | null
  device: DeviceKeyPair
  deviceGeneration: number
  roster: SignedDeviceRoster
  issuedAt: number
}): SyncHead {
  const record = input.record
  const body: Omit<SyncHead, 'headDigest' | 'signature'> = {
    format: 'SyncHead',
    schemaVersion: 1,
    vaultId: input.roster.roster.vaultId,
    deviceId: input.device.deviceId,
    deviceGeneration: input.deviceGeneration,
    sequence: record?.sequence ?? 0,
    previousDigest: record?.previousDigest ?? ZERO_DIGEST,
    digest: record?.digest ?? ZERO_DIGEST,
    eventId: record?.eventId ?? null,
    versionVector: normalizeVersionVector(record?.versionVector ?? {}),
    rosterEpoch: input.roster.roster.rosterEpoch,
    revocationCounter: input.roster.roster.revocationCounter,
    issuedAt: integer(input.issuedAt, 'issuedAt'),
  }
  const digest = sha256(headBody(body as SyncHead))
  return deepFreeze({
    ...body,
    headDigest: digest,
    signature: signDigest(HEAD_DOMAIN, digest, input.device.signingPrivateKey, input.device.signingPublicKey),
  })
}

export function verifySyncHead(input: unknown, roster: SignedDeviceRoster, record?: SyncRecord | null): SyncHead {
  const head = cloneJson(input) as SyncHead
  if (!head || head.format !== 'SyncHead' || head.schemaVersion !== 1) fail('INVALID_SYNC_HEAD')
  if (head.vaultId !== roster.roster.vaultId || head.rosterEpoch !== roster.roster.rosterEpoch || head.revocationCounter !== roster.roster.revocationCounter) {
    fail('HEAD_ROSTER_BINDING_MISMATCH')
  }
  integer(head.sequence, 'head.sequence')
  integer(head.deviceGeneration, 'head.deviceGeneration', 1)
  integer(head.issuedAt, 'head.issuedAt')
  digestString(head.digest, 'head.digest')
  digestString(head.previousDigest, 'head.previousDigest')
  digestString(head.headDigest, 'head.headDigest')
  normalizeVersionVector(head.versionVector)
  if (sha256(headBody(head)) !== head.headDigest) fail('HEAD_DIGEST_MISMATCH')
  const device = roster.roster.devices.find(entry => entry.deviceId === head.deviceId)
  if (!device || device.deviceGeneration !== head.deviceGeneration) fail('DEVICE_GENERATION_MISMATCH')
  if (device.status !== 'active') fail('DEVICE_NOT_ACTIVE')
  if (head.sequence > 0 && !['writer', 'admin'].includes(roleFor(roster, head.deviceId, head.deviceGeneration))) fail('DEVICE_READ_ONLY')
  if (!verifyDigest(HEAD_DOMAIN, head.headDigest, head.signature, device.signingPublicKey)) fail('INVALID_HEAD_SIGNATURE')
  if (record !== undefined) {
    if (head.sequence === 0) {
      if (record !== null || head.digest !== ZERO_DIGEST || head.previousDigest !== ZERO_DIGEST || head.eventId !== null || Object.keys(head.versionVector).length) fail('EMPTY_HEAD_MISMATCH')
    } else {
      if (!record || record.deviceId !== head.deviceId || record.deviceGeneration !== head.deviceGeneration || record.sequence !== head.sequence) fail('HEAD_COVERAGE_GAP')
      if (record.digest !== head.digest || record.previousDigest !== head.previousDigest || record.eventId !== head.eventId || canonical(record.versionVector) !== canonical(head.versionVector)) {
        fail('HEAD_RECORD_MISMATCH')
      }
    }
  }
  return deepFreeze(head)
}

export function createRecoveryChallenge(input: {
  root: RootKeyPair
  vaultId: string
  deviceId: string
  newDeviceGeneration: number
  issuedAt: number
  ttlMs?: number
  nonce?: string
}): RecoveryChallenge {
  const issuedAt = integer(input.issuedAt, 'issuedAt')
  const ttlMs = integer(input.ttlMs ?? 60_000, 'ttlMs', 1)
  const body: Omit<RecoveryChallenge, 'digest' | 'signature'> = {
    format: 'RecoveryChallenge',
    schemaVersion: 1,
    vaultId: identifier(input.vaultId, 'vaultId'),
    deviceId: identifier(input.deviceId, 'deviceId'),
    newDeviceGeneration: integer(input.newDeviceGeneration, 'newDeviceGeneration', 1),
    challengeId: 'challenge:' + randomId(),
    nonce: input.nonce === undefined ? randomId(32) : identifier(input.nonce, 'nonce'),
    issuedAt,
    notAfter: issuedAt + ttlMs,
  }
  const digest = sha256(challengeBody(body as RecoveryChallenge))
  return deepFreeze({
    ...body,
    digest,
    signature: signDigest(CHALLENGE_DOMAIN, digest, input.root.rootPrivateKey, input.root.rootPublicKey),
  })
}

export function verifyRecoveryChallenge(input: unknown, options: {
  rootPublicKey: string
  expectedVaultId: string
  expectedDeviceId: string
  expectedGeneration: number
  expectedNonce?: string
  now: number
}): RecoveryChallenge {
  const challenge = cloneJson(input) as RecoveryChallenge
  if (!challenge || challenge.format !== 'RecoveryChallenge' || challenge.schemaVersion !== 1) fail('INVALID_RECOVERY_CHALLENGE')
  if (challenge.vaultId !== options.expectedVaultId || challenge.deviceId !== options.expectedDeviceId || challenge.newDeviceGeneration !== options.expectedGeneration) {
    fail('REAUTH_BINDING_MISMATCH')
  }
  if (options.expectedNonce !== undefined && challenge.nonce !== options.expectedNonce) fail('REAUTH_BINDING_MISMATCH')
  const now = integer(options.now, 'now')
  if (now < challenge.issuedAt) fail('CHALLENGE_NOT_YET_VALID', { retryable: true })
  if (now > challenge.notAfter) fail('CHALLENGE_EXPIRED')
  if (challenge.notAfter <= challenge.issuedAt) fail('INVALID_RECOVERY_CHALLENGE')
  if (sha256(challengeBody(challenge)) !== challenge.digest) fail('CHALLENGE_DIGEST_MISMATCH')
  if (!verifyDigest(CHALLENGE_DOMAIN, challenge.digest, challenge.signature, options.rootPublicKey)) fail('INVALID_CHALLENGE_SIGNATURE')
  return deepFreeze(challenge)
}
