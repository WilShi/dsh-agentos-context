import { randomUUID } from 'node:crypto';
import { ContextError } from './errors.js';

const MAX_LIMIT = 1000;
const JSON_NULL = 'null';
const PROCESS_INCARNATION = 'incarnation:' + randomUUID();
const PROCESS_WRITER_ID = 'writer:' + process.pid;

export class LocalWriterError extends ContextError {
  constructor(code, message) {
    // ContextError is preserved by the existing SQLite safeError boundary.
    // Override the public code/message without leaking SQL or filesystem data.
    super('STORE_FAILURE');
    this.name = 'LocalWriterError';
    this.code = code;
    this.message = message;
  }
}

function fail(code, message) {
  throw new LocalWriterError(code, message);
}

function text(value, fallback, field) {
  const result = value === undefined ? fallback : value;
  if (typeof result !== 'string' || !result.trim() || result.length > 256 || /[\u0000-\u001f]/u.test(result)) fail('INVALID_COMMAND', field + ' is invalid.');
  return result;
}

function json(value) {
  if (value === undefined) return JSON_NULL;
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? JSON_NULL : encoded;
  }
  catch {
    fail('INVALID_COMMAND', 'The command payload must be JSON serializable.');
  }
}

function parse(value) {
  try { return JSON.parse(value ?? JSON_NULL); }
  catch { return null; }
}

function integer(value, fallback, field, minimum = 0) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < minimum) fail('INVALID_COMMAND', field + ' is invalid.');
  return result;
}

/**
 * A FIFO command boundary backed by a SQLite lease and fencing epoch.
 *
 * Synchronous commands run mutation, command audit, commit generation and
 * outbox insert in one BEGIN IMMEDIATE transaction. executeAsync() is a
 * two-phase command: its prepare step may do I/O, but it must return a
 * synchronous commit closure for every primary-database mutation.
 */
export class LocalWriter {
  constructor(options = {}) {
    const database = options.database;
    for (const method of ['transaction', 'get', 'all', 'run', 'exec']) {
      if (typeof database?.[method] !== 'function') fail('INVALID_INPUT', 'A transactional SQLite adapter is required.');
    }
    if (!options.commands || typeof options.commands !== 'object' || Array.isArray(options.commands)) fail('INVALID_INPUT', 'A closed command registry is required.');
    this.registrations = new Map();
    for (const [type, registration] of Object.entries(options.commands)) {
      text(type, undefined, 'command registry key');
      if (typeof registration !== 'function' && (typeof registration?.prepare !== 'function' || typeof registration?.commit !== 'function')) fail('INVALID_INPUT', 'Every command needs a sync handler or prepare/commit handlers.');
      this.registrations.set(type, registration);
    }
    if (options.allowedHandlerTypes !== undefined && (!Array.isArray(options.allowedHandlerTypes) || options.allowedHandlerTypes.some(type => typeof type !== 'string' || !type))) fail('INVALID_INPUT', 'allowedHandlerTypes must be a string array.');
    this.allowedHandlerTypes = new Set(options.allowedHandlerTypes ?? []);
    if (options.coordinator != null && (typeof options.coordinator?.register !== 'function' || typeof options.coordinator?.start !== 'function' || typeof options.coordinator?.close !== 'function')) fail('INVALID_INPUT', 'A shared writer coordinator is invalid.');
    this.coordinator = options.coordinator ?? null;
    this.database = database;
    this.role = text(options.role, 'context', 'role');
    this.writerId = text(options.writerId, PROCESS_WRITER_ID, 'writerId');
    this.incarnationId = text(options.incarnationId, PROCESS_INCARNATION, 'incarnationId');
    this.leaseMs = integer(options.leaseMs, 30_000, 'leaseMs', 1);
    if (options.now !== undefined && typeof options.now !== 'function') fail('INVALID_INPUT', 'now must be a function.');
    this.now = options.now ?? Date.now;
    this.epoch = null;
    this.queue = [];
    this.current = null;
    this.closed = false;
    this.closePromise = null;
    this.closeResolve = null;
    this.closeFinished = false;
    this.initialize();
    this.coordinator?.register(this);
  }

  time() {
    const value = this.now();
    if (!Number.isSafeInteger(value) || value < 0) fail('WRITER_CLOCK_INVALID', 'The writer lease clock is invalid.');
    return value;
  }

  transaction(work) {
    return this.database.transaction(work);
  }

  initialize() {
    this.transaction(() => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS ctx_writer_lease (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          epoch INTEGER NOT NULL,
          writer_id TEXT NOT NULL,
          incarnation_id TEXT NOT NULL,
          lease_until INTEGER NOT NULL,
          active INTEGER NOT NULL CHECK(active IN (0,1)),
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS ctx_commit_generations (
          role TEXT PRIMARY KEY,
          generation INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS ctx_writer_commands (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          command_id TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          scope_id TEXT,
          effect_json TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          result_json TEXT,
          writer_id TEXT NOT NULL,
          incarnation_id TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          generation INTEGER,
          status TEXT NOT NULL CHECK(status IN ('running','committed','failed','abandoned')),
          created_at INTEGER NOT NULL,
          finished_at INTEGER,
          error_code TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ctx_writer_commands_status ON ctx_writer_commands(status, seq);
        CREATE TABLE IF NOT EXISTS ctx_writer_outbox (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          command_id TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL,
          generation INTEGER NOT NULL,
          epoch INTEGER NOT NULL,
          incarnation_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope_id TEXT,
          effect_json TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          result_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending','claimed','completed')),
          claimed_epoch INTEGER,
          created_at INTEGER NOT NULL,
          completed_at INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ctx_writer_outbox_status ON ctx_writer_outbox(status, seq);
      `);
      this.database.run('INSERT OR IGNORE INTO ctx_writer_lease(singleton,epoch,writer_id,incarnation_id,lease_until,active,updated_at) VALUES (1,0,?,?,0,0,?)', '', '', this.time());
      this.database.run('INSERT OR IGNORE INTO ctx_commit_generations(role,generation) VALUES (?,0)', this.role);
    });
  }

  normalizeCommand(command, fallbackKind) {
    if (!command || typeof command !== 'object' || Array.isArray(command)) fail('INVALID_COMMAND', 'A command envelope is required.');
    const kind = text(command.type ?? command.kind, fallbackKind, 'command.type');
    const effect = command.effect && typeof command.effect === 'object' && !Array.isArray(command.effect)
      ? { ...command.effect, write: true }
      : { write: true };
    return {
      commandId: text(command.commandId, 'command:' + randomUUID(), 'command.commandId'),
      kind,
      scopeId: command.scopeId === undefined ? null : text(command.scopeId, undefined, 'command.scopeId'),
      effect,
      effectJson: json(effect),
      payload: command.payload,
      // Explicit ids need an up-front fingerprint for idempotent replay. For
      // store-generated ids, defer serialization until domain validation has
      // accepted the input so hostile getters are never invoked by auditing.
      payloadJson: command.commandId === undefined ? null : json(command.payload),
      outbox: command.outbox !== false,
      claimOutboxId: command.claimOutboxId,
    };
  }

  registrationFor(type, async) {
    const registration = this.registrations.get(type);
    if (!registration) fail('COMMAND_NOT_REGISTERED', 'The writer command is not in the closed registry.');
    if (async && typeof registration === 'function') fail('COMMAND_NOT_REGISTERED', 'The command has no prepare/commit registration.');
    if (!async && typeof registration !== 'function') fail('ASYNC_COMMAND_REQUIRES_TWO_PHASE', 'The command requires prepare/commit phases.');
    return registration;
  }

  acquireLease() {
    const at = this.time();
    const row = this.database.get('SELECT * FROM ctx_writer_lease WHERE singleton=1');
    if (!row) fail('WRITER_LEASE_UNAVAILABLE', 'The writer lease is unavailable.');
    if (this.epoch !== null && row.epoch !== this.epoch && (!this.coordinator || row.epoch < this.epoch)) {
      fail('STALE_WRITER', 'This writer incarnation has been fenced by a newer epoch.');
    }
    let epoch = row.epoch;
    let recovered = null;
    if (row.active === 1) {
      if (row.incarnation_id === this.incarnationId) {
        if (row.writer_id !== this.writerId) fail('STALE_WRITER', 'The writer incarnation identity is already owned.');
        epoch = row.epoch;
      }
      else {
        if (at < row.lease_until) fail('WRITER_LEASE_BUSY', 'Another writer incarnation holds an unexpired lease.');
        if (this.epoch !== null && (!this.coordinator || row.epoch < this.epoch)) fail('STALE_WRITER', 'An expired writer cannot revive its previous incarnation.');
        recovered = { epoch: row.epoch, writerId: row.writer_id, incarnationId: row.incarnation_id };
        epoch = row.epoch + 1;
      }
    }
    else if (row.incarnation_id === this.incarnationId && row.writer_id === this.writerId) {
      epoch = row.epoch;
    }
    else {
      if (this.epoch !== null && (!this.coordinator || row.epoch < this.epoch)) fail('STALE_WRITER', 'This writer incarnation has been replaced.');
      epoch = row.epoch + 1;
    }
    if (this.epoch !== null && epoch < this.epoch && !this.coordinator) fail('STALE_WRITER', 'This writer epoch is no longer current.');
    this.epoch = epoch;
    this.database.run('UPDATE ctx_writer_lease SET epoch=?,writer_id=?,incarnation_id=?,lease_until=?,active=1,updated_at=? WHERE singleton=1', epoch, this.writerId, this.incarnationId, at + this.leaseMs, at);
    if (recovered) {
      this.database.run("UPDATE ctx_writer_commands SET status='abandoned',finished_at=?,error_code='WRITER_RECOVERED' WHERE status='running' AND incarnation_id=?", at, recovered.incarnationId);
      this.database.run("UPDATE ctx_writer_outbox SET status='pending',claimed_epoch=NULL WHERE status='claimed' AND claimed_epoch<?", epoch);
    }
    return recovered;
  }

  assertLease() {
    const row = this.database.get('SELECT * FROM ctx_writer_lease WHERE singleton=1');
    if (!row || row.active !== 1 || row.epoch !== this.epoch || row.writer_id !== this.writerId || row.incarnation_id !== this.incarnationId) {
      fail('STALE_WRITER', 'The command no longer holds the current writer lease.');
    }
    if (this.time() >= row.lease_until) fail('WRITER_LEASE_EXPIRED', 'The writer lease expired before commit.');
  }

  releaseLease() {
    const at = this.time();
    this.database.run('UPDATE ctx_writer_lease SET active=0,lease_until=0,updated_at=? WHERE singleton=1 AND active=1 AND epoch=? AND writer_id=? AND incarnation_id=?', at, this.epoch, this.writerId, this.incarnationId);
  }

  insertCommand(command) {
    this.database.run(`INSERT INTO ctx_writer_commands(
      command_id,kind,scope_id,effect_json,payload_json,writer_id,incarnation_id,epoch,status,created_at
    ) VALUES (?,?,?,?,?,?,?,?,'running',?)`, command.commandId, command.kind, command.scopeId, command.effectJson, command.payloadJson ?? JSON_NULL, this.writerId, this.incarnationId, this.epoch, this.time());
  }

  nextGeneration() {
    this.database.run('UPDATE ctx_commit_generations SET generation=generation+1 WHERE role=?', this.role);
    return Number(this.database.get('SELECT generation FROM ctx_commit_generations WHERE role=?', this.role).generation);
  }

  recordOutbox(command, generation, resultJson) {
    if (!command.outbox) return null;
    const eventId = 'event:' + randomUUID();
    this.database.run(`INSERT INTO ctx_writer_outbox(
      event_id,command_id,role,generation,epoch,incarnation_id,kind,scope_id,effect_json,payload_json,result_json,status,created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?)`, eventId, command.commandId, this.role, generation, this.epoch, this.incarnationId, command.kind, command.scopeId, command.effectJson, command.payloadJson, resultJson, this.time());
    return eventId;
  }

  commandReceipt(commandId) {
    const command = this.database.get('SELECT * FROM ctx_writer_commands WHERE command_id=?', commandId);
    if (!command || command.status !== 'committed') return undefined;
    const outbox = this.database.get('SELECT event_id FROM ctx_writer_outbox WHERE command_id=?', commandId);
    return { value: parse(command.result_json), eventId: outbox?.event_id ?? null, generation: Number(command.generation) };
  }

  completeCommand(command, generation, resultJson) {
    this.database.run("UPDATE ctx_writer_commands SET status='committed',generation=?,result_json=?,finished_at=? WHERE command_id=? AND status='running'", generation, resultJson, this.time(), command.commandId);
  }

  claimOutbox(command) {
    if (command.claimOutboxId === undefined) return;
    const id = text(command.claimOutboxId, undefined, 'command.claimOutboxId');
    const result = this.database.run("UPDATE ctx_writer_outbox SET status='claimed',claimed_epoch=? WHERE event_id=? AND status='pending'", this.epoch, id);
    if (Number(result.changes) !== 1) fail('OUTBOX_NOT_PENDING', 'The derived effect is no longer pending.');
  }

  finishOutbox(command, generation) {
    if (command.claimOutboxId === undefined) return;
    const result = this.database.run("UPDATE ctx_writer_outbox SET status='completed',generation=?,completed_at=? WHERE event_id=? AND status='claimed' AND claimed_epoch=?", generation, this.time(), command.claimOutboxId, this.epoch);
    if (Number(result.changes) !== 1) fail('STALE_WRITER', 'The claimed derived effect was recovered by another writer.');
  }

  runSync(item) {
    const command = this.normalizeCommand(item.command, 'memory.write');
    const handler = item.handler ?? this.registrationFor(command.kind, false);
    const previousEpoch = this.epoch;
    try {
      return this.transaction(() => {
      const recovered = this.acquireLease();
      const previous = this.database.get('SELECT * FROM ctx_writer_commands WHERE command_id=?', command.commandId);
      if (previous) {
        if (previous.payload_json !== command.payloadJson || previous.kind !== command.kind) fail('IDEMPOTENCY_CONFLICT', 'The command id was already used for a different payload.');
        if (previous.status === 'committed') {
          const receipt = this.commandReceipt(command.commandId);
          this.releaseLease();
          return receipt;
        }
        if (previous.status === 'running') fail('COMMAND_IN_PROGRESS', 'The command is still running in its owning incarnation.');
        this.database.run("UPDATE ctx_writer_commands SET status='running',writer_id=?,incarnation_id=?,epoch=?,effect_json=?,created_at=?,finished_at=NULL,error_code=NULL,result_json=NULL,generation=NULL WHERE command_id=?", this.writerId, this.incarnationId, this.epoch, command.effectJson, this.time(), command.commandId);
      }
      else this.insertCommand(command);
      const result = handler({ command, payload: command.payload, context: { writerId: this.writerId, incarnationId: this.incarnationId, epoch: this.epoch, recovered } });
      if (result && typeof result.then === 'function') fail('ASYNC_COMMAND_REQUIRES_TWO_PHASE', 'Use executeAsync for asynchronous command preparation.');
      command.payloadJson = json(command.payload);
      this.database.run('UPDATE ctx_writer_commands SET payload_json=? WHERE command_id=?', command.payloadJson, command.commandId);
      const resultJson = json(result);
      const generation = this.nextGeneration();
      const eventId = this.recordOutbox(command, generation, resultJson);
      this.completeCommand(command, generation, resultJson);
      this.releaseLease();
        return { value: result, eventId, generation };
      }).value;
    }
    catch (error) {
      // A rolled-back first acquisition also rolls back its DB epoch. Restore
      // the in-memory cursor so a validation failure does not fence this writer.
      this.epoch = previousEpoch;
      throw error;
    }
  }

  async runAsync(item) {
    const command = this.normalizeCommand(item.command, 'maintenance.async');
    const registration = item.registration ?? this.registrationFor(command.kind, true);
    let began = false;
    try {
      const beginning = this.transaction(() => {
        const recovery = this.acquireLease();
        const previous = this.database.get('SELECT * FROM ctx_writer_commands WHERE command_id=?', command.commandId);
        if (previous) {
          if (previous.payload_json !== command.payloadJson || previous.kind !== command.kind) fail('IDEMPOTENCY_CONFLICT', 'The command id was already used for a different payload.');
          if (previous.status === 'committed') {
            const receipt = this.commandReceipt(command.commandId);
            this.releaseLease();
            return { recovery, receipt };
          }
          if (previous.status === 'running') fail('COMMAND_IN_PROGRESS', 'The command is still running in its owning incarnation.');
          this.database.run("UPDATE ctx_writer_commands SET status='running',writer_id=?,incarnation_id=?,epoch=?,effect_json=?,created_at=?,finished_at=NULL,error_code=NULL,result_json=NULL,generation=NULL WHERE command_id=?", this.writerId, this.incarnationId, this.epoch, command.effectJson, this.time(), command.commandId);
        }
        else this.insertCommand(command);
        this.claimOutbox(command);
        return { recovery, receipt: null };
      });
      if (beginning.receipt) return beginning.receipt.value;
      const recovered = beginning.recovery;
      began = true;
      const prepared = await registration.prepare({ command, payload: command.payload, context: { writerId: this.writerId, incarnationId: this.incarnationId, epoch: this.epoch, generation: this.getCommitGeneration(), recovered } });
      return this.transaction(() => {
        this.assertLease();
        this.database.run('UPDATE ctx_writer_lease SET lease_until=?,updated_at=? WHERE singleton=1', this.time() + this.leaseMs, this.time());
        const result = registration.commit({ command, payload: command.payload, prepared, context: { writerId: this.writerId, incarnationId: this.incarnationId, epoch: this.epoch, generation: this.getCommitGeneration(), recovered } });
        if (result && typeof result.then === 'function') fail('INVALID_COMMAND', 'The commit closure must be synchronous.');
        command.payloadJson = json(command.payload);
        this.database.run('UPDATE ctx_writer_commands SET payload_json=? WHERE command_id=?', command.payloadJson, command.commandId);
        const resultJson = json(result);
        const generation = this.nextGeneration();
        this.finishOutbox(command, generation);
        const eventId = this.recordOutbox(command, generation, resultJson);
        this.completeCommand(command, generation, resultJson);
        this.releaseLease();
        return { value: result, eventId, generation };
      }).value;
    }
    catch (error) {
      if (began) {
        try {
          this.transaction(() => {
            const row = this.database.get('SELECT * FROM ctx_writer_lease WHERE singleton=1');
            if (!row || row.active !== 1 || row.epoch !== this.epoch || row.incarnation_id !== this.incarnationId) return;
            if (command.claimOutboxId !== undefined) this.database.run("UPDATE ctx_writer_outbox SET status='pending',claimed_epoch=NULL WHERE event_id=? AND status='claimed' AND claimed_epoch=?", command.claimOutboxId, this.epoch);
            this.database.run("UPDATE ctx_writer_commands SET status='failed',finished_at=?,error_code=? WHERE command_id=? AND status='running'", this.time(), String(error?.code ?? 'COMMAND_FAILED').slice(0, 128), command.commandId);
            this.releaseLease();
          });
        }
        catch { /* The original command error remains authoritative. */ }
      }
      throw error;
    }
  }

  start(item) {
    if (item.handler && item.command?.type !== 'writer.recover' && !this.allowedHandlerTypes.has(item.command?.type)) fail('COMMAND_NOT_REGISTERED', 'Arbitrary command handlers are not allowed.');
    if (this.coordinator) return this.coordinator.start(this, item);
    if (this.closed) fail('WRITER_CLOSED', 'The local writer is closed.');
    if (this.current) {
      if (item.syncOnly) fail('WRITER_QUEUE_BUSY', 'A synchronous store call cannot join an active asynchronous write command.');
      return new Promise((resolve, reject) => {
        this.queue.push({ ...item, resolve, reject });
      });
    }
    this.current = item;
    if (item.async) {
      const promise = this.runAsync(item).then(
        value => { this.current = null; this.drain(); return value; },
        error => { this.current = null; this.drain(); throw error; },
      );
      return promise;
    }
    try {
      const result = this.runSync(item);
      this.current = null;
      this.drain();
      return result;
    }
    catch (error) {
      this.current = null;
      this.drain();
      throw error;
    }
  }

  drain() {
    if (this.current) return;
    if (!this.queue.length) {
      if (this.closed) this.finishClose();
      return;
    }
    const item = this.queue.shift();
    this.current = item;
    if (item.async) {
      void this.runAsync(item).then(
        value => { this.current = null; item.resolve(value); this.drain(); },
        error => { this.current = null; item.reject(error); this.drain(); },
      );
      return;
    }
    try {
      const result = this.runSync(item);
      this.current = null;
      item.resolve(result);
      this.drain();
    }
    catch (error) {
      this.current = null;
      item.reject(error);
      this.drain();
    }
  }

  dispatch(command) {
    return this.start({ command, syncOnly: false, async: false });
  }

  enqueue(command) { return this.dispatch(command); }
  execute(command) { return this.dispatch(command); }

  enqueueSync(command) {
    return this.start({ command, syncOnly: true, async: false });
  }

  dispatchSync(command) { return this.enqueueSync(command); }

  executeAsync(command) {
    return this.start({ command, syncOnly: false, async: true });
  }

  applyRemoteBatch(command) {
    return this.dispatch({ ...command, type: 'remote.apply', effect: { ...command?.effect, write: true, remote: true } });
  }

  /** Single-database checkpoint only, never a four-store disaster recovery backup. */
  backup(command = {}) {
    return this.executeAsync({ ...command, type: 'backup.create', outbox: false, effect: { ...command?.effect, write: true, backup: 'checkpoint' } });
  }

  getCommitGeneration() {
    return Number(this.database.get('SELECT generation FROM ctx_commit_generations WHERE role=?', this.role)?.generation ?? 0);
  }

  listOutbox(options = {}) {
    const limit = integer(options.limit, 100, 'limit', 1);
    if (limit > MAX_LIMIT) fail('INVALID_INPUT', 'The outbox limit is too large.');
    const status = options.status;
    if (status !== undefined && !['pending', 'claimed', 'completed'].includes(status)) fail('INVALID_INPUT', 'The outbox status is invalid.');
    const rows = status
      ? this.database.all('SELECT * FROM ctx_writer_outbox WHERE status=? ORDER BY seq LIMIT ?', status, limit)
      : this.database.all('SELECT * FROM ctx_writer_outbox ORDER BY seq LIMIT ?', limit);
    return rows.map(row => ({
      eventId: row.event_id,
      commandId: row.command_id,
      role: row.role,
      generation: Number(row.generation),
      epoch: Number(row.epoch),
      incarnationId: row.incarnation_id,
      type: row.kind,
      scopeId: row.scope_id,
      effect: parse(row.effect_json),
      payload: parse(row.payload_json),
      result: parse(row.result_json),
      status: row.status,
    }));
  }

  async replayDerivedEffects(handler, options = {}) {
    if (typeof handler !== 'function') fail('INVALID_INPUT', 'A derived effect handler is required.');
    const pending = this.listOutbox({ status: 'pending', limit: options.limit ?? 100 });
    const replayed = [];
    for (const event of pending) {
      await this.start({
        command: {
          type: 'outbox.replay', scopeId: event.scopeId ?? undefined,
          claimOutboxId: event.eventId, outbox: false,
          effect: { write: true, derived: true, eventId: event.eventId }, payload: { eventId: event.eventId },
        },
        syncOnly: false, async: true,
        registration: {
          prepare: async () => { await handler(event); return event; },
          commit: () => ({ eventId: event.eventId, replayed: true }),
        },
      });
      replayed.push(event.eventId);
    }
    return replayed;
  }

  recover() {
    return this.start({
      command: { type: 'writer.recover', outbox: false, effect: { write: true, recovery: true } },
      syncOnly: true, async: false,
      handler: ({ context }) => ({ recovered: context.recovered, epoch: this.epoch, generation: this.getCommitGeneration() }),
    });
  }

  status() {
    const lease = this.database.get('SELECT * FROM ctx_writer_lease WHERE singleton=1');
    const queueDepth = this.coordinator ? this.coordinator.queue.filter(entry => entry.writer === this).length : this.queue.length;
    const current = this.coordinator?.current?.writer === this ? this.coordinator.current.item : this.current;
    return {
      role: this.role,
      writerId: this.writerId,
      incarnationId: this.incarnationId,
      epoch: this.epoch,
      generation: this.getCommitGeneration(),
      queueDepth,
      activeCommand: current?.command?.type ?? current?.command?.kind ?? null,
      lease: lease ? { epoch: Number(lease.epoch), writerId: lease.writer_id, incarnationId: lease.incarnation_id, active: lease.active === 1, leaseUntil: Number(lease.lease_until) } : null,
    };
  }

  finishClose() {
    if (this.closeFinished) return;
    const lease = this.database.get('SELECT * FROM ctx_writer_lease WHERE singleton=1');
    if (lease?.active === 1 && lease.epoch === this.epoch && lease.incarnation_id === this.incarnationId) {
      this.database.transaction(() => {
        const current = this.database.get('SELECT * FROM ctx_writer_lease WHERE singleton=1');
        if (current?.active === 1 && current.epoch === this.epoch && current.incarnation_id === this.incarnationId) this.releaseLease();
      });
    }
    this.closeFinished = true;
    if (this.closeResolve) {
      const resolve = this.closeResolve;
      this.closeResolve = null;
      resolve();
    }
  }

  close() {
    if (this.coordinator) return this.coordinator.close(this);
    if (this.closeFinished) return undefined;
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    if (!this.current && !this.queue.length) {
      this.finishClose();
      return undefined;
    }
    this.closePromise = new Promise(resolve => { this.closeResolve = resolve; });
    return this.closePromise;
  }
}

export class WriterCoordinator {
  constructor() {
    this.writers = new Set();
    this.queue = [];
    this.current = null;
    this.closed = false;
    this.closeFinished = false;
    this.closePromise = null;
    this.closeResolve = null;
  }

  register(writer) {
    if (this.closed) fail('WRITER_CLOSED', 'The writer coordinator is closed.');
    this.writers.add(writer);
  }

  start(writer, item) {
    if (this.closed || writer.closed) fail('WRITER_CLOSED', 'The writer coordinator is closed.');
    if (this.current) {
      if (item.syncOnly) fail('WRITER_QUEUE_BUSY', 'A synchronous store call cannot join an active asynchronous write command.');
      return new Promise((resolve, reject) => this.queue.push({ writer, item, resolve, reject }));
    }
    this.current = { writer, item };
    if (item.async) {
      return writer.runAsync(item).then(
        value => { this.current = null; this.drain(); return value; },
        error => { this.current = null; this.drain(); throw error; },
      );
    }
    try {
      const result = writer.runSync(item);
      this.current = null;
      this.drain();
      return result;
    }
    catch (error) {
      this.current = null;
      this.drain();
      throw error;
    }
  }

  maybeCloseWriters() {
    for (const writer of this.writers) {
      if (!writer.closed || writer.closeFinished) continue;
      const active = this.current?.writer === writer;
      const pending = this.queue.some(entry => entry.writer === writer);
      if (!active && !pending) writer.finishClose();
    }
  }

  drain() {
    if (this.current) return;
    this.maybeCloseWriters();
    if (!this.queue.length) {
      if (this.closed) this.finishClose();
      return;
    }
    const { writer, item, resolve, reject } = this.queue.shift();
    this.current = { writer, item };
    if (item.async) {
      void writer.runAsync(item).then(
        value => { this.current = null; resolve(value); this.drain(); },
        error => { this.current = null; reject(error); this.drain(); },
      );
      return;
    }
    try {
      const result = writer.runSync(item);
      this.current = null;
      resolve(result);
      this.drain();
    }
    catch (error) {
      this.current = null;
      reject(error);
      this.drain();
    }
  }

  finishClose() {
    if (this.closeFinished) return;
    for (const writer of this.writers) writer.finishClose();
    this.closeFinished = true;
    if (this.closeResolve) {
      const resolve = this.closeResolve;
      this.closeResolve = null;
      resolve();
    }
  }

  close(writer) {
    if (writer) {
      if (writer.closeFinished) return undefined;
      if (writer.closePromise) return writer.closePromise;
      writer.closed = true;
      const active = this.current?.writer === writer;
      const pending = this.queue.some(entry => entry.writer === writer);
      if (!active && !pending) { writer.finishClose(); return undefined; }
      writer.closePromise = new Promise(resolve => { writer.closeResolve = resolve; });
      return writer.closePromise;
    }
    if (this.closeFinished) return undefined;
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const registered of this.writers) registered.closed = true;
    if (!this.current && !this.queue.length) {
      this.finishClose();
      return undefined;
    }
    this.closePromise = new Promise(resolve => { this.closeResolve = resolve; });
    return this.closePromise;
  }
}

export function createWriterCoordinator() { return new WriterCoordinator(); }

export function createLocalWriter(options) { return new LocalWriter(options); }
