import path from 'node:path'
import { getOrCreateIdentity, readPublicDeviceRoster } from './key-vault.ts'
import { createPersistentSyncState } from './sync-state.js'
import type { KeyVaultIdentity } from './key-vault.ts'

interface ProductionSecurityOptions {
  contextStore: { localWriter?: { database: unknown }, dbPath?: string }
  directory?: string
  deviceId?: string
  scope?: string
  recoverySecret?: string | Uint8Array
  now?: number
  notAfter?: number
}

export function securityPublicState(identity: KeyVaultIdentity) {
  return Object.freeze({
    vaultId: identity.vaultId,
    deviceId: identity.device.deviceId,
    deviceGeneration: identity.deviceGeneration,
    rootPublicKey: identity.root.rootPublicKey,
    roster: identity.roster,
  })
}

export async function createProductionSecurity(options: ProductionSecurityOptions) {
  const database = options.contextStore?.localWriter?.database
  if (!database) throw Object.assign(new Error('A context LocalWriter is required'), { code: 'LOCAL_WRITER_REQUIRED' })
  const directory = options.directory ?? path.join(path.dirname(options.contextStore.dbPath ?? '.'), 'security')
  const identityResult = await getOrCreateIdentity({
    directory,
    deviceId: options.deviceId ?? 'device:local',
    scope: options.scope ?? 'local',
    recoverySecret: options.recoverySecret,
    now: options.now,
    notAfter: options.notAfter,
  })
  const syncState = createPersistentSyncState({ database })
  const identity = identityResult.identity
  let publicState = securityPublicState(identity)
  const e2ee = {
    rootPublicKey: identity.root.rootPublicKey,
    device: identity.device,
    deviceGeneration: identity.deviceGeneration,
    roster: identity.roster,
  }
  return {
    vault: identityResult.vault,
    identity,
    syncState,
    get public() { return publicState },
    recoverySecret: options.recoverySecret ?? identityResult.recoverySecret,
    generatedRecoverySecret: identityResult.created === true,
    e2ee,
    async refresh() {
      const roster = await readPublicDeviceRoster({ directory, rootPublicKey: identity.root.rootPublicKey, expectedVaultId: identity.vaultId, now: options.now })
      publicState = securityPublicState({ ...identity, roster })
      e2ee.roster = roster
      return publicState
    },
    securityObjects() {
      return [
        { id: 'security/key-vault', kind: 'security', path: path.join(directory, 'key-vault.json'), restorePath: 'security/key-vault.json' },
        { id: 'security/device-roster', kind: 'security', path: path.join(directory, 'device-roster.json'), restorePath: 'security/device-roster.json' },
      ]
    },
    backupState() {
      const snapshot = syncState.snapshot()
      return {
        schemaVersion: 1,
        cursor: snapshot.inboxCursor,
        cursors: {},
        outbox: snapshot.events,
        replays: snapshot.replays ?? [],
        conflicts: snapshot.conflicts ?? [],
        reconciliations: snapshot.reconciliations ?? [],
      }
    },
    async close() {
      await identityResult.vault.close()
    },
  }
}
