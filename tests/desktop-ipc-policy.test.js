import test from 'node:test'
import assert from 'node:assert/strict'
import { isRendererRpcMethodAllowed } from '../desktop/rpc-allowlist.mjs'

test('desktop renderer RPC is exact allowlisted and rejects arbitrary admin routes', () => {
  assert.equal(isRendererRpcMethodAllowed('agentos-context/v1/runtime/get'), true)
  assert.equal(isRendererRpcMethodAllowed('memory/save'), true)
  assert.equal(isRendererRpcMethodAllowed('agentos-context/v1/ops/backup'), false)
  assert.equal(isRendererRpcMethodAllowed('agentos-context/v1/evolution/execute'), false)
  assert.equal(isRendererRpcMethodAllowed('agentos-context/v1/memory/save/extra'), false)
  assert.equal(isRendererRpcMethodAllowed('agentos-context/v1/../ops/backup'), false)
  assert.equal(isRendererRpcMethodAllowed(''), false)
  assert.equal(isRendererRpcMethodAllowed(undefined), false)
})
