import { createHash } from 'node:crypto';

export const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const RESOURCE_FIELDS = [
  'cpu_ms',
  'memory_bytes',
  'disk_bytes',
  'network_bytes',
  'call_count',
  'token_count',
  'cost_micros',
] as const;

export type ResourceField = typeof RESOURCE_FIELDS[number];
export type ResourceScope = Record<ResourceField, number>;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

export function isUint(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function assertJson(value: unknown, path: string): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(path + ': JCS requires a finite number');
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertJson(entry, path + '[' + index + ']'));
    return;
  }
  if (typeof value !== 'object') throw new TypeError(path + ': unsupported JCS value');
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) throw new TypeError(path + '.' + key + ': undefined is not JSON');
    assertJson(entry, path + '.' + key);
  }
}

function normalizeStrings(value: unknown): unknown {
  if (typeof value === 'string') return value.normalize('NFC');
  if (Array.isArray(value)) return value.map(normalizeStrings);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = key.normalize('NFC');
      if (Object.hasOwn(result, normalizedKey)) throw new TypeError('NFC normalization duplicates object key: ' + normalizedKey);
      result[normalizedKey] = normalizeStrings(entry);
    }
    return result;
  }
  return value;
}

function serializeNormalized(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return JSON.stringify(Object.is(value, -0) ? 0 : value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(serializeNormalized).join(',') + ']';
  const object = value as Record<string, unknown>;
  return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + serializeNormalized(object[key])).join(',') + '}';
}

/** RFC 8785 JSON Canonicalization Scheme, including NFC string normalization. */
export function jcs(value: unknown): string {
  assertJson(value, '$');
  return serializeNormalized(normalizeStrings(value));
}

export function compareJcsBytes(left: unknown, right: unknown): number {
  return Buffer.compare(Buffer.from(jcs(left), 'utf8'), Buffer.from(jcs(right), 'utf8'));
}

/** effect/v1 additionally treats arrays as sets sorted by their canonical bytes. */
export function canonicalizeSorted(value: unknown): unknown {
  const normalized = normalizeStrings(value);
  assertJson(normalized, '$');
  if (Array.isArray(normalized)) {
    return normalized.map(canonicalizeSorted).sort((left, right) =>
      Buffer.compare(Buffer.from(jcs(left), 'utf8'), Buffer.from(jcs(right), 'utf8')));
  }
  if (normalized !== null && typeof normalized === 'object') {
    return Object.fromEntries(Object.entries(normalized as Record<string, unknown>).map(([key, entry]) => [key, canonicalizeSorted(entry)]));
  }
  return normalized;
}

export function sortedCanonicalArray<T>(values: readonly T[]): T[] {
  return values.map(value => canonicalizeSorted(value) as T).sort(compareJcsBytes);
}

export function canonicalArrayIssue(values: readonly unknown[]): 'unsorted' | 'duplicate' | null {
  // Check the original outer-array order before any set-style normalization.
  const original = values.map(value => Buffer.from(jcs(value), 'utf8'));
  for (let index = 1; index < original.length; index += 1) {
    if (Buffer.compare(original[index - 1], original[index]) > 0) return 'unsorted';
  }
  const normalized = values.map(value => jcs(canonicalizeSorted(value)));
  if (new Set(normalized).size !== normalized.length) return 'duplicate';
  return null;
}

export function sha256Canonical(value: unknown): string {
  return 'sha256:' + createHash('sha256').update(jcs(value), 'utf8').digest('hex');
}

export function sha256Sorted(value: unknown): string {
  return 'sha256:' + createHash('sha256').update(jcs(canonicalizeSorted(value)), 'utf8').digest('hex');
}

export function hashText(value: string): string {
  return 'sha256:' + createHash('sha256').update(value, 'utf8').digest('hex');
}

export function withoutField(value: unknown, field: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected an object');
  const copy = { ...(value as Record<string, unknown>) };
  delete copy[field];
  return copy;
}

export function deepNfcIssues(value: unknown, path = '$'): string[] {
  if (typeof value === 'string') return value === value.normalize('NFC') ? [] : [path + ' is not NFC'];
  if (Array.isArray(value)) return value.flatMap((entry, index) => deepNfcIssues(entry, path + '[' + index + ']'));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => [
      ...(key === key.normalize('NFC') ? [] : [path + '.' + key + ' key is not NFC']),
      ...deepNfcIssues(entry, path + '.' + key),
    ]);
  }
  return [];
}
