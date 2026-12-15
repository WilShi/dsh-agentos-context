export function percentile(values, fraction) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))]
}
export function summarize(values) {
  return { samples: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), p99: percentile(values, 0.99), max: values.length ? Math.max(...values) : null }
}
export function sloStatus(actual, target, minimumAcceptable) {
  if (actual === null || actual === undefined) return 'Pending'
  if (actual <= target) return 'Pass'
  if (actual <= minimumAcceptable) return 'Degraded'
  return 'Fail'
}
export const DATA_TIERS = Object.freeze({ small: 100, medium: 1000, large: 10000 })
export const SLO_TARGETS = Object.freeze({
  memorySave: { target: 50, minimumAcceptable: 100, unit: 'ms p95' },
  memorySearch: { small: { target: 250, minimumAcceptable: 500, unit: 'ms p95' }, medium: { target: 750, minimumAcceptable: 1500, unit: 'ms p95' }, large: { target: 2000, minimumAcceptable: 4000, unit: 'ms p95' } },
  knowledgeSearch: { target: 500, minimumAcceptable: 1000, unit: 'ms p95' },
  consoleRpc: { target: 100, minimumAcceptable: 250, unit: 'ms p95' },
  backup: { target: 5000, minimumAcceptable: 10000, unit: 'ms' },
  restore: { target: 5000, minimumAcceptable: 10000, unit: 'ms' },
})