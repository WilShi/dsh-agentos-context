/**
 * RPC scope authorization.
 *
 * Verified principals are authoritative. Payload userId/scopeId/authorizedScopeIds
 * never enlarge identity. Legacy direct calls retain the old workspace behavior,
 * but a transport call without a verified principal is rejected by rpc-service.
 */
import { GLOBAL_SCOPE_ID, createEntityScope, resolveContextIdentity } from './scope.js'
import {
  assertVerifiedPrincipal,
  isVerifiedPrincipal,
  principalFromAuthenticatedSession,
  principalHasCapability,
} from './authorization.ts'

export const IDENTITY_SCOPE_KINDS = Object.freeze(['user', 'agent', 'app'])
const WORKSPACE_PREFIXES = Object.freeze(['local:', 'session:', 'run:'])

function kindOf(scopeId) {
  const separator = scopeId.indexOf(':')
  return separator > 0 ? scopeId.slice(0, separator) : ''
}

function identityScopesOfSession(session, config) {
  try {
    return resolveContextIdentity({ session }, config).scopes
      .filter(row => IDENTITY_SCOPE_KINDS.includes(row.kind))
      .map(row => row.id)
  } catch {
    return []
  }
}

export function configuredIdentityScope(config, kind) {
  const value = kind === 'user' ? config?.scopeUserId : kind === 'agent' ? config?.scopeAgentId : config?.scopeAppId
  return typeof value === 'string' && value.trim() ? createEntityScope(kind, value) : null
}

function allowsVerifiedScope(scopeId, principal, config) {
  assertVerifiedPrincipal(principal)
  if (principalHasCapability(principal, 'scope:*')) return true
  if (scopeId === GLOBAL_SCOPE_ID) {
    // Global memory is never implied by an ordinary same-workspace scope grant.
    return principalHasCapability(principal, 'scope:global', 'global:read', 'global:write')
  }
  if (scopeId.startsWith('external:') || kindOf(scopeId) === 'external') {
    return principalHasCapability(principal, 'scope:external')
      && (principal.externalScopeIds.includes('*') || principal.externalScopeIds.includes(scopeId))
  }
  if (principal.scopeIds.includes('*') || principal.scopeIds.includes(scopeId)) return true
  // Configured identity scopes are defaults for host-issued principals only;
  // config alone cannot enlarge a principal issued for another session.
  if (principal.issuer === 'authenticated-session' && IDENTITY_SCOPE_KINDS.includes(kindOf(scopeId))) {
    return configuredIdentityScope(config, kindOf(scopeId)) === scopeId
      && principalHasCapability(principal, 'scope:configured')
  }
  return false
}

export function createRpcScopePolicy({ config = {}, sessions } = {}) {
  const vouched = new Set()
  const trustedSessions = new Set()
  const trust = sessionOrPrincipal => {
    // Direct trusted-host compatibility may name a session in the host registry.
    // rpc-service never passes payload.sessionId to this function.
    if (typeof sessionOrPrincipal === 'string') {
      const registered = sessionOrPrincipal && typeof sessions?.get === 'function' ? sessions.get(sessionOrPrincipal) : null
      if (!registered) return null
      for (const id of identityScopesOfSession(registered, config)) vouched.add(id)
      trustedSessions.add(registered)
      return registered
    }
    if (isVerifiedPrincipal(sessionOrPrincipal)) {
      for (const id of sessionOrPrincipal.scopeIds) vouched.add(id)
      return sessionOrPrincipal
    }
    if (!sessionOrPrincipal || typeof sessionOrPrincipal !== 'object' || Array.isArray(sessionOrPrincipal)) return null
    const session = sessionOrPrincipal
    const principal = principalFromAuthenticatedSession(session, {
      scopeIds: identityScopesOfSession(session, config), capabilities: ['rpc:read'],
    })
    trustedSessions.add(session)
    for (const id of identityScopesOfSession(session, config)) vouched.add(id)
    return principal
  }
  const allows = (scopeId, input = {}) => {
    if (typeof scopeId !== 'string' || scopeId.length === 0) return false
    if (input.principal !== undefined && input.principal !== null) {
      try {
        assertVerifiedPrincipal(input.principal)
        if (!input.principal.legacy) return allowsVerifiedScope(scopeId, input.principal, config)
        // Pre-principal in-process behavior is retained only for the branded
        // direct compatibility identity, never for a remote authenticated one.
        if (scopeId === GLOBAL_SCOPE_ID || WORKSPACE_PREFIXES.some(prefix => scopeId.startsWith(prefix))) return true
        const kind = kindOf(scopeId)
        if (!IDENTITY_SCOPE_KINDS.includes(kind)) return true
        return config?.allowForeignScopeIds === true || configuredIdentityScope(config, kind) === scopeId || vouched.has(scopeId)
      } catch { return false }
    }
    if (trustedSessions.has(input.session)) return vouched.has(scopeId)
    // Compatibility is confined to direct in-process callers. The RPC handler
    // supplies a legacy branded principal there and never takes this branch for HTTP.
    if (scopeId === GLOBAL_SCOPE_ID) return true
    if (WORKSPACE_PREFIXES.some(prefix => scopeId.startsWith(prefix))) return true
    const kind = kindOf(scopeId)
    if (!IDENTITY_SCOPE_KINDS.includes(kind)) return true
    if (config?.allowForeignScopeIds === true) return true
    if (configuredIdentityScope(config, kind) === scopeId) return true
    return vouched.has(scopeId)
  }
  const assert = (scopeId, input = {}) => {
    if (!allows(scopeId, input)) {
      const error = new Error('scope forbidden')
      error.code = 'SCOPE_FORBIDDEN'
      error.field = 'scopeId'
      throw error
    }
  }
  const session = sessionId => typeof sessionId === 'string' && sessionId && typeof sessions?.get === 'function'
    ? sessions.get(sessionId) : undefined
  return { allows, assert, trust, session }
}

/** Hide scope rows a caller may not use from bootstrap/scopes responses. */
export function filterBootstrapScopes(value, policy, input = {}) {
  if (!value || typeof value !== 'object') return value
  const keep = row => row && typeof row.id === 'string' ? policy.allows(row.id, input) : false
  const allowedIds = new Set()
  const scopes = Array.isArray(value.scopes) ? value.scopes.filter(keep) : []
  for (const row of scopes) allowedIds.add(row.id)
  const currentScopes = Array.isArray(value.currentScopes) ? value.currentScopes.filter(keep) : value.currentScopes
  if (Array.isArray(currentScopes)) for (const row of currentScopes) allowedIds.add(row.id)
  const recallOrder = Array.isArray(value.recallOrder) ? value.recallOrder.filter(id => allowedIds.has(id)) : value.recallOrder
  const compatibilityScopes = Array.isArray(value.compatibilityScopes)
    ? value.compatibilityScopes.filter(id => policy.allows(id, input)) : value.compatibilityScopes
  return { ...value, scopes, currentScopes, recallOrder, compatibilityScopes }
}
