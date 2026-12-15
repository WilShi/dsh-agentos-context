import {
  createDeviceRoster,
  verifyDeviceRoster,
} from '../e2ee.ts'
import type { DeviceRoster, RootKeyPair } from '../e2ee.ts'
import {
  ZERO_DIGEST,
  canonical,
  cloneJson,
  deepFreeze,
  digestString,
  fail,
  identifier,
  integer,
  sha256,
  signDigest,
  verifyDigest,
} from './crypto.ts'
import type {
  AuthorityContext,
  DeviceRole,
  DeviceRoleBinding,
  LedgerAction,
  ManagedDeviceInput,
  RevocationLedgerEntry,
  RevocationLedgerHead,
  SignedDeviceRoster,
  TrustBundle,
} from './types.ts'

const ROSTER_DOMAIN = 'agentos-multi-device-roster-v1'
const LEDGER_HEAD_DOMAIN = 'agentos-revocation-ledger-head-v1'
const ROLE_RANK: Record<DeviceRole, number> = { reader: 0, writer: 1, admin: 2 }

function unsignedRoster(roster: SignedDeviceRoster) {
  return {
    format: 'MultiDeviceRoster' as const,
    schemaVersion: 1 as const,
    roster: roster.roster,
    roles: roster.roles,
  }
}

function rosterDigest(roster: Omit<SignedDeviceRoster, 'rosterDigest' | 'signature'>): string {
  return sha256(unsignedRoster(roster as SignedDeviceRoster))
}

export function signDeviceRoster(
  roster: DeviceRoster,
  roles: DeviceRoleBinding[],
  root: RootKeyPair,
): SignedDeviceRoster {
  if (roster.rootPublicKey !== root.rootPublicKey) fail('ROOT_KEY_MISMATCH')
  const normalizedRoles = cloneJson(roles).sort((a, b) =>
    a.deviceId.localeCompare(b.deviceId) || a.deviceGeneration - b.deviceGeneration,
  )
  if (normalizedRoles.length !== roster.devices.length) fail('ROSTER_ROLE_MISMATCH')
  const seen = new Set<string>()
  for (const binding of normalizedRoles) {
    identifier(binding.deviceId, 'roles.deviceId')
    integer(binding.deviceGeneration, 'roles.deviceGeneration', 1)
    if (!['reader', 'writer', 'admin'].includes(binding.role)) fail('INVALID_INPUT', { field: 'roles.role' })
    const device = roster.devices.find(entry => entry.deviceId === binding.deviceId)
    const key = binding.deviceId + '@' + binding.deviceGeneration
    if (!device || device.deviceGeneration !== binding.deviceGeneration || seen.has(key)) fail('ROSTER_ROLE_MISMATCH', { field: key })
    seen.add(key)
  }
  const unsigned = { format: 'MultiDeviceRoster' as const, schemaVersion: 1 as const, roster: cloneJson(roster), roles: normalizedRoles }
  const digest = rosterDigest(unsigned)
  const signature = signDigest(ROSTER_DOMAIN, digest, root.rootPrivateKey, root.rootPublicKey)
  return deepFreeze({ ...unsigned, rosterDigest: digest, signature })
}

export function verifySignedDeviceRoster(input: unknown, options: {
  rootPublicKey: string
  now?: number
  expectedVaultId?: string
  minimumRosterEpoch?: number
  minimumRevocationCounter?: number
}): SignedDeviceRoster {
  const value = cloneJson(input) as SignedDeviceRoster
  if (!value || value.format !== 'MultiDeviceRoster' || value.schemaVersion !== 1) fail('UNSUPPORTED_ROSTER')
  const roster = verifyDeviceRoster(value.roster, {
    rootPublicKey: options.rootPublicKey,
    now: options.now,
    expectedVaultId: options.expectedVaultId,
    minimumRosterEpoch: options.minimumRosterEpoch,
    minimumRevocationCounter: options.minimumRevocationCounter,
  })
  digestString(value.rosterDigest, 'rosterDigest')
  const expected = rosterDigest({ format: 'MultiDeviceRoster', schemaVersion: 1, roster, roles: value.roles })
  if (expected !== value.rosterDigest) fail('ROSTER_DIGEST_MISMATCH')
  if (!verifyDigest(ROSTER_DOMAIN, value.rosterDigest, value.signature, options.rootPublicKey)) fail('INVALID_ROSTER_SIGNATURE')
  // Re-run complete role binding checks without needing the root private key.
  if (!Array.isArray(value.roles) || value.roles.length !== roster.devices.length) fail('ROSTER_ROLE_MISMATCH')
  const seen = new Set<string>()
  for (const binding of value.roles) {
    if (!['reader', 'writer', 'admin'].includes(binding.role)) fail('INVALID_INPUT', { field: 'roles.role' })
    const device = roster.devices.find(entry => entry.deviceId === binding.deviceId && entry.deviceGeneration === binding.deviceGeneration)
    const key = binding.deviceId + '@' + binding.deviceGeneration
    if (!device || seen.has(key)) fail('ROSTER_ROLE_MISMATCH', { field: key })
    seen.add(key)
  }
  return deepFreeze(value)
}

export function roleFor(roster: SignedDeviceRoster, deviceId: string, deviceGeneration: number): DeviceRole {
  const role = roster.roles.find(entry => entry.deviceId === deviceId && entry.deviceGeneration === deviceGeneration)
  if (!role) fail('UNKNOWN_DEVICE', { field: deviceId })
  return role.role
}

export function deviceKey(deviceId: string, deviceGeneration: number): string {
  return deviceId + '@' + deviceGeneration
}

function entryDigest(entry: Omit<RevocationLedgerEntry, 'digest'>): string {
  return sha256(entry)
}

function headDigest(head: Omit<RevocationLedgerHead, 'headDigest' | 'signature'>): string {
  return sha256(head)
}

function createLedgerHead(input: {
  vaultId: string
  entries: RevocationLedgerEntry[]
  rosterEpoch: number
  revocationCounter: number
  issuedAt: number
  root: RootKeyPair
}): RevocationLedgerHead {
  const last = input.entries.at(-1)
  const unsigned = {
    format: 'RevocationLedgerHead' as const,
    schemaVersion: 1 as const,
    vaultId: input.vaultId,
    sequence: last?.sequence ?? 0,
    previousDigest: last?.previousDigest ?? ZERO_DIGEST,
    digest: last?.digest ?? ZERO_DIGEST,
    rosterEpoch: input.rosterEpoch,
    revocationCounter: input.revocationCounter,
    issuedAt: input.issuedAt,
  }
  const digest = headDigest(unsigned)
  return deepFreeze({
    ...unsigned,
    headDigest: digest,
    signature: signDigest(LEDGER_HEAD_DOMAIN, digest, input.root.rootPrivateKey, input.root.rootPublicKey),
  })
}

export function verifyRevocationLedger(
  entriesInput: unknown,
  headInput: unknown,
  options: {
    rootPublicKey: string
    expectedVaultId: string
    minimumSequence?: number
    minimumRevocationCounter?: number
  },
): { entries: RevocationLedgerEntry[], head: RevocationLedgerHead } {
  const entries = cloneJson(entriesInput) as RevocationLedgerEntry[]
  const head = cloneJson(headInput) as RevocationLedgerHead
  if (!Array.isArray(entries) || !head || head.format !== 'RevocationLedgerHead' || head.schemaVersion !== 1) fail('INVALID_REVOCATION_LEDGER')
  if (head.vaultId !== options.expectedVaultId) fail('VAULT_MISMATCH')
  let previous = ZERO_DIGEST
  entries.forEach((entry, index) => {
    if (entry.format !== 'RevocationLedgerEntry' || entry.schemaVersion !== 1 || entry.vaultId !== options.expectedVaultId) fail('INVALID_REVOCATION_LEDGER')
    if (entry.sequence !== index + 1 || entry.previousDigest !== previous) fail('REVOCATION_LEDGER_GAP', { field: String(index + 1) })
    integer(entry.toGeneration, 'ledger.toGeneration', 1)
    integer(entry.rosterEpoch, 'ledger.rosterEpoch')
    integer(entry.revocationCounter, 'ledger.revocationCounter')
    integer(entry.recordedAt, 'ledger.recordedAt')
    if (!['enroll', 'revoke', 'demote', 'promote', 'generation'].includes(entry.action)) fail('INVALID_REVOCATION_LEDGER')
    if (!['reader', 'writer', 'admin'].includes(entry.role)) fail('INVALID_REVOCATION_LEDGER')
    const { digest, ...unsigned } = entry
    digestString(digest, 'ledger.digest')
    if (entryDigest(unsigned) !== digest) fail('REVOCATION_LEDGER_DIGEST_MISMATCH')
    previous = digest
  })
  if (head.sequence !== entries.length || head.digest !== previous || head.previousDigest !== (entries.at(-1)?.previousDigest ?? ZERO_DIGEST)) {
    fail('REVOCATION_LEDGER_HEAD_MISMATCH')
  }
  if (options.minimumSequence !== undefined && head.sequence < options.minimumSequence) fail('REVOCATION_LEDGER_ROLLBACK')
  if (options.minimumRevocationCounter !== undefined && head.revocationCounter < options.minimumRevocationCounter) fail('REVOCATION_ROLLBACK')
  const { headDigest: actualHeadDigest, signature, ...unsignedHead } = head
  if (headDigest(unsignedHead) !== actualHeadDigest) fail('REVOCATION_LEDGER_HEAD_MISMATCH')
  if (!verifyDigest(LEDGER_HEAD_DOMAIN, actualHeadDigest, signature, options.rootPublicKey)) fail('INVALID_LEDGER_SIGNATURE')
  return { entries, head: deepFreeze(head) }
}

interface PublishOptions {
  rosterEpoch?: number
  revocationCounter?: number
  notAfter?: number
  recordedAt?: number
}

/** Root-authority API. Devices consume signed snapshots; they never need rootPrivateKey. */
export class DeviceRosterManager {
  readonly vaultId: string
  readonly scope: string
  readonly root: RootKeyPair
  roster: SignedDeviceRoster | null = null
  ledgerHead: RevocationLedgerHead
  readonly ledgerEntries: RevocationLedgerEntry[] = []
  readonly history: SignedDeviceRoster[] = []
  readonly now: () => number

  constructor(context: AuthorityContext & { now?: () => number }) {
    this.root = context.root
    this.vaultId = identifier(context.vaultId, 'vaultId')
    this.scope = identifier(context.scope, 'scope')
    this.now = context.now ?? Date.now
    this.ledgerHead = createLedgerHead({
      vaultId: this.vaultId,
      entries: [],
      rosterEpoch: 0,
      revocationCounter: 0,
      issuedAt: this.now(),
      root: this.root,
    })
  }

  publish(devices: ManagedDeviceInput[], options: PublishOptions = {}): SignedDeviceRoster {
    if (!Array.isArray(devices) || devices.length < 1) fail('INVALID_INPUT', { field: 'devices' })
    const previousRoster = this.roster
    const previousEpoch = previousRoster?.roster.rosterEpoch ?? 0
    const previousCounter = previousRoster?.roster.revocationCounter ?? 0
    const rosterEpoch = options.rosterEpoch ?? previousEpoch + 1
    if (rosterEpoch <= previousEpoch) fail('ROSTER_ROLLBACK')
    const changes: { device: ManagedDeviceInput, action: LedgerAction, fromGeneration: number | null }[] = []
    for (const next of devices) {
      const previous = previousRoster?.roster.devices.find(entry => entry.deviceId === next.device.deviceId)
      const previousRole = previousRoster?.roles.find(entry => entry.deviceId === next.device.deviceId)?.role
      const nextRole = next.role ?? previousRole ?? 'writer'
      let action: LedgerAction | null = null
      if (!previous) action = 'enroll'
      else if (next.status === 'revoked' && previous.status !== 'revoked') action = 'revoke'
      else if (previous.deviceGeneration !== next.deviceGeneration) action = 'generation'
      else if (ROLE_RANK[nextRole] < ROLE_RANK[previousRole ?? 'reader']) action = 'demote'
      else if (nextRole !== previousRole || (previous.status === 'revoked' && next.status !== 'revoked')) action = 'promote'
      if (action) changes.push({ device: { ...next, role: nextRole }, action, fromGeneration: previous?.deviceGeneration ?? null })
    }
    const requiredCounter = previousCounter + changes.filter(change => ['revoke', 'demote', 'generation'].includes(change.action)).length
    const revocationCounter = options.revocationCounter ?? requiredCounter
    if (revocationCounter < requiredCounter) fail('REVOCATION_COUNTER_REQUIRED')
    const at = options.recordedAt ?? this.now()
    const nativeRoster = createDeviceRoster({
      root: this.root,
      vaultId: this.vaultId,
      rosterEpoch,
      revocationCounter,
      notAfter: options.notAfter ?? at + 24 * 60 * 60 * 1000,
      devices: devices.map(input => ({
        device: input.device,
        deviceGeneration: input.deviceGeneration,
        scope: this.scope,
        status: input.status ?? 'active',
      })),
    })
    const roles = devices.map(input => ({
      deviceId: input.device.deviceId,
      deviceGeneration: input.deviceGeneration,
      role: input.role ?? previousRoster?.roles.find(role => role.deviceId === input.device.deviceId)?.role ?? 'writer',
    }))
    const signed = signDeviceRoster(nativeRoster, roles, this.root)
    for (const change of changes) {
      const previousDigest = this.ledgerEntries.at(-1)?.digest ?? ZERO_DIGEST
      const unsigned: Omit<RevocationLedgerEntry, 'digest'> = {
        format: 'RevocationLedgerEntry',
        schemaVersion: 1,
        vaultId: this.vaultId,
        sequence: this.ledgerEntries.length + 1,
        previousDigest,
        deviceId: change.device.device.deviceId,
        fromGeneration: change.fromGeneration,
        toGeneration: change.device.deviceGeneration,
        action: change.action,
        role: change.device.role ?? 'writer',
        rosterEpoch,
        revocationCounter,
        recordedAt: at,
      }
      this.ledgerEntries.push(deepFreeze({ ...unsigned, digest: entryDigest(unsigned) }))
    }
    this.roster = signed
    this.history.push(signed)
    this.ledgerHead = createLedgerHead({
      vaultId: this.vaultId,
      entries: this.ledgerEntries,
      rosterEpoch,
      revocationCounter,
      issuedAt: at,
      root: this.root,
    })
    return signed
  }

  trustBundle(): TrustBundle {
    if (!this.roster) fail('ROSTER_REQUIRED')
    return cloneJson({
      roster: this.roster,
      rosterHistory: this.history,
      ledgerEntries: this.ledgerEntries,
      ledgerHead: this.ledgerHead,
    })
  }

  rosterForEpoch(epoch: number): SignedDeviceRoster {
    const roster = this.history.find(entry => entry.roster.rosterEpoch === epoch)
    if (!roster) fail('UNKNOWN_ROSTER_EPOCH', { field: String(epoch) })
    return roster
  }
}

export function verifyRosterHistory(input: unknown, options: {
  rootPublicKey: string
  expectedVaultId: string
  now?: number
}): SignedDeviceRoster[] {
  const history = cloneJson(input) as SignedDeviceRoster[]
  if (!Array.isArray(history) || !history.length) fail('ROSTER_REQUIRED')
  let epoch = -1
  let counter = -1
  const verified = history.map(roster => {
    // Historical rosters may legitimately be expired; their signatures and epochs
    // still authenticate old records. Only the current roster needs a live notAfter.
    const current = verifySignedDeviceRoster(roster, {
      rootPublicKey: options.rootPublicKey,
      expectedVaultId: options.expectedVaultId,
      minimumRosterEpoch: epoch < 0 ? undefined : epoch + 1,
      minimumRevocationCounter: counter < 0 ? undefined : counter,
      now: roster === history.at(-1) ? options.now : 0,
    })
    if (current.roster.rosterEpoch <= epoch || current.roster.revocationCounter < counter) fail('ROSTER_ROLLBACK')
    epoch = current.roster.rosterEpoch
    counter = current.roster.revocationCounter
    return current
  })
  return verified
}

export function rosterSummary(roster: SignedDeviceRoster) {
  return {
    vaultId: roster.roster.vaultId,
    rosterEpoch: roster.roster.rosterEpoch,
    revocationCounter: roster.roster.revocationCounter,
    rosterDigest: roster.rosterDigest,
    deviceCount: roster.roster.devices.length,
  }
}

export function canonicalRoster(roster: SignedDeviceRoster): string {
  return canonical(roster)
}
