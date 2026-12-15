import Module from 'node:module'
const network = new Set(['node:net', 'node:http', 'node:https', 'node:dns', 'node:tls', 'node:dgram', 'net', 'http', 'https', 'dns', 'tls', 'dgram'])
const execution = new Set(['node:child_process', 'child_process'])
const original = Module._load
Module._load = function(request, parent, isMain) {
  if (network.has(request)) throw Object.assign(new Error('NETWORK_FORBIDDEN'), { code: 'NETWORK_FORBIDDEN' })
  if (execution.has(request)) throw Object.assign(new Error('EXECUTION_FORBIDDEN'), { code: 'EXECUTION_FORBIDDEN' })
  return original.call(this, request, parent, isMain)
}
