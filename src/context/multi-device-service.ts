import type { DevicePublicKeys, DeviceRoster, RootKeyPair } from './e2ee.ts'
import type { KeyVaultIdentity } from './key-vault.ts'
import { cloneJson, fail } from './multi-device/crypto.ts'
import { createSyncHead, createSyncRecord } from './multi-device/protocol.ts'
import { RecoverySession } from './multi-device/recovery.ts'
import { DeviceRosterManager, deviceKey, roleFor } from './multi-device/roster.ts'
import { MultiDeviceChain } from './multi-device/chain.ts'
import type {
  ChallengeAuthentication,
  DeviceRole,
  DeviceRoleBinding,
  ManagedDeviceInput,
  RecoveryBundle,
  SyncBatch,
  SyncCursor,
  SyncHead,
  SyncRecord,
  TrustBundle,
} from './multi-device/types.ts'
import type {
  AppendOptions,
  PersistentMultiDeviceStore,
  PersistentTrustState,
  RelayReplayRecord,
} from './multi-device-store.ts'

export interface MultiDeviceServiceIdentity extends Omit<KeyVaultIdentity, 'root'> {
  /** Optional KeyVault recovery metadata; KeyVaultIdentity itself remains accepted. */
  previousDeviceGeneration?: number
  previousRoster?: DeviceRoster
  expectedNonce?: string
  minimumLedgerSequence?: number
  minimumRevocationCounter?: number
  role?: DeviceRole
  roles?: DeviceRoleBinding[] | Record<string, DeviceRole>
}

export interface CreateMultiDeviceServiceOptions {
  store: PersistentMultiDeviceStore
  root: RootKeyPair
  identity: MultiDeviceServiceIdentity
  vaultId: string
  scope: string
  now?: () => number
}

export interface PublishTrustOptions {
  rosterEpoch?: number
  revocationCounter?: number
  notAfter?: number
  recordedAt?: number
}

export interface ServiceAppendOptions extends AppendOptions {
  /** Use inside a host-registered LocalWriter command to join its SQLite transaction. */
  inTransaction?: boolean
}
export interface ServiceChangesOptions {
  full?: boolean
  limit?: number
  reauthentication?: ChallengeAuthentication
  expectedNonce?: string
  commandId?: string
}

function sameTrust(left: PersistentTrustState, right: PersistentTrustState): boolean {
  return left.roster.rosterDigest === right.roster.rosterDigest
    && left.ledgerHead?.headDigest === right.ledgerHead?.headDigest
}

function publicDevice(device: DeviceRoster['devices'][number]): DevicePublicKeys & Pick<DeviceRoster['devices'][number], 'deviceGeneration' | 'scope' | 'status'> {
  return cloneJson({
    deviceId: device.deviceId,
    deviceGeneration: device.deviceGeneration,
    signingPublicKey: device.signingPublicKey,
    encryptionPublicKey: device.encryptionPublicKey,
    scope: device.scope,
    status: device.status,
  })
}

/**
 * Production facade over the signed chain primitives and their durable store.
 * The root key is captured only for explicit trust publication and is never
 * attached to the returned service or any DTO.
 */
export function createMultiDeviceService(options: CreateMultiDeviceServiceOptions) {
  const { store, root, identity, vaultId, scope } = options
  const now = options.now ?? Date.now
  if (!store || store.vaultId !== vaultId || identity.vaultId !== vaultId || identity.roster.vaultId !== vaultId) fail('VAULT_MISMATCH')
  if (root.rootPublicKey !== store.rootPublicKey || identity.roster.rootPublicKey !== root.rootPublicKey) fail('ROOT_KEY_MISMATCH')
  if (identity.device.deviceId.length === 0 || identity.deviceGeneration < 1) fail('INVALID_INPUT', { field: 'identity.device' })

  let closed = false
  let restored = false
  let recoveryVerified = false
  let trust = store.loadTrust()
  let manager: DeviceRosterManager | null = null
  let chain: MultiDeviceChain
  let recovery: RecoverySession | null = null
  let previousGeneration: number | null = identity.previousDeviceGeneration ?? null

  function assertOpen(): void {
    if (closed) fail('SERVICE_CLOSED')
  }

  function initialRoles(): DeviceRoleBinding[] {
    const configured = identity.roles
    return identity.roster.devices.map(device => {
      const key = deviceKey(device.deviceId, device.deviceGeneration)
      const binding = Array.isArray(configured)
        ? configured.find(role => role.deviceId === device.deviceId && role.deviceGeneration === device.deviceGeneration)?.role
        : configured?.[key] ?? configured?.[device.deviceId]
      return {
        deviceId: device.deviceId,
        deviceGeneration: device.deviceGeneration,
        role: binding ?? (device.deviceId === identity.device.deviceId ? identity.role : undefined) ?? 'writer',
      }
    })
  }

  function initializeTrust(): PersistentTrustState {
    const existing = store.loadTrust()
    if (existing) return existing
    const publisher = new DeviceRosterManager({ root, vaultId, scope, now })
    publisher.publish(identity.roster.devices.map(device => ({
      device: publicDevice(device),
      deviceGeneration: device.deviceGeneration,
      role: initialRoles().find(role => role.deviceId === device.deviceId && role.deviceGeneration === device.deviceGeneration)?.role ?? 'writer',
      status: device.status,
    })), {
      rosterEpoch: identity.roster.rosterEpoch,
      revocationCounter: identity.roster.revocationCounter,
      notAfter: identity.roster.notAfter,
      recordedAt: now(),
    })
    return store.saveTrust(publisher.trustBundle())
  }

  if (!trust) trust = initializeTrust()
  else restored = true

  function inferPreviousGeneration(current: PersistentTrustState): number | null {
    if (previousGeneration !== null) return previousGeneration
    const candidates: number[] = []
    const previousIdentityDevice = identity.previousRoster?.devices.find(device => device.deviceId === identity.device.deviceId)
    if (previousIdentityDevice && previousIdentityDevice.deviceGeneration < identity.deviceGeneration) candidates.push(previousIdentityDevice.deviceGeneration)
    for (const signed of current.rosterHistory) {
      for (const device of signed.roster.devices) {
        if (device.deviceId === identity.device.deviceId && device.deviceGeneration < identity.deviceGeneration) candidates.push(device.deviceGeneration)
      }
    }
    previousGeneration = candidates.length ? Math.max(...candidates) : null
    return previousGeneration
  }

  function rebuild(): void {
    const current = store.trustBundle()
    trust = current
    const records = store.listRecords()
    const heads = store.listHeads()
    const ownKey = deviceKey(identity.device.deviceId, identity.deviceGeneration)
    const previous = inferPreviousGeneration(current)
    const hasOwnRecoveredWrite = records.some(record => deviceKey(record.deviceId, record.deviceGeneration) === ownKey)
    if (previous !== null && identity.deviceGeneration > previous && !hasOwnRecoveredWrite) {
      recovery = new RecoverySession({
        vaultId,
        device: identity.device,
        deviceGeneration: identity.deviceGeneration,
        previousDeviceGeneration: previous,
        rootPublicKey: root.rootPublicKey,
        expectedNonce: identity.expectedNonce,
        minimumLedgerSequence: identity.minimumLedgerSequence,
        minimumRevocationCounter: identity.minimumRevocationCounter,
        now,
        ...current,
      })
      recovery.verified = recoveryVerified
      chain = recovery.chain
    } else {
      recovery = null
      chain = new MultiDeviceChain({
        vaultId,
        device: identity.device,
        deviceGeneration: identity.deviceGeneration,
        rootPublicKey: root.rootPublicKey,
        now,
        ...current,
      })
    }
    if (records.length || heads.length) {
      chain.ingest({
        records,
        // A zero head from an older roster is superseded by the constructor's
        // current zero head; positive heads must still be verified and restored.
        heads: heads.filter(head => head.sequence > 0 || deviceKey(head.deviceId, head.deviceGeneration) !== ownKey),
        mode: 'full',
        complete: true,
      })
    }
  }

  function refresh(): void {
    assertOpen()
    const current = store.loadTrust()
    if (!current) fail('ROSTER_REQUIRED')
    if (!trust || !sameTrust(current, trust)) rebuild()
  }

  function publisher(): DeviceRosterManager {
    const current = store.trustBundle()
    const result = new DeviceRosterManager({ root, vaultId, scope, now })
    result.roster = current.roster
    result.history.push(...cloneJson(current.rosterHistory))
    result.ledgerEntries.push(...cloneJson(current.ledgerEntries))
    if (!current.ledgerHead) fail('REVOCATION_LEDGER_HEAD_REQUIRED')
    result.ledgerHead = current.ledgerHead
    return result
  }

  function managedDevices(): ManagedDeviceInput[] {
    const current = store.trustBundle()
    return current.roster.roster.devices.map(device => ({
      device: publicDevice(device),
      deviceGeneration: device.deviceGeneration,
      role: roleFor(current.roster, device.deviceId, device.deviceGeneration),
      status: device.status,
    }))
  }

  function publish(devices: ManagedDeviceInput[], publishOptions: PublishTrustOptions = {}): TrustBundle {
    refresh()
    manager = publisher()
    manager.publish(devices, publishOptions)
    const saved = store.saveTrust(manager.trustBundle())
    manager = null
    rebuild()
    return cloneJson({ ...saved, ledgerHead: saved.ledgerHead! })
  }

  function adoptTrust(bundle: TrustBundle): TrustBundle {
    assertOpen()
    const saved = store.saveTrust(bundle)
    rebuild()
    return cloneJson({ ...saved, ledgerHead: saved.ledgerHead! })
  }

  function changeDevice(deviceId: string, change: { role?: DeviceRole, status?: 'active' | 'revoked' | 'suspended' }, publishOptions: PublishTrustOptions = {}): TrustBundle {
    const devices = managedDevices().map(input => input.device.deviceId === deviceId ? { ...input, ...change } : input)
    if (!devices.some(input => input.device.deviceId === deviceId)) fail('UNKNOWN_DEVICE', { field: deviceId })
    return publish(devices, publishOptions)
  }

  function createSyncRecordAndHead(payload: unknown): { record: SyncRecord, head: SyncHead } {
    refresh()
    if (recovery && !recovery.verified) fail('RECOVERY_READ_ONLY')
    const records = store.listRecords().filter(record => record.deviceId === identity.device.deviceId && record.deviceGeneration === identity.deviceGeneration)
    const previous = records.at(-1)
    const sequence = records.length + 1
    const key = deviceKey(identity.device.deviceId, identity.deviceGeneration)
    const record = createSyncRecord({
      vaultId,
      device: identity.device,
      deviceGeneration: identity.deviceGeneration,
      sequence,
      previousDigest: previous?.digest ?? '0'.repeat(64),
      payload,
      versionVector: { ...store.getVersionVector(), [key]: sequence },
      roster: store.trustBundle().roster,
      recordedAt: Math.max(now(), (previous?.recordedAt ?? -1) + 1),
    })
    const previousHead = store.getHead(identity.device.deviceId, identity.deviceGeneration)
    const head = createSyncHead({
      record,
      device: identity.device,
      deviceGeneration: identity.deviceGeneration,
      roster: store.trustBundle().roster,
      issuedAt: Math.max(now(), (previousHead?.issuedAt ?? -1) + 1),
    })
    return { record, head }
  }

  function append(record: SyncRecord, head: SyncHead, appendOptions: ServiceAppendOptions = {}) {
    refresh()
    try {
      const { inTransaction = false, ...storeOptions } = appendOptions
      const result = inTransaction
        ? store.applyInTransaction({ ...storeOptions, type: 'append', record, head }) as ReturnType<PersistentMultiDeviceStore['appendSignedRecord']>
        : store.appendSignedRecord(record, head, storeOptions)
      rebuild()
      return result
    } catch (error) {
      rebuild()
      throw error
    }
  }

  function ingest(batch: SyncBatch | SyncRecord[] | { records: SyncRecord[], heads?: SyncHead[], mode?: 'full' | 'incremental' }, appendOptions: ServiceAppendOptions = {}) {
    refresh()
    try {
      const { inTransaction = false, ...storeOptions } = appendOptions
      const result = inTransaction
        ? store.applyInTransaction({
          ...storeOptions,
          type: 'ingest',
          records: Array.isArray(batch) ? batch : batch.records,
          heads: Array.isArray(batch) ? [] : batch.heads ?? [],
          historical: !Array.isArray(batch) && batch.mode === 'full',
          cursor: storeOptions.cursor ?? (!Array.isArray(batch) && 'cursor' in batch ? batch.cursor as SyncCursor : undefined),
        }) as ReturnType<PersistentMultiDeviceStore['ingest']>
        : store.ingest(batch, storeOptions)
      rebuild()
      return result
    } catch (error) {
      rebuild()
      throw error
    }
  }

  function createRecoveryBundle(authentication: ChallengeAuthentication, consumeOptions: { expectedNonce?: string, commandId?: string } = {}): RecoveryBundle {
    refresh()
    const current = store.trustBundle()
    const target = current.roster.roster.devices.find(device => device.deviceId === authentication.deviceId && device.deviceGeneration === authentication.deviceGeneration)
    if (!target || target.status !== 'active') fail('DEVICE_NOT_ACTIVE')
    store.consumeChallenge(authentication, consumeOptions)
    return cloneJson({
      format: 'RecoveryBundle',
      schemaVersion: 1,
      challengeId: authentication.challenge.challengeId,
      ...current,
      records: store.listRecords(),
      heads: store.listHeads(),
    })
  }

  function unlockRecovery(bundle: RecoveryBundle, authentication: ChallengeAuthentication, unlockOptions: { commandId?: string } = {}) {
    refresh()
    if (!recovery || previousGeneration === null) fail('RECOVERY_NOT_REQUIRED')
    // Validate against an isolated session before mutating durable state.
    const candidate = new RecoverySession({
      vaultId,
      device: identity.device,
      deviceGeneration: identity.deviceGeneration,
      previousDeviceGeneration: previousGeneration,
      rootPublicKey: root.rootPublicKey,
      expectedNonce: identity.expectedNonce,
      minimumLedgerSequence: identity.minimumLedgerSequence,
      minimumRevocationCounter: identity.minimumRevocationCounter,
      now,
      ...store.trustBundle(),
    })
    const coverage = candidate.unlock(bundle, authentication)
    const currentTrust = store.trustBundle()
    const bundleTrust: TrustBundle = {
      roster: bundle.roster,
      rosterHistory: bundle.rosterHistory,
      ledgerEntries: bundle.ledgerEntries,
      ledgerHead: bundle.ledgerHead,
    }
    if (!sameTrust(currentTrust, bundleTrust)) store.saveTrust(bundleTrust)
    const existing = store.listRecords()
    const alreadyDurable = existing.length === bundle.records.length
      && existing.every((record, index) => record.digest === bundle.records[index]?.digest)
    if (alreadyDurable) store.consumeChallenge(authentication, { expectedNonce: identity.expectedNonce, commandId: unlockOptions.commandId })
    else store.ingest({ records: bundle.records, heads: bundle.heads, mode: 'full' }, {
      reauthentication: authentication,
      expectedCursor: undefined,
      commandId: unlockOptions.commandId,
    })
    recoveryVerified = true
    rebuild()
    return { mode: recovery?.mode ?? 'ready', verified: true, coverage }
  }

  rebuild()

  const service = {
    get initialized() { return true },
    get restored() { return restored },
    get mode() { return recovery?.mode ?? (chain.canWrite() ? 'ready' : 'read-only') },
    get rootPublicKey() { return root.rootPublicKey },
    listDevices() {
      refresh()
      const current = store.trustBundle()
      return current.roster.roster.devices.map(device => {
        const role = roleFor(current.roster, device.deviceId, device.deviceGeneration)
        const local = device.deviceId === identity.device.deviceId && device.deviceGeneration === identity.deviceGeneration
        return {
          ...publicDevice(device),
          role,
          local,
          canWrite: device.status === 'active' && ['writer', 'admin'].includes(role) && (!local || !recovery || recovery.verified),
        }
      })
    },
    getTrust(): TrustBundle {
      refresh()
      return store.trustBundle()
    },
    getCursor(): SyncCursor { assertOpen(); return store.getCursor() },
    getVersionVector() { assertOpen(); return store.getVersionVector() },
    getHead(deviceId: string, deviceGeneration: number): SyncHead | null { assertOpen(); return store.getHead(deviceId, deviceGeneration) },
    isReadOnly(): boolean { assertOpen(); return recovery?.mode === 'read-only' || !chain.canWrite() },
    listRecords(): SyncRecord[] { assertOpen(); return store.listRecords() },
    listHeads(): SyncHead[] { assertOpen(); return store.listHeads() },
    createSyncRecordAndHead,
    append,
    ingest,
    changes(cursor?: SyncCursor | null, changesOptions: ServiceChangesOptions = {}): SyncBatch {
      assertOpen()
      return store.changes(cursor, changesOptions)
    },
    consumeChallenge(authentication: ChallengeAuthentication, consumeOptions: { expectedNonce?: string, now?: number, commandId?: string } = {}) {
      assertOpen()
      return store.consumeChallenge(authentication, consumeOptions)
    },
    recordRelayNonce(nonce: string, relayOptions: { eventId?: string, now?: number, commandId?: string } = {}): RelayReplayRecord {
      assertOpen()
      return store.recordRelayNonce(nonce, relayOptions)
    },
    markRetentionFloor(deviceId: string, deviceGeneration: number, firstAvailableSequence: number, commandId?: string): number {
      assertOpen()
      const result = store.markRetentionFloor(deviceId, deviceGeneration, firstAvailableSequence, commandId)
      rebuild()
      return result
    },
    publish,
    publishTrust: publish,
    adoptTrust,
    revokeDevice(deviceId: string, publishOptions: PublishTrustOptions = {}) { return changeDevice(deviceId, { status: 'revoked' }, publishOptions) },
    demoteDevice(deviceId: string, role: DeviceRole = 'reader', publishOptions: PublishTrustOptions = {}) { return changeDevice(deviceId, { role }, publishOptions) },
    createRecoveryBundle,
    unlockRecovery,
    recoveryStatus() {
      assertOpen()
      return recovery?.status ?? {
        mode: chain.canWrite() ? 'ready' : 'read-only',
        verified: true,
        deviceId: identity.device.deviceId,
        previousDeviceGeneration: null,
        deviceGeneration: identity.deviceGeneration,
        coverage: store.getVersionVector(),
      }
    },
    snapshot() { assertOpen(); return store.snapshot() },
    close(): void {
      if (closed) return
      closed = true
      manager = null
    },
  }
  return Object.freeze(service)
}

export type MultiDeviceService = ReturnType<typeof createMultiDeviceService>
