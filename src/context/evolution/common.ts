import {
  createPrivateKey,
  createPublicKey,
  sign as ed25519Sign,
  verify as ed25519Verify,
  type KeyObject,
} from 'node:crypto'
import { RESOURCE_FIELDS, isHash, isUint, jcs, sha256Canonical, type ResourceScope } from '../../evidence/canonical.ts'

export { isHash, isUint, jcs, sha256Canonical, RESOURCE_FIELDS }
export type { ResourceScope }

export class EvolutionError extends Error {
  readonly code: string
  readonly details?: Readonly<Record<string, unknown>>

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'EvolutionError'
    this.code = code
    this.details = details === undefined ? undefined : deepFreeze(clone(details))
  }
}

export function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new EvolutionError(code, message, details)
}

export function assertCondition(condition: unknown, code: string, message: string, details?: Record<string, unknown>): asserts condition {
  if (!condition) fail(code, message, details)
}

export function clone<T>(value: T): T {
  return structuredClone(value)
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

export function snapshot<T>(value: T): T {
  return deepFreeze(clone(value))
}

export function record(value: unknown, field: string): Record<string, unknown> {
  assertCondition(value !== null && typeof value === 'object' && !Array.isArray(value), 'SCHEMA_TYPE', field + ' must be an object')
  return value as Record<string, unknown>
}

export function exactFields(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[], field: string): void {
  for (const key of required) assertCondition(Object.hasOwn(value, key), 'SCHEMA_REQUIRED', field + '.' + key + ' is required')
  for (const key of Object.keys(value)) assertCondition(allowed.includes(key), 'SCHEMA_UNKNOWN_FIELD', field + '.' + key + ' is not allowed')
}

export function text(value: unknown, field: string, nonEmpty = true): string {
  assertCondition(typeof value === 'string' && (!nonEmpty || value.length > 0), 'SCHEMA_TYPE', field + ' must be ' + (nonEmpty ? 'a non-empty' : 'a') + ' string')
  assertCondition(value === value.normalize('NFC'), 'SCHEMA_NFC', field + ' must use NFC')
  return value
}

export function hash(value: unknown, field: string): string {
  assertCondition(isHash(value), 'SCHEMA_HASH', field + ' must be a SHA-256 digest')
  return value
}

export function uint(value: unknown, field: string, minimum = 0): number {
  assertCondition(isUint(value) && value >= minimum, 'SCHEMA_UINT', field + ' must be a safe integer >= ' + minimum)
  return value
}

export function finiteNumber(value: unknown, field: string, minimum = 0): number {
  assertCondition(typeof value === 'number' && Number.isFinite(value) && value >= minimum, 'SCHEMA_NUMBER', field + ' must be a finite number >= ' + minimum)
  return value
}

export function boolean(value: unknown, field: string): boolean {
  assertCondition(typeof value === 'boolean', 'SCHEMA_BOOLEAN', field + ' must be boolean')
  return value
}

export function oneOf<T extends string>(value: unknown, values: readonly T[], field: string): T {
  assertCondition(typeof value === 'string' && values.includes(value as T), 'SCHEMA_ENUM', field + ' must be one of ' + values.join(', '))
  return value as T
}

export function timestamp(value: unknown, field: string): number {
  return uint(value, field)
}

export function assertNotExpired(notAfter: number, now: number, code = 'GRANT_EXPIRED'): void {
  timestamp(now, 'now')
  assertCondition(now < notAfter, code, 'The authorization or evidence is expired', { now, not_after: notAfter })
}

export function resourceWithin(actual: ResourceScope, ceiling: ResourceScope, field: string): void {
  for (const key of RESOURCE_FIELDS) {
    uint(actual[key], field + '.' + key)
    uint(ceiling[key], 'ceiling.' + key)
    assertCondition(actual[key] <= ceiling[key], 'RESOURCE_LIMIT_EXCEEDED', field + '.' + key + ' exceeds its approved limit', { actual: actual[key], ceiling: ceiling[key] })
  }
}

export interface RawEd25519KeyPair {
  publicKey: string
  privateKey: string
}

export type PublicKeyInput = string | KeyObject
export type PrivateKeyInput = string | { privateKey: string, publicKey: string } | KeyObject

export function ed25519PublicKey(input: PublicKeyInput): KeyObject {
  if (typeof input !== 'string') return input
  assertCondition(/^[A-Za-z0-9_-]{43}$/.test(input), 'KEY_ENCODING_INVALID', 'An Ed25519 public key must be canonical base64url for 32 bytes')
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: input }, format: 'jwk' })
}

export function ed25519PrivateKey(input: PrivateKeyInput): KeyObject {
  if (typeof input === 'object' && 'type' in input) return input as KeyObject
  const pair = typeof input === 'string' ? null : input
  const privateRaw = typeof input === 'string' ? input : pair?.privateKey
  const publicRaw = pair?.publicKey
  assertCondition(typeof privateRaw === 'string' && typeof publicRaw === 'string', 'KEY_ENCODING_INVALID', 'A raw Ed25519 private key requires its matching public key')
  assertCondition(/^[A-Za-z0-9_-]{43}$/.test(privateRaw) && /^[A-Za-z0-9_-]{43}$/.test(publicRaw), 'KEY_ENCODING_INVALID', 'Ed25519 keys must be canonical base64url for 32 bytes')
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: privateRaw, x: publicRaw }, format: 'jwk' })
  const derived = createPublicKey(key).export({ format: 'jwk' }) as { x?: string }
  assertCondition(derived.x === publicRaw, 'KEY_PAIR_MISMATCH', 'The Ed25519 private and public keys do not match')
  return key
}

export function signCanonical(domain: string, value: unknown, privateKey: PrivateKeyInput): string {
  const payload = Buffer.concat([Buffer.from(domain + '\0', 'utf8'), Buffer.from(jcs(value), 'utf8')])
  return ed25519Sign(null, payload, ed25519PrivateKey(privateKey)).toString('base64url')
}

export function verifyCanonical(domain: string, value: unknown, signature: unknown, publicKey: PublicKeyInput): boolean {
  assertCondition(typeof signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signature), 'SIGNATURE_INVALID', 'An Ed25519 signature must be canonical base64url for 64 bytes')
  const payload = Buffer.concat([Buffer.from(domain + '\0', 'utf8'), Buffer.from(jcs(value), 'utf8')])
  try {
    return ed25519Verify(null, payload, ed25519PublicKey(publicKey), Buffer.from(signature, 'base64url'))
  } catch {
    return false
  }
}

export function digestWithout(value: Record<string, unknown>, ...fields: string[]): string {
  const body = { ...value }
  for (const field of fields) delete body[field]
  return sha256Canonical(body)
}
