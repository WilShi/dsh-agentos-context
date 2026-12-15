import test from 'node:test'
import assert from 'node:assert/strict'
import { withRouteEventId, withRouteEventLlm } from '../src/context/rpc-authorization-adapter.ts'

test('trusted route event id cannot be overridden by stream options', async () => {
  let captured
  const llm = { stream(options) { captured = options; return (async function* () {})() } }
  const wrapped = withRouteEventLlm(llm)
  await withRouteEventId('trusted-event', async () => { for await (const _ of wrapped.stream({ routeEventId: 'forged-event' })) {} })
  assert.equal(captured.routeEventId, 'trusted-event')
  assert.equal(captured.requestId, 'trusted-event')
  assert.equal(captured.idempotencyKey, 'trusted-event')
  for await (const _ of wrapped.stream({ routeEventId: 'explicit-event' })) {}
  assert.equal(captured.routeEventId, 'explicit-event')
})
