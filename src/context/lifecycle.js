/** Lifecycle and epistemic semantics shared by store, RPC and retrieval. */
export function memoryState(row, now = Date.now()) {
  if (!row) return 'missing'
  if (row.lifecycle === 'candidate') return 'candidate'
  if (row.lifecycle === 'retired') {
    if (row.epistemic === 'refuted') return 'refuted'
    if (row.metadata?.supersededBy) return 'superseded'
    if ((row.validTo !== null && row.validTo !== undefined && row.validTo <= now)
      || (row.expiresAt !== null && row.expiresAt !== undefined && row.expiresAt <= now)) return 'expired'
    return 'retired'
  }
  if (row.epistemic === 'contested') return 'disputed'
  if (row.epistemic === 'refuted') return 'refuted'
  if (row.metadata?.frozen === true) return 'frozen'
  if (row.validFrom !== null && row.validFrom !== undefined && row.validFrom > now) return 'future'
  if ((row.validTo !== null && row.validTo !== undefined && row.validTo <= now)
    || (row.expiresAt !== null && row.expiresAt !== undefined && row.expiresAt <= now)) return 'expired'
  return 'current'
}

export function temporalActive(row, at = Date.now(), includeDisputed = false, includeHistorical = false) {
  if (!row) return false
  if (row.lifecycle === 'retired') return includeHistorical
  if ((row.lifecycle ?? 'active') !== 'active') return false
  if (!includeDisputed && ['contested', 'refuted'].includes(row.epistemic)) return false
  if (row.expiresAt !== undefined && row.expiresAt !== null && row.expiresAt <= at) return false
  if (Number.isFinite(row.validFrom) && row.validFrom > at) return false
  if (Number.isFinite(row.validTo) && row.validTo <= at) return false
  return true
}
