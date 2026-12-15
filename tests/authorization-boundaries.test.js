import test from 'node:test'
import assert from 'node:assert/strict'
import { createRpcAuthorizationAdapter } from '../src/context/rpc-authorization-adapter.ts'

const destination = kind => ({ kind, canonical_uri: kind === 'local' ? '' : 'https://example.invalid', account: '', project: '', region: '' })
const manifest = effect => ({ manifest_hash: 'test', effects: [{ tool: 'agentos-context.answer.judge', destination: destination('local'), external_effect: 'none', sync_reachable: false, ...effect }] })

test('authorization rejects destination mismatch and external no-effect bypass', async () => {
  const adapter = createRpcAuthorizationAdapter({ database: {}, authority: {}, policies: { 'agentos-context.answer.judge': 'policy:test' }, providerForEffect: () => ({ provider: 'test', model: 'model:test' }) })
  await assert.rejects(adapter.issueGrant({ principal: {}, payload: {}, manifest: manifest({ external_effect: 'network_write' }), destination: destination('internet') }), { code: 'ROUTE_DESTINATION_MISMATCH' })
  await assert.rejects(adapter.execute({ principal: {}, payload: {}, manifest: manifest({ destination: destination('internet') }), execute: () => { throw new Error('must not execute') } }), { code: 'ROUTE_DESTINATION_FORBIDDEN' })
  let called = false
  await adapter.execute({ principal: {}, payload: {}, manifest: manifest({}), execute: () => { called = true; return 'ok' } })
  assert.equal(called, true)
})
