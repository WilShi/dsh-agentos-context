interface LedgerDatabase { all(sql: string, ...params: unknown[]): Array<Record<string, unknown>>, get(sql: string, ...params: unknown[]): Record<string, unknown> | undefined }
function text(value: unknown): string { return typeof value === 'string' ? value : String(value ?? '') }

export function createLocalRevocationLedger(database: LedgerDatabase) {
  const retired = database.all("SELECT scope_id,id,revision,recorded_at FROM ctx_memory_revisions WHERE lifecycle='retired' ORDER BY recorded_at,id,revision")
  const hasEvidenceTable = database.get("SELECT name FROM sqlite_master WHERE type='table' AND name='evidence_tombstones'")
  const evidence = hasEvidenceTable ? database.all('SELECT id,item_id,revision_id,scope_id,known_at FROM evidence_tombstones ORDER BY known_at,id') : []
  const entries = [
    ...retired.map(row => ({ at: Number(row.recorded_at), record: { op: 'memory.retire', scopeId: text(row.scope_id), memoryId: text(row.id), revision: Number(row.revision), recordedAt: Number(row.recorded_at) } })),
    ...evidence.map(row => ({ at: Number(row.known_at), record: { op: 'evidence.tombstone', scopeId: text(row.scope_id), tombstoneId: text(row.id), itemId: text(row.item_id), revisionId: row.revision_id === null ? null : text(row.revision_id), knownAt: Number(row.known_at) } })),
  ].filter(row => Number.isSafeInteger(row.at))
  entries.sort((a, b) => a.at - b.at || JSON.stringify(a.record).localeCompare(JSON.stringify(b.record)))
  return { entries: entries.map((entry, index) => ({ sequence: index + 1, record: entry.record })), tombstoneHighWaterMark: entries.length }
}
