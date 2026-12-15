import type { ReplayGuard, ReplayIdentity } from '../e2ee.ts'
import type { ConsolePrincipal } from './remote-console.ts'

export const MULTI_DEVICE_INTEGRATION_BOUNDARIES = Object.freeze({
  e2ee: 'RelayCodec calls the existing encryptSyncEnvelope/decryptSyncEnvelope implementation. Its outer AEAD only hides the existing envelope metadata and applies length padding; it does not replace roster, signature or wrapped-DEK verification.',
  persistentSyncState: 'PersistentSyncState remains the canonical MutationEvent/replay store. MultiDeviceChain adds signed roster, chain-fork, head, cursor and recovery checks; it does not make those in-memory checks durable. A host must persist chain records/heads/trust heads, used challenges and outer relay nonces in the same LocalWriter transaction as domain application.',
  remoteConsole: 'RemoteConsoleServer authenticates its own short-lived console session and emits stable DTO calls only. The host adapter must still invoke createContextRpcHandler with a verified transport principal and authorization/effect grants; a console principal is not silently promoted to a legacy direct principal or LocalWriter lease.',
  legacyGraph: 'Only the stable graph DTO endpoint is mapped. No legacy graph builder, service object, mutable store, function or arbitrary endpoint name is exposed.',
})

export function createPersistentReplayGuard(options: {
  syncState: {
    recordReplay(record: { eventId: string, nonce: string, idempotencyHash: string }): unknown
  }
  idempotencyHashFor(identity: ReplayIdentity): string
}): ReplayGuard {
  return Object.freeze({
    checkAndRecord(identity: ReplayIdentity): void {
      options.syncState.recordReplay({
        eventId: identity.eventId,
        nonce: identity.nonce,
        idempotencyHash: options.idempotencyHashFor(identity),
      })
    },
  })
}

export const CONSOLE_STABLE_RPC_MAP: Readonly<Record<string, string>> = Object.freeze({
  'context.v1.status': 'ops/health',
  'context.v1.scopes': 'scopes',
  'context.v1.memories': 'memories',
  'context.v1.memory': 'memory',
  'context.v1.graph': 'graph',
  'context.v1.memory.save': 'memory/save',
  'context.v1.memory.retire': 'memory/retire',
})

/** The invoke callback is the host's authenticated createContextRpcHandler transport boundary. */
export function createStableConsoleRpcAdapter(invoke: (input: {
  endpoint: string
  params: unknown
  principal: ConsolePrincipal
  remote: boolean
}) => unknown | Promise<unknown>) {
  return async (input: {
    method: string
    params: unknown
    principal: ConsolePrincipal
    remote: boolean
  }) => {
    const endpoint = CONSOLE_STABLE_RPC_MAP[input.method]
    if (!endpoint) throw Object.assign(new Error(input.method), { code: 'METHOD_NOT_FOUND' })
    return invoke({ endpoint, params: input.params, principal: input.principal, remote: input.remote })
  }
}
