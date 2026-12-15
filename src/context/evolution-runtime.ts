import { createLocalWriter } from './local-writer.js'
import { createEvolutionWriterCommands, createPersistentEvolutionStore, type EvolutionLocalWriter, type PersistentEvolutionStore } from './evolution-store.ts'
import { createEvolutionService, type EvolutionService } from './evolution-service.ts'
import { EvolutionSignerVault, type EvolutionSigner, type EvolutionSignerKeychainAdapter, type EvolutionSignerSecret } from './evolution-signer.ts'
import type { KnownGoodSigner } from './evolution/known-good.ts'
import { sha256Canonical } from './evolution/common.ts'
import { PersistentRevocationFeed } from './revocation-feed.ts'
import path from 'node:path'

export interface EvolutionRuntimeOptions {
  database: Parameters<typeof createLocalWriter>[0]['database']
  coordinator?: Parameters<typeof createLocalWriter>[0]['coordinator']
  directory: string
  secret?: EvolutionSignerSecret
  keychain?: EvolutionSignerKeychainAdapter
  signerId?: string
  storeId?: string
  actor?: string
  now?: () => number
}

export interface EvolutionRuntime {
  service: EvolutionService
  store: PersistentEvolutionStore
  writer: EvolutionLocalWriter
  vault: EvolutionSignerVault
  revocationVault: EvolutionSignerVault
  revocationFeed: PersistentRevocationFeed
  close(): Promise<void>
}

export function evolutionServiceSigner(signer: EvolutionSigner): KnownGoodSigner & { publicKey: string } {
  return { signerId: signer.signerId, privateKey: { privateKey: signer.privateKey, publicKey: signer.publicKey }, publicKey: signer.publicKey }
}

export function defaultEvolutionKnownGood(publicKey: string) {
  return {
    artifact_digest: sha256Canonical({ schema: 'agentos-evolution/known-good-genesis/v1', signer: publicKey }),
    known_good_digest: '',
    effects: [],
    dynamic_edges: [],
    approved_dependency_digests: [],
  }
}

export async function createEvolutionRuntime(options: EvolutionRuntimeOptions): Promise<EvolutionRuntime> {
  const vault = await EvolutionSignerVault.open({
    directory: options.directory,
    signerId: options.signerId,
    secret: options.secret,
    keychain: options.keychain,
    now: options.now,
  })
  const signer = evolutionServiceSigner(vault.getSigner())
  const revocationVault = await EvolutionSignerVault.open({ directory: path.join(options.directory, 'revocation'), signerId: 'revocation-signer', secret: options.secret, keychain: options.keychain, now: options.now })
  const revocationSigner = evolutionServiceSigner(revocationVault.getSigner())
  const revocationFeed = new PersistentRevocationFeed({ database: options.database, signer: revocationSigner, now: options.now })
  if (revocationFeed.head().sequence === 0) revocationFeed.issue({ kind: 'release', id: 'genesis', reason: 'Revocation feed initialized', notAfter: (options.now ?? Date.now)() + 365 * 24 * 60 * 60 * 1000 })
  let writer: EvolutionLocalWriter | undefined
  let service: EvolutionService | undefined
  try {
    const commandOptions = {
      database: options.database,
      knownGoodPublicKey: signer.publicKey,
      rolloutSigners: { [signer.signerId]: signer.publicKey },
      now: options.now,
    }
    writer = createLocalWriter({
      database: options.database,
      role: 'evolution',
      coordinator: options.coordinator,
      commands: createEvolutionWriterCommands(commandOptions),
      now: options.now,
    })
    const store = createPersistentEvolutionStore({
      writer,
      knownGoodPublicKey: signer.publicKey,
      rolloutSigners: { [signer.signerId]: signer.publicKey },
      now: options.now,
    })
    service = createEvolutionService({
      store,
      writer,
      signer,
      ownsWriter: true,
      actor: options.actor,
      storeId: options.storeId,
      initialKnownGood: defaultEvolutionKnownGood(signer.publicKey),
      now: options.now,
      revocationStatus: digest => revocationFeed.status(digest, (options.now ?? Date.now)()),
      revocationSequence: () => revocationFeed.head().sequence,
    })
    return {
      service,
      store,
      writer,
      vault,
      revocationVault,
      revocationFeed,
      async close() {
        try { await service!.close() }
        finally {
          try { await revocationFeed.close() }
          finally {
            try { await revocationVault.close() }
            finally { await vault.close() }
          }
        }
      },
    }
  } catch (error) {
    if (service) await service.close().catch(() => {})
    else if (writer) await Promise.resolve(writer.close?.()).catch(() => {})
    await revocationFeed.close().catch(() => {})
    await revocationVault.close().catch(() => {})
    await vault.close().catch(() => {})
    throw error
  }
}
