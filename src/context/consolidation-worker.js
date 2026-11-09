import { resolveEntityDuplicates } from './entity-resolution.js';
import { deriveObservations } from './observations.js';

export function createConsolidationWorker({ store, service, config = {}, logger = console }) {
  let timer, running = false, tail = Promise.resolve();
  async function runOnce(scopeId) {
    if (running) return { skipped: true };
    running = true;
    const result = { entitiesMerged: 0, observations: 0, candidates: 0, scopes: [] };
    try {
      const scopes = scopeId ? [{ id: scopeId }] : await service.listScopes();
      for (const scope of scopes.slice(0, 32)) {
        const merged = resolveEntityDuplicates(store, scope.id);
        result.entitiesMerged += merged.reduce((sum, row) => sum + row.mergedIds.length, 0);
        const memories = await service.listMemories({ scopeId: scope.id, lifecycle: 'active', limit: 500 });
        const observations = deriveObservations(memories, { limit: config.consolidationMaxObservations ?? 20 });
        for (const observation of observations) {
          try {
            service.saveMemory({
              scopeId: scope.id,
              content: observation.content,
              kind: observation.kind,
              layer: observation.layer,
              lifecycle: 'candidate',
              importance: observation.importance,
              idempotencyKey: observation.idempotencyKey,
              metadata: {
                derivedFrom: observation.derivedFrom,
                observationType: observation.observationType,
                evidenceCount: observation.evidenceCount,
                sourceType: observation.sourceType,
                derived: true,
                language: observation.language,
                confidence: observation.confidence,
                schemaVersion: 'agentos-memory/v2',
              },
            }, {
              actorRole: 'assistant',
              kind: 'observation',
              sourceContent: observation.sourceContent,
              complete: true,
              lifecycle: 'candidate',
            });
            result.observations++;
            result.candidates++;
          } catch (error) {
            logger.warn?.('[agentOS context] observation skipped (' + (error?.code ?? 'WRITE_UNAVAILABLE') + ')');
          }
        }
        result.scopes.push(scope.id);
      }
      return result;
    } finally {
      running = false;
    }
  }
  const runSafely = () => runOnce().catch(error => {
    logger.warn?.('[agentOS context] consolidation failed (' + (error?.code ?? 'STORE_FAILURE') + ')');
  });
  function start() {
    if (timer) return;
    tail = tail.then(runSafely);
    timer = setInterval(() => { tail = tail.then(runSafely); }, Math.max(1000, config.consolidationIntervalMs ?? 300000));
    timer.unref?.();
  }
  async function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
    await tail;
  }
  return { runOnce, start, stop, get running() { return running; } };
}
