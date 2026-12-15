const BLOCKED_NETWORK = new Set(['node:net', 'node:http', 'node:https', 'node:dns', 'node:tls', 'node:dgram', 'net', 'http', 'https', 'dns', 'tls', 'dgram'])
const BLOCKED_EXECUTION = new Set(['node:child_process', 'child_process'])
export function resolve(specifier, context, nextResolve) {
  if (BLOCKED_NETWORK.has(specifier)) throw Object.assign(new Error('NETWORK_FORBIDDEN'), { code: 'NETWORK_FORBIDDEN' })
  if (BLOCKED_EXECUTION.has(specifier)) throw Object.assign(new Error('EXECUTION_FORBIDDEN'), { code: 'EXECUTION_FORBIDDEN' })
  return nextResolve(specifier, context)
}
