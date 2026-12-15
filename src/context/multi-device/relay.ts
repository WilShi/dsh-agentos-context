import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto'
import {
  decryptSyncEnvelope,
  encryptSyncEnvelope,
} from '../e2ee.ts'
import type { SyncEvent } from '../e2ee.ts'
import {
  canonical,
  cloneJson,
  deepFreeze,
  fail,
  hmac,
  integer,
  randomId,
  safeEqual,
  sha256,
} from './crypto.ts'
import { MULTI_DEVICE_DISCLOSURES } from './types.ts'
import type { RelayCryptoContext } from './types.ts'

export const DEFAULT_LENGTH_BUCKETS = Object.freeze([1024, 4096, 16384, 65536, 262144, 1048576])

export const RELAY_SECURITY_SEMANTICS = Object.freeze({
  publicFields: Object.freeze(['format', 'schemaVersion', 'routeId', 'bucket', 'nonce', 'witnessId', 'ciphertext', 'authTag']),
  hiddenApplicationFields: Object.freeze(['eventId', 'deviceId', 'vaultId', 'scope', 'source', 'payloadHash', 'wrapped recipients', 'SyncRecord payloads', 'SyncHeads', 'roster history']),
  logs: 'Relay logs contain only time, action and public length bucket; no payload, device ID, stable route ID, IP, nonce or witness ID.',
  disclosures: MULTI_DEVICE_DISCLOSURES,
})

export interface PrivateRelayPacket {
  format: 'PrivateRelayPacket'
  schemaVersion: 1
  routeId: string
  bucket: number
  nonce: string
  witnessId: string
  ciphertext: string
  authTag: string
}

interface RelayBatchPayload {
  format: 'RelayBatch'
  schemaVersion: 1
  sentAt: number
  items: unknown[]
}

export class RouteIdRotator {
  readonly secret: string
  readonly rotationMs: number
  readonly gracePeriods: number

  constructor(options: { secret: string, rotationMs?: number, gracePeriods?: number }) {
    const secretBytes = Buffer.from(options.secret, 'base64url')
    if (secretBytes.length < 32 || secretBytes.toString('base64url') !== options.secret) fail('INVALID_ROUTE_SECRET')
    this.secret = options.secret
    this.rotationMs = integer(options.rotationMs ?? 300_000, 'rotationMs', 1)
    this.gracePeriods = integer(options.gracePeriods ?? 1, 'gracePeriods')
  }

  routeIdAt(now: number, offset = 0): string {
    integer(now, 'now')
    const epoch = Math.floor(now / this.rotationMs) + offset
    return hmac(this.secret, 'agentos-route-v1:' + epoch)
  }

  matches(routeId: string, now: number): boolean {
    for (let offset = 0; offset >= -this.gracePeriods; offset--) {
      if (safeEqual(routeId, this.routeIdAt(now, offset))) return true
    }
    return false
  }
}

function outerKey(context: RelayCryptoContext): Buffer {
  return Buffer.from(hkdfSync(
    'sha256',
    context.scopeKey.dek,
    Buffer.from(context.scopeKey.keyId, 'hex'),
    Buffer.from('agentos-private-relay-outer-v1'),
    32,
  ))
}

function packetAad(packet: Omit<PrivateRelayPacket, 'ciphertext' | 'authTag'>): Buffer {
  return Buffer.from(canonical(packet))
}

function decodeBase64Url(value: unknown, field: string): Buffer {
  if (typeof value !== 'string' || !value || !/^[A-Za-z0-9_-]+$/u.test(value)) fail('INVALID_RELAY_PACKET', { field })
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.toString('base64url') !== value) fail('INVALID_RELAY_PACKET', { field })
  return decoded
}

/** Existing E2EE envelope is sealed inside a second AEAD layer to hide its routing metadata too. */
export class RelayCodec {
  readonly context: RelayCryptoContext
  readonly rotator: RouteIdRotator
  readonly buckets: number[]
  readonly maxAgeMs: number
  readonly outerNonces = new Set<string>()
  readonly innerEvents = new Set<string>()

  constructor(context: RelayCryptoContext, options: {
    rotator: RouteIdRotator
    buckets?: number[]
    maxAgeMs?: number
  }) {
    this.context = context
    this.rotator = options.rotator
    this.buckets = [...(options.buckets ?? DEFAULT_LENGTH_BUCKETS)].sort((a, b) => a - b)
    if (!this.buckets.length || this.buckets.some(bucket => !Number.isSafeInteger(bucket) || bucket < 128)) fail('INVALID_LENGTH_BUCKET')
    this.maxAgeMs = integer(options.maxAgeMs ?? 300_000, 'maxAgeMs', 1)
  }

  sealBatch(items: unknown[], options: { now: number }): PrivateRelayPacket {
    if (!Array.isArray(items) || !items.length || items.length > 1000) fail('INVALID_RELAY_BATCH')
    const now = integer(options.now, 'now')
    const payload: RelayBatchPayload = {
      format: 'RelayBatch',
      schemaVersion: 1,
      sentAt: now,
      items: cloneJson(items),
    }
    const event: SyncEvent = {
      eventId: 'relay:' + randomId(),
      origin: {
        vaultId: this.context.scopeKey.vaultId,
        deviceId: this.context.device.deviceId,
        deviceGeneration: this.context.deviceGeneration,
        sourceId: this.context.scopeKey.source,
      },
      payload,
    }
    const inner = encryptSyncEnvelope({
      event,
      scopeKey: this.context.scopeKey,
      device: this.context.device,
      deviceGeneration: this.context.deviceGeneration,
      roster: this.context.roster,
      rootPublicKey: this.context.rootPublicKey,
      now: this.context.now ?? now,
    })
    const innerBytes = Buffer.from(canonical(inner))
    const plaintextLength = innerBytes.length + 4
    const bucket = this.buckets.find(candidate => candidate >= plaintextLength)
    if (!bucket) fail('RELAY_PAYLOAD_TOO_LARGE', { details: { maximumBucket: this.buckets.at(-1) } })
    const nonceBytes = randomBytes(12)
    const nonce = nonceBytes.toString('base64url')
    const witnessId = sha256(Buffer.concat([Buffer.from('agentos-relay-witness-v1\0'), nonceBytes]))
    const unsigned = {
      format: 'PrivateRelayPacket' as const,
      schemaVersion: 1 as const,
      routeId: this.rotator.routeIdAt(now),
      bucket,
      nonce,
      witnessId,
    }
    const plaintext = Buffer.concat([
      (() => { const length = Buffer.alloc(4); length.writeUInt32BE(innerBytes.length); return length })(),
      innerBytes,
      randomBytes(bucket - plaintextLength),
    ])
    const key = outerKey(this.context)
    try {
      const cipher = createCipheriv('aes-256-gcm', key, nonceBytes)
      cipher.setAAD(packetAad(unsigned))
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      return deepFreeze({ ...unsigned, ciphertext: ciphertext.toString('base64url'), authTag: cipher.getAuthTag().toString('base64url') })
    } finally {
      plaintext.fill(0)
      key.fill(0)
    }
  }

  open(input: unknown, options: { now: number }): { items: unknown[], witnessId: string, sentAt: number } {
    const packet = cloneJson(input) as PrivateRelayPacket
    if (!packet || packet.format !== 'PrivateRelayPacket' || packet.schemaVersion !== 1) fail('INVALID_RELAY_PACKET')
    const now = integer(options.now, 'now')
    if (!this.rotator.matches(packet.routeId, now)) fail('ROUTE_ID_EXPIRED')
    if (!this.buckets.includes(packet.bucket)) fail('INVALID_LENGTH_BUCKET')
    const ciphertext = decodeBase64Url(packet.ciphertext, 'ciphertext')
    if (ciphertext.length !== packet.bucket) fail('RELAY_BUCKET_MISMATCH')
    const nonce = decodeBase64Url(packet.nonce, 'nonce')
    const tag = decodeBase64Url(packet.authTag, 'authTag')
    if (nonce.length !== 12 || tag.length !== 16) fail('INVALID_RELAY_PACKET')
    if (this.outerNonces.has(packet.nonce)) fail('REPLAYED_NONCE', { field: 'relay.nonce' })
    const { ciphertext: _ciphertext, authTag: _tag, ...unsigned } = packet
    const key = outerKey(this.context)
    let plaintext: Buffer | undefined
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce)
      decipher.setAAD(packetAad(unsigned))
      decipher.setAuthTag(tag)
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      if (plaintext.length < 5) fail('INVALID_RELAY_PACKET')
      const innerLength = plaintext.readUInt32BE(0)
      if (innerLength < 2 || innerLength > plaintext.length - 4) fail('INVALID_RELAY_PACKET')
      let inner: unknown
      try {
        inner = JSON.parse(plaintext.subarray(4, 4 + innerLength).toString('utf8'))
      } catch {
        fail('DECRYPTION_FAILED', { field: 'innerEnvelope' })
      }
      const decrypted = decryptSyncEnvelope(inner, {
        device: this.context.device,
        deviceGeneration: this.context.deviceGeneration,
        roster: this.context.roster,
        rootPublicKey: this.context.rootPublicKey,
        now: this.context.now ?? now,
        expectedScope: this.context.scopeKey.scope,
        expectedSource: this.context.scopeKey.source,
        expectedSecurityEpoch: this.context.scopeKey.securityEpoch,
        expectedRosterEpoch: this.context.scopeKey.rosterEpoch,
      })
      if (this.innerEvents.has(decrypted.event.eventId)) fail('REPLAY_REJECTED', { field: 'relay.eventId' })
      const payload = decrypted.payload as RelayBatchPayload
      if (!payload || payload.format !== 'RelayBatch' || payload.schemaVersion !== 1 || !Array.isArray(payload.items) || !payload.items.length) fail('INVALID_RELAY_BATCH')
      if (now < payload.sentAt || now - payload.sentAt > this.maxAgeMs) fail('RELAY_PACKET_EXPIRED')
      this.outerNonces.add(packet.nonce)
      this.innerEvents.add(decrypted.event.eventId)
      return deepFreeze({ items: cloneJson(payload.items), witnessId: packet.witnessId, sentAt: payload.sentAt })
    } finally {
      plaintext?.fill(0)
      key.fill(0)
    }
  }
}

export class DirectWitness {
  readonly secret: string
  constructor(secret: string) {
    if (Buffer.from(secret, 'base64url').length < 32) fail('INVALID_WITNESS_SECRET')
    this.secret = secret
  }

  attest(witnessId: string): string {
    return hmac(this.secret, 'agentos-direct-receipt-v1:' + witnessId)
  }
}

interface WitnessExpectation {
  witnessId: string
  sentAt: number
  deadline: number
  status: 'pending' | 'received' | 'timeout'
}

/** The receipt capability travels over a direct authenticated path, never through the relay. */
export class RelayWitnessMonitor {
  readonly slaMs: number
  readonly directSecret: string
  readonly expectations = new Map<string, WitnessExpectation>()
  readonly violations: { witnessId: string, reason: string, at: number }[] = []

  constructor(options: { slaMs: number, directSecret: string }) {
    this.slaMs = integer(options.slaMs, 'slaMs', 1)
    if (Buffer.from(options.directSecret, 'base64url').length < 32) fail('INVALID_WITNESS_SECRET')
    this.directSecret = options.directSecret
  }

  expect(witnessId: string, sentAt: number): void {
    if (this.expectations.has(witnessId)) fail('WITNESS_REPLAY')
    this.expectations.set(witnessId, {
      witnessId,
      sentAt: integer(sentAt, 'sentAt'),
      deadline: sentAt + this.slaMs,
      status: 'pending',
    })
  }

  submitReceipt(witnessId: string, proof: string, receivedAt: number): void {
    const expected = this.expectations.get(witnessId)
    if (!expected) fail('UNEXPECTED_WITNESS')
    if (!safeEqual(proof, hmac(this.directSecret, 'agentos-direct-receipt-v1:' + witnessId))) fail('INVALID_WITNESS_PROOF')
    if (expected.status === 'timeout' || receivedAt > expected.deadline) {
      expected.status = 'timeout'
      if (!this.violations.some(violation => violation.witnessId === witnessId)) this.violations.push({ witnessId, reason: 'WITNESS_TIMEOUT', at: receivedAt })
      fail('WITNESS_TIMEOUT', { retryable: true, details: { witnessId } })
    }
    if (expected.status === 'received') fail('WITNESS_REPLAY')
    expected.status = 'received'
  }

  check(now: number): { healthy: boolean, pending: string[], timedOut: string[] } {
    integer(now, 'now')
    const pending: string[] = []
    const timedOut: string[] = []
    for (const expectation of this.expectations.values()) {
      if (expectation.status === 'pending' && now > expectation.deadline) {
        expectation.status = 'timeout'
        this.violations.push({ witnessId: expectation.witnessId, reason: 'WITNESS_TIMEOUT', at: now })
      }
      if (expectation.status === 'pending') pending.push(expectation.witnessId)
      if (expectation.status === 'timeout') timedOut.push(expectation.witnessId)
    }
    return { healthy: timedOut.length === 0 && this.violations.length === 0, pending, timedOut }
  }

  assertHealthy(now: number): void {
    const status = this.check(now)
    if (!status.healthy) fail('WITNESS_TIMEOUT', { retryable: true, details: { timedOut: status.timedOut } })
  }
}

interface RelayEndpoint {
  codec: RelayCodec
  witness?: DirectWitness
}

/** Synthetic transport with deliberately minimal audit records; production adapters keep the same DTO boundary. */
export class SyntheticEncryptedRelay {
  readonly endpoints: RelayEndpoint[] = []
  readonly queue: { packet: PrivateRelayPacket, enqueuedAt: number }[] = []
  readonly audit: { at: number, action: 'queued' | 'delivered' | 'suppressed' | 'undeliverable', bucket: number }[] = []
  readonly monitor?: RelayWitnessMonitor
  suppressionBudget = 0

  constructor(options: { monitor?: RelayWitnessMonitor } = {}) {
    this.monitor = options.monitor
  }

  register(codec: RelayCodec, options: { witness?: DirectWitness } = {}): void {
    this.endpoints.push({ codec, witness: options.witness })
  }

  suppressNext(count = 1): void {
    this.suppressionBudget += integer(count, 'count', 1)
  }

  send(packet: PrivateRelayPacket, now: number): void {
    this.queue.push({ packet: cloneJson(packet), enqueuedAt: integer(now, 'now') })
    this.audit.push({ at: now, action: 'queued', bucket: packet.bucket })
  }

  flush(now: number): { items: unknown[], witnessId: string, sentAt: number }[] {
    const queued = this.queue.splice(0).sort((a, b) => a.enqueuedAt - b.enqueuedAt)
    const deliveries = []
    for (const entry of queued) {
      if (this.suppressionBudget > 0) {
        this.suppressionBudget--
        this.audit.push({ at: now, action: 'suppressed', bucket: entry.packet.bucket })
        continue
      }
      const candidates = this.endpoints.filter(endpoint => endpoint.codec.rotator.matches(entry.packet.routeId, now))
      if (candidates.length !== 1) {
        this.audit.push({ at: now, action: 'undeliverable', bucket: entry.packet.bucket })
        continue
      }
      const endpoint = candidates[0]
      const delivery = endpoint.codec.open(entry.packet, { now })
      if (endpoint.witness && this.monitor) this.monitor.submitReceipt(delivery.witnessId, endpoint.witness.attest(delivery.witnessId), now)
      this.audit.push({ at: now, action: 'delivered', bucket: entry.packet.bucket })
      deliveries.push(delivery)
    }
    return deliveries
  }
}

export class DirectSyncChannel {
  readonly endpoint: (payload: unknown) => unknown
  available: boolean
  readonly kind: 'lan' | 'p2p'

  constructor(options: { endpoint: (payload: unknown) => unknown, available?: boolean, kind?: 'lan' | 'p2p' }) {
    this.endpoint = options.endpoint
    this.available = options.available ?? true
    this.kind = options.kind ?? 'lan'
  }

  send(payload: unknown): unknown {
    if (!this.available) fail('DIRECT_UNAVAILABLE', { retryable: true })
    return this.endpoint(cloneJson(payload))
  }
}

export class RelayTransport {
  readonly codec: RelayCodec
  readonly relay: SyntheticEncryptedRelay
  readonly monitor?: RelayWitnessMonitor

  constructor(options: { codec: RelayCodec, relay: SyntheticEncryptedRelay, monitor?: RelayWitnessMonitor }) {
    this.codec = options.codec
    this.relay = options.relay
    this.monitor = options.monitor
  }

  send(items: unknown[], now: number): PrivateRelayPacket {
    const packet = this.codec.sealBatch(items, { now })
    this.monitor?.expect(packet.witnessId, now)
    this.relay.send(packet, now)
    return packet
  }
}

/** Direct LAN/P2P is optional; authenticated relay remains the fallback, not a trust bypass. */
export class HybridSyncTransport {
  readonly direct?: DirectSyncChannel
  readonly relay?: RelayTransport

  constructor(options: { direct?: DirectSyncChannel, relay?: RelayTransport }) {
    this.direct = options.direct
    this.relay = options.relay
  }

  send(items: unknown[], now: number): { via: 'direct' | 'relay', result: unknown } {
    if (this.direct?.available) return { via: 'direct', result: this.direct.send(items) }
    if (!this.relay) fail('TRANSPORT_UNAVAILABLE', { retryable: true })
    return { via: 'relay', result: this.relay.send(items, now) }
  }
}
