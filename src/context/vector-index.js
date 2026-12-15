/** Persistent semantic cache for the authoritative context store. It is an index, never a source of truth. */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createLocalWriter } from './local-writer.js';
import { loadSqliteDriver } from './sqlite-driver.js';

const require = createRequire(import.meta.url);
const fail = (message, code = 'VECTOR_UNAVAILABLE') => Object.assign(new Error(message), { code });
const APPLICATION_ID = 0x414f4356;
const SCHEMA_VERSION = 1;
const DEFAULT_MAX_ROWS=20_000;

function safePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /^(?:https?:|file:|\\\\|\/\/)/i.test(value) || (value.startsWith(':') && value !== ':memory:')) throw fail('vector index path is invalid');
  return value;
}

function vector(value) {
  if (!Array.isArray(value) || !value.length || value.length > 4096 || value.some(x => typeof x !== 'number' || !Number.isFinite(x))) throw fail('embedding is invalid');
  return value;
}

const encode = value => Buffer.from(new Float64Array(value).buffer);
const decode = value => {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  // SQLite may return a pooled Uint8Array whose byteOffset is not Float64-aligned.
  const aligned = Uint8Array.from(bytes);
  return [...new Float64Array(aligned.buffer, 0, aligned.byteLength / 8)];
};

function cosine(a, b) {
  if (a.length !== b.length) return -1;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : -1;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function derivedCommandId(eventId) {
  if (typeof eventId !== 'string' || !eventId) throw fail('a derived event id is required', 'INVALID_COMMAND');
  return 'vector-effect:' + hash(eventId);
}

/** A minimal SQLite transaction adapter; it does not accept public SQL or callbacks. */
function sqliteAdapter(db) {
  let depth = 0;
  let savepoint = 0;
  return {
    exec: sql => db.exec(sql),
    get: (sql, ...params) => db.prepare(sql).get(...params),
    all: (sql, ...params) => db.prepare(sql).all(...params),
    run: (sql, ...params) => db.prepare(sql).run(...params),
    transaction(work) {
      const nested = depth > 0;
      const name = 'vector_writer_' + (++savepoint);
      db.exec(nested ? 'SAVEPOINT ' + name : 'BEGIN IMMEDIATE');
      depth++;
      try {
        const result = work();
        if (result && typeof result.then === 'function') throw fail('vector writer transactions must be synchronous', 'INVALID_COMMAND');
        db.exec(nested ? 'RELEASE SAVEPOINT ' + name : 'COMMIT');
        return result;
      } catch (error) {
        try { db.exec(nested ? 'ROLLBACK TO SAVEPOINT ' + name + '; RELEASE SAVEPOINT ' + name : 'ROLLBACK'); } catch { /* preserve the writer error */ }
        throw error;
      } finally {
        depth--;
      }
    },
  };
}

export function createContextVectorIndex({
  dbPath,
  provider,
  maxRows = DEFAULT_MAX_ROWS,
  listMemories,
  coordinator,
  writerId,
  incarnationId,
  leaseMs,
  leaseNow,
}) {
  if (!provider || typeof provider.embedQuery !== 'function') throw fail('embedding provider is unavailable');
  const { DatabaseSync } = loadSqliteDriver();
  const db = new DatabaseSync(safePath(dbPath), { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
  const model = () => typeof provider.getModelName === 'function' ? String(provider.getModelName()) : 'unknown';
  let localWriter;
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const app = db.prepare('PRAGMA application_id').get().application_id;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (app === 0 && version === 0) {
      const count = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n;
      if (count !== 0) throw fail('vector database is not owned by agentOS context');
      db.exec('BEGIN; CREATE TABLE context_vectors(scope_id TEXT NOT NULL,memory_id TEXT NOT NULL,revision INTEGER NOT NULL,model TEXT NOT NULL,dimensions INTEGER NOT NULL,content_hash TEXT NOT NULL,embedding BLOB NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(scope_id,memory_id,revision)) STRICT; CREATE INDEX context_vectors_scope ON context_vectors(scope_id,memory_id,revision); PRAGMA application_id=' + APPLICATION_ID + '; PRAGMA user_version=' + SCHEMA_VERSION + '; COMMIT;');
    } else if (app !== APPLICATION_ID || version !== SCHEMA_VERSION) {
      throw fail('vector database version is not supported');
    }
    const database = sqliteAdapter(db);

    function upsert(prepared) {
      if (prepared.skipped) return { id: prepared.id, revision: prepared.revision, status: 'skipped', reason: prepared.skipped };
      const newer = database.get('SELECT max(revision) AS revision FROM context_vectors WHERE scope_id=? AND memory_id=?', prepared.scopeId, prepared.id);
      if (Number(newer?.revision ?? 0) > prepared.revision) return { id: prepared.id, revision: prepared.revision, status: 'skipped', reason: 'stale-revision' };
      database.run('INSERT INTO context_vectors(scope_id,memory_id,revision,model,dimensions,content_hash,embedding,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(scope_id,memory_id,revision) DO UPDATE SET model=excluded.model,dimensions=excluded.dimensions,content_hash=excluded.content_hash,embedding=excluded.embedding,updated_at=excluded.updated_at', prepared.scopeId, prepared.id, prepared.revision, prepared.modelName, prepared.dimensions, prepared.contentHash, prepared.embedding, Date.now());
      database.run('DELETE FROM context_vectors WHERE scope_id=? AND memory_id=? AND revision<>?', prepared.scopeId, prepared.id, prepared.revision);
      return { id: prepared.id, revision: prepared.revision, status: 'committed', contentHash: prepared.contentHash };
    }

    async function prepareUpsert({ payload, command }) {
      if (typeof provider.isConfigured === 'function' && !(await provider.isConfigured())) {
        if (command.payload.eventId) throw fail('embedding provider is not configured', 'EMBEDDING_UNAVAILABLE');
        return { ...payload, skipped: 'not-configured' };
      }
      const modelName = model();
      const embedding = vector(await provider.embedQuery(payload.content.slice(0, 2000)));
      return {
        ...payload,
        modelName,
        dimensions: embedding.length,
        contentHash: hash(payload.content),
        embedding: encode(embedding),
      };
    }

    const commands = {
      'vector.upsert': {
        prepare: prepareUpsert,
        commit: ({ prepared }) => upsert(prepared),
      },
      'vector.remove': {
        prepare: async ({ payload }) => payload,
        commit: ({ payload }) => {
          const result = database.run('DELETE FROM context_vectors WHERE scope_id=? AND memory_id=?', payload.scopeId, payload.id);
          return { id: payload.id, status: 'committed', removed: Number(result.changes ?? 0) };
        },
      },
    };
    localWriter = createLocalWriter({ database, commands, role: 'vector', writerId, incarnationId, leaseMs, now: leaseNow, coordinator });
  } catch (error) {
    try { db.close(); } catch { /* preserve the initialization failure */ }
    throw error;
  }

  let closed = false;
  let closing = false;
  let closePromise;
  let lastErrorCode;
  const pending = new Set();

  function track(work) {
    let operation;
    try { operation = Promise.resolve(work()); }
    catch (error) { operation = Promise.reject(error); }
    const observed = operation.catch(error => {
      lastErrorCode = error?.code ?? 'VECTOR_UNAVAILABLE';
      return undefined;
    });
    pending.add(observed);
    void observed.then(() => pending.delete(observed));
    return observed;
  }

  async function drain() {
    while (pending.size) await Promise.all([...pending]);
  }

  async function acknowledge(sourceWriter, eventId) {
    if (!sourceWriter || typeof sourceWriter.start !== 'function') throw fail('a source LocalWriter is required for acknowledgement', 'LOCAL_WRITER_REQUIRED');
    if ((sourceWriter.coordinator ?? null) !== (localWriter.coordinator ?? null)) throw fail('derived acknowledgement requires the shared writer coordinator', 'WRITER_COORDINATOR_REQUIRED');
    const commandId = derivedCommandId(eventId);
    return sourceWriter.start({
      command: {
        type: 'outbox.replay',
        commandId: 'vector-ack:' + hash(eventId),
        claimOutboxId: eventId,
        outbox: false,
        effect: { write: true, derived: true, eventId, role: 'vector' },
        payload: { eventId },
      },
      syncOnly: false,
      async: true,
      registration: {
        prepare: async () => {
          // This check runs when the acknowledgement reaches the shared FIFO,
          // not in a private read queue that could race an in-flight effect.
          const effect = localWriter.database.get('SELECT status,result_json FROM ctx_writer_commands WHERE command_id=?', commandId);
          let committed = false;
          if (effect?.status === 'committed') {
            try { committed = JSON.parse(effect.result_json)?.status === 'committed'; } catch { /* fail closed */ }
          }
          if (!committed) throw fail('the derived vector effect has not committed', 'VECTOR_EFFECT_NOT_COMMITTED');
          return { eventId };
        },
        commit: () => ({ eventId, acknowledged: true }),
      },
    });
  }

  const api = {
    localWriter,
    enqueue(memory, options = {}) {
      if (closed || closing) return undefined;
      const snapshot = structuredClone(memory);
      const eventId = options.eventId;
      const sourceWriter = options.sourceWriter ?? options.localWriter;
      return track(async () => {
        const result = await localWriter.executeAsync({
          type: 'vector.upsert',
          ...(eventId === undefined ? {} : { commandId: derivedCommandId(eventId) }),
          scopeId: snapshot.scopeId,
          outbox: false,
          effect: { write: true, derived: eventId !== undefined, eventId, roles: ['vector'] },
          payload: { ...snapshot, eventId },
        });
        // A source outbox event is acknowledged only after this vector command
        // (and its independently fenced SQLite transaction) has committed.
        if (eventId !== undefined && sourceWriter && result?.status === 'committed') await acknowledge(sourceWriter, eventId);
        return result;
      });
    },
    remove(scopeId, memoryId, options = {}) {
      if (closed || closing) return undefined;
      const eventId = options.eventId;
      const sourceWriter = options.sourceWriter ?? options.localWriter;
      return track(async () => {
        const result = await localWriter.executeAsync({
          type: 'vector.remove',
          ...(eventId === undefined ? {} : { commandId: derivedCommandId(eventId) }),
          scopeId,
          outbox: false,
          effect: { write: true, derived: eventId !== undefined, eventId, roles: ['vector'] },
          payload: { scopeId, id: memoryId, eventId },
        });
        if (eventId !== undefined && sourceWriter && result?.status === 'committed') await acknowledge(sourceWriter, eventId);
        return result;
      });
    },
    ack(sourceWriter, eventId) {
      if (closed || closing) return undefined;
      return track(() => acknowledge(sourceWriter, eventId));
    },
    async search({ scopeId, query, candidates, limit = 8, minScore = -1 }) {
      lastErrorCode = undefined;
      if (closed || closing) return [];
      try {
        await drain();
        if (typeof provider.isConfigured === 'function' && !(await provider.isConfigured())) return [];
        const modelName = model();
        const q = vector(await provider.embedQuery(String(query).slice(0, 2000)));
        const allowed = Array.isArray(candidates) ? new Map(candidates.map(x => [x.id, x.revision])) : null;
        if (allowed && allowed.size === 0) return [];
        const wanted = Math.max(1, Math.min(500, limit));
        const floor = Math.max(-1, Math.min(1, minScore));
        let sql = 'SELECT memory_id,revision,embedding FROM context_vectors WHERE scope_id=? AND model=? AND dimensions=? ORDER BY updated_at DESC, memory_id,revision DESC';
        const params = [scopeId, modelName, q.length];
        if (Number.isSafeInteger(maxRows) && maxRows > 0) {
          sql += ' LIMIT ?';
          params.push(maxRows);
        }
        const statement = db.prepare(sql);
        const rows = typeof statement.iterate === 'function' ? statement.iterate(...params) : statement.all(...params);
        const seen = new Set();
        const best = [];
        for (const row of rows) {
          if (seen.has(row.memory_id)) continue;
          seen.add(row.memory_id);
          if (allowed && allowed.get(row.memory_id) !== row.revision) continue;
          const score = cosine(q, decode(row.embedding));
          if (!Number.isFinite(score) || score < floor || score > 1) continue;
          const hit = { id: row.memory_id, revision: row.revision, score };
          if (best.length < wanted) {
            best.push(hit);
            continue;
          }
          let worst = 0;
          for (let i = 1; i < best.length; i++) if (best[i].score < best[worst].score) worst = i;
          if (score > best[worst].score) best[worst] = hit;
        }
        return best.sort((a, b) => b.score - a.score);
      } catch (error) {
        lastErrorCode = error?.code ?? 'VECTOR_UNAVAILABLE';
        return [];
      }
    },
    lastError() { return lastErrorCode; },
    generation() { return localWriter.getCommitGeneration(); },
    status() { return localWriter.status(); },
    async backfill(scopeId) {
      if (closed || closing || typeof listMemories !== 'function') return 0;
      const rows = listMemories({ scopeId, limit: 20000 });
      const writes = rows.map(row => api.enqueue(row));
      await Promise.all(writes);
      return rows.length;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        await drain();
        await localWriter.close();
        closed = true;
        db.close();
      })();
      return closePromise;
    },
  };
  return api;
}
