import path from 'node:path'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { getOrCreateIdentity, readPublicDeviceRoster, KEY_VAULT_FILENAME } from './key-vault.ts'
import { createPersistentSyncState } from './sync-state.js'
import type { KeyVaultIdentity } from './key-vault.ts'

interface ProductionSecurityOptions {
  contextStore: { localWriter?: { database: unknown }, dbPath?: string }
  directory?: string
  deviceId?: string
  scope?: string
  recoverySecret?: string | Uint8Array
  recoverySecretStore?: { read: () => Promise<string | Uint8Array | undefined>, write: (secret: string | Uint8Array) => Promise<void> }
  credentials?: { modifyRecord?: (key: string, updater: (current: any) => Promise<any> | any) => Promise<any> }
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

export const RECOVERY_SECRET_CREDENTIAL_KEY = 'agentos-context/recovery-secret'

export function createCredentialRecoverySecretStore(credentials: ProductionSecurityOptions['credentials']) {
  if (typeof credentials?.modifyRecord !== 'function') return undefined
  const valid = (record: any) => {
    if (record === undefined) return undefined
    if (record?.kind !== 'grant' || record.payload?.version !== 1 || typeof record.payload?.secret !== 'string' || Buffer.from(record.payload.secret, 'base64url').length !== 32) throw Object.assign(new Error('Invalid recovery secret credential record'), { code: 'RECOVERY_SECRET_STORE_INVALID' })
    return record.payload.secret as string
  }
  return {
    async read() { return valid(await credentials.modifyRecord!(RECOVERY_SECRET_CREDENTIAL_KEY, (current: any) => current)) },
    async write(secret: string | Uint8Array) {
      const value = String(secret)
      if (Buffer.from(value, 'base64url').length !== 32) throw Object.assign(new Error('Invalid recovery secret size'), { code: 'RECOVERY_SECRET_STORE_INVALID' })
      await credentials.modifyRecord!(RECOVERY_SECRET_CREDENTIAL_KEY, (current: any) => {
        const existing = valid(current)
        if (existing === value) return current
        return { kind: 'grant', payload: { version: 1, secret: value } }
      })
    },
  }
}

export async function createProductionSecurity(options: ProductionSecurityOptions) {
  const database = options.contextStore?.localWriter?.database
  if (!database) throw Object.assign(new Error('A context LocalWriter is required'), { code: 'LOCAL_WRITER_REQUIRED' })
  const directory = options.directory ?? path.join(path.dirname(options.contextStore.dbPath ?? '.'), 'security')
  const store = options.recoverySecretStore ?? createCredentialRecoverySecretStore(options.credentials)
  let recoverySecret = options.recoverySecret ?? await store?.read()
  const generatedSecret = recoverySecret === undefined
  if (recoverySecret === undefined) {
    if (!store) throw Object.assign(new Error('A secure recovery-secret store or AGENTOS_RECOVERY_SECRET is required for first startup'), { code: 'RECOVERY_SECRET_REQUIRED' })
    // Never generate or overwrite when a vault already exists: a lost/corrupt secure-store
    // record must fail closed rather than destroy the existing vault's recovery secret.
    if (existsSync(path.join(directory, KEY_VAULT_FILENAME))) throw Object.assign(new Error('An existing vault requires its recovery secret; the secure-store record is missing or unreadable'), { code: 'RECOVERY_SECRET_REQUIRED' })
    recoverySecret = randomBytes(32).toString('base64url')
    await store.write(recoverySecret)
  }
  const identityResult = await getOrCreateIdentity({
    directory,
    deviceId: options.deviceId ?? 'device:local',
    scope: options.scope ?? 'local',
    recoverySecret,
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
    recoverySecret,
    generatedRecoverySecret: generatedSecret && identityResult.created === true,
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
