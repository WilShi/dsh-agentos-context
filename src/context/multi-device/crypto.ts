import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'

export const ZERO_DIGEST = '0'.repeat(64)

export class MultiDeviceError extends Error {
  readonly code: string
  readonly field?: string
  readonly retryable: boolean
  readonly details?: Record<string, unknown>

  constructor(code: string, options: { field?: string, retryable?: boolean, details?: Record<string, unknown> } = {}) {
    super(code)
    this.name = 'MultiDeviceError'
    this.code = code
    this.field = options.field
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

export function fail(code: string, options: { field?: string, retryable?: boolean, details?: Record<string, unknown> } = {}): never {
  throw new MultiDeviceError(code, options)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Strict, bounded JSON cloning also rejects prototype-pollution and accessor keys. */
export function cloneJson<T>(value: T, state: { seen: Set<object>, nodes: number } = { seen: new Set(), nodes: 0 }, depth = 0): T {
  if (++state.nodes > 50000 || depth > 60) fail('INVALID_INPUT', { field: 'input' })
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('INVALID_INPUT', { field: 'input' })
    return value
  }
  if (typeof value === 'string') {
    const wellFormed = (value as string & { isWellFormed?: () => boolean }).isWellFormed
    if ((wellFormed && !wellFormed.call(value)) || value.includes('\u0000')) fail('INVALID_INPUT', { field: 'input' })
    return value
  }
  if (typeof value !== 'object' || state.seen.has(value as object)) fail('INVALID_INPUT', { field: 'input' })
  state.seen.add(value as object)
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) fail('INVALID_INPUT', { field: 'input' })
    const result = value.map(item => cloneJson(item, state, depth + 1))
    state.seen.delete(value as object)
    return result as T
  }
  if (!isPlainObject(value)) fail('INVALID_INPUT', { field: 'input' })
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const result: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(value).sort()) {
    if (typeof key !== 'string') fail('INVALID_INPUT', { field: 'symbol' })
    const descriptor = descriptors[key]
    if (['__proto__', 'constructor', 'prototype'].includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
      fail('INVALID_INPUT', { field: key })
    }
    result[key] = cloneJson(descriptor.value, state, depth + 1)
  }
  state.seen.delete(value as object)
  return result as T
}

export function canonical(value: unknown): string {
  return JSON.stringify(cloneJson(value))
}

export function sha256(value: unknown): string {
  const hash = createHash('sha256')
  if (Buffer.isBuffer(value) || typeof value === 'string') hash.update(value)
  else hash.update(canonical(value))
  return hash.digest('hex')
}

export function randomId(bytes = 24): string {
  return randomBytes(bytes).toString('base64url')
}

export function identifier(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || !value.length || value.length > max || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_INPUT', { field })
  }
  return value
}

export function integer(value: unknown, field: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) fail('INVALID_INPUT', { field })
  return value as number
}

export function digestString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) fail('INVALID_INPUT', { field })
  return value
}

export function publicKey(raw: string): KeyObject {
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw }, format: 'jwk' })
  } catch {
    return fail('INVALID_PUBLIC_KEY')
  }
}

export function privateKey(raw: string, rawPublic: string): KeyObject {
  try {
    return createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: raw, x: rawPublic }, format: 'jwk' })
  } catch {
    return fail('INVALID_PRIVATE_KEY')
  }
}

export function signDigest(domain: string, digest: string, privateRaw: string, publicRaw: string): string {
  return sign(null, Buffer.concat([Buffer.from(domain + '\0'), Buffer.from(digest, 'hex')]), privateKey(privateRaw, publicRaw)).toString('base64url')
}

export function verifyDigest(domain: string, digest: string, signature: string, publicRaw: string): boolean {
  try {
    return verify(null, Buffer.concat([Buffer.from(domain + '\0'), Buffer.from(digest, 'hex')]), publicKey(publicRaw), Buffer.from(signature, 'base64url'))
  } catch {
    return false
  }
}

export function hmac(secret: string, value: string): string {
  return createHmac('sha256', Buffer.from(secret, 'base64url')).update(value).digest('base64url')
}

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Buffer.isBuffer(value) && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}
