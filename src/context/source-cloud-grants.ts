import { createLegacyDirectPrincipal, createRpcEffectManifest, normalizeDestination, normalizedPayloadDigest } from './authorization.ts'

export class SourceCloudGrantController {
  registry: any
  authority: any
  principal: any
  constructor(options: any = {}) {
    this.registry = options.registry
    this.authority = options.authority
    this.principal = options.principal ?? createLegacyDirectPrincipal()
  }
  payload(source: any, content: any): any { return { sourceId: source.id, scopeId: source.scope, content } }
  async grant(input: any): Promise<any> {
    if (!this.registry.db) throw Object.assign(new Error('Persistent cloud grant storage is required'), { code: 'ROUTE_GRANT_REQUIRED' })
    if (!this.authority) throw Object.assign(new Error('A RouteGrant authority is required'), { code: 'ROUTE_GRANT_REQUIRED' })
    const source = this.registry.assertActive(input.sourceId, input.scopeId)
    if (typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content, 'utf8') > 4 * 1024 * 1024) throw Object.assign(new Error('Cloud embedding content is required and limited to 4 MiB'), { code: 'INVALID_INPUT' })
    const destination = normalizeDestination(input.destination ?? { kind: 'internet', canonical_uri: input.endpoint, account: input.account ?? '', project: input.project ?? '', region: input.region ?? '' })
    if (['none', 'local'].includes(destination.kind)) throw Object.assign(new Error('Cloud processing requires a remote destination'), { code: 'ROUTE_DESTINATION_FORBIDDEN' })
    const provider = input.providerId ?? 'gateway', model = String(input.model ?? '').trim()
    if (!model) throw Object.assign(new Error('An embedding model is required'), { code: 'INVALID_INPUT' })
    const payload = this.payload(source, input.content), contentDigest = normalizedPayloadDigest(payload)
    const policyId = 'source-embedding:' + source.id
    const policy = {
      policyId, issuer: this.principal.issuer, subject: this.principal.subject, deviceId: this.principal.deviceId, audience: this.principal.audience,
      action: 'agentos-context.knowledge.embedding', purposes: ['tuning'], dataClasses: ['personal_content'], destinations: [destination], provider,
      models: [model], retention: 'source-authorized', notAfter: input.notAfter ?? Date.now() + 24 * 60 * 60 * 1000,
      budgets: { callCount: 1000, tokenCount: 1000000, costMicros: 1000000000, networkBytes: 1000000000 },
    }
    const previous = this.authority.getPolicy?.(policyId)
    const policyInput = { ...policy, revocationSequence: previous?.revocation_sequence ?? 1 }
    if (this.authority.renewPolicy) await this.authority.renewPolicy(policyInput)
    else await this.authority.registerPolicy(policyInput)
    const manifest = createRpcEffectManifest({ principal: this.principal, endpoint: 'knowledge/embedding', payload, destination })
    const grant = await this.authority.issueGrant({ policyId, principal: this.principal, payload, manifest, destination, provider, model, notAfter: input.notAfter })
    this.registry.db.run('INSERT INTO source_cloud_grants(source_id,content_digest,nonce,created_at,consumed_at) VALUES(?,?,?,?,NULL) ON CONFLICT(source_id,content_digest) DO UPDATE SET nonce=excluded.nonce,created_at=excluded.created_at,consumed_at=NULL', source.id, contentDigest, grant.nonce, Date.now())
    this.registry.updateCloudConfig(source.id, { processingPolicy: 'remote-authorized', cloudDestination: destination, cloudProvider: provider, cloudModel: model, cloudContentDigest: contentDigest })
    return { source: this.registry.get(source.id), grant: { grant_id: grant.grant_id, contentDigest, not_after: grant.not_after, destination } }
  }
  revokeSource(sourceId: string): void {
    const policyId = 'source-embedding:' + sourceId
    const previous = this.authority?.getPolicy?.(policyId)
    if (this.authority && previous) this.authority.revokePolicy(policyId, previous.revocation_sequence + 1)
    this.registry.db?.run('UPDATE source_cloud_grants SET consumed_at=COALESCE(consumed_at,?) WHERE source_id=?', Date.now(), sourceId)
  }
  async prepare(input: any): Promise<any> {
    if (!this.registry.db) throw Object.assign(new Error('Persistent cloud grant storage is required'), { code: 'ROUTE_GRANT_REQUIRED' })
    if (!this.authority) throw Object.assign(new Error('A RouteGrant authority is required'), { code: 'ROUTE_GRANT_REQUIRED' })
    const source = this.registry.assertActive(input.sourceId, input.scopeId)
    if (source.config.processingPolicy !== 'remote-authorized') throw Object.assign(new Error('Cloud processing was not authorized for this source'), { code: 'ROUTE_GRANT_REQUIRED' })
    const payload = this.payload(source, input.content), contentDigest = normalizedPayloadDigest(payload)
    if (source.config.cloudContentDigest !== contentDigest) throw Object.assign(new Error('Cloud grant payload digest mismatch'), { code: 'ROUTE_PAYLOAD_MISMATCH' })
    const destination = normalizeDestination(source.config.cloudDestination)
    if (input.providerModel !== source.config.cloudModel) throw Object.assign(new Error('Cloud grant model does not match the configured provider'), { code: 'ROUTE_POLICY_FORBIDDEN' })
    let providerBaseUrl = ''
    try { providerBaseUrl = new URL(String(input.providerBaseUrl ?? '')).href } catch { throw Object.assign(new Error('Cloud provider destination is unavailable'), { code: 'ROUTE_DESTINATION_FORBIDDEN' }) }
    if (providerBaseUrl !== destination.canonical_uri) throw Object.assign(new Error('Cloud grant destination does not match the configured provider'), { code: 'ROUTE_DESTINATION_MISMATCH' })
    const row = this.registry.db.get('SELECT nonce,consumed_at FROM source_cloud_grants WHERE source_id=? AND content_digest=? ORDER BY created_at DESC LIMIT 1', source.id, contentDigest)
    if (row?.consumed_at !== null && row?.consumed_at !== undefined) throw Object.assign(new Error('Cloud embedding grant was already consumed'), { code: 'ROUTE_GRANT_REPLAY' })
    if (!row) throw Object.assign(new Error('A single-use cloud embedding grant is required'), { code: 'ROUTE_GRANT_REQUIRED' })
    const manifest = createRpcEffectManifest({ principal: this.principal, endpoint: 'knowledge/embedding', payload, destination })
    return { source, payload, contentDigest, destination, manifest, nonce: row.nonce }
  }
  async authorize(input: any): Promise<any> {
    const prepared = await this.prepare(input)
    const checked = await this.authority.checkGrant({ grant: prepared.nonce, principal: this.principal, payload: prepared.payload, manifest: prepared.manifest, destination: prepared.destination })
    return Object.freeze({
      sourceId: input.sourceId, scopeId: input.scopeId, contentDigest: prepared.contentDigest, grantId: checked.grant_id,
      consume: async (actual: any = {}) => {
        if (actual.content !== input.content) throw Object.assign(new Error('Cloud capability content mismatch'), { code: 'ROUTE_PAYLOAD_MISMATCH' })
        const provider = actual.provider
        const providerModel = provider?.getModelName?.() ?? input.providerModel
        const description = await provider?.describe?.()
        const providerBaseUrl = description?.baseUrl ?? provider?.baseUrl ?? input.providerBaseUrl
        return this.consume({ ...input, content: input.content, providerModel, providerBaseUrl })
      },
    })
  }
  async consume(input: any): Promise<any> {
    const prepared = await this.prepare(input)
    const consumed = await this.authority.consume({ grant: prepared.nonce, principal: this.principal, payload: prepared.payload, manifest: prepared.manifest, destination: prepared.destination, mutation: () => ({ accepted: true }) })
    this.registry.db.run('UPDATE source_cloud_grants SET consumed_at=? WHERE nonce=?', Date.now(), prepared.nonce)
    return { verified: true, grantId: consumed.grant.grant_id, eventId: consumed.eventId, contentDigest: prepared.contentDigest }
  }
}
