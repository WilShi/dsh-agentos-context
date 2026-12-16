/**
 * agentOS context — compatibility-preserving host entry point.
 *
 * Loaded by the DSH plugin loader as a Cordis plugin. The loader calls
 * `apply(ctx, config)` after resolving the schema and merging env vars.
 *
 * Wiring (in order):
 *   1. Resolve config (already done by the loader; we re-merge for env safety).
 *   2. Pick a backend (lib or http) based on `OPENCONTEXT_DSH_HTTP_URL`.
 *   3. Load DSH tools peer dependency for proper tool registration.
 *   4. Register the core memory/context tools and their `oc_*` aliases.
 *   5. Register insights tools (2 tools, if enabled).
 *   6. Register knowledge/RAG tools (6 public tools plus compatibility aliases, if enabled).
 *   7. Register summary tools (3 tools).
 *   8. Register the `agent/pre-step` recall waterfall.
 *   9. Register the capture wrapper around the recall waterfall.
 *   10. Register the `turn/end` listener (for session summarization).
 *   11. Register the `tool/result` listener (for tool output capture).
 *   12. Register the `agentos-context` skill (if the skill service is injected).
 *   13. Register `/memory` and its compatible `/oc` alias.
 *   14. Own bridge resources before child RPC/listener registrations for reverse-order cleanup.
 */
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { detectVolumeCaseSensitivity } from "./context/file-access-policy.ts";
import { createBackend } from "./backend.js";
import { registerCapture } from "./capture.js";
import { registerCommand } from "./commands.js";
import { ConfigSchema, resolveConfig } from "./config.js";
import { registerToolResultListener } from "./events-tool-result.js";
import { registerTurnEndListener } from "./events-turn-end.js";
import { getOpenContextDir, getOpenContextPath } from "@melandlabs/env-config";
import { createContextStore } from "./context/store.js";
import { createWriterCoordinator } from "./context/local-writer.js";
import { createProductionSecurity } from "./context/production-security.ts";
import { SourceRegistry, SourceFetcherHub, SourceStateStore } from "./context/sources/index.ts";
import { EvidenceStore } from "./context/evidence-store.ts";
import { PersistentScheduler } from "./context/source-scheduler.ts";
import { SourceDirectoryWatcher } from "./context/source-directory-watcher.ts";
import { KnowledgeProjection } from "./context/knowledge-projection.ts";
import { ImagePipeline } from "./context/image-pipeline.ts";
import { ImageAwareSourceFetcher } from "./context/image-source-fetcher.ts";
import { RuntimeController } from "./context/runtime-controller.ts";
import { PersistentMultiDeviceStore } from "./context/multi-device-store.ts";
import { createMultiDeviceService } from "./context/multi-device-service.ts";
import { createEvolutionRuntime, evolutionServiceSigner } from "./context/evolution-runtime.ts";
import { EvolutionWorker } from "./context/evolution-worker.ts";
import { createContextService } from "./context/service.js";
import { createBackendBridge } from "./context/backend-bridge.js";
import { createUsageTracker } from "./context/usage.js";
import { createContextVectorIndex } from "./context/vector-index.js";
import { prepareContextDbPath } from "./context/runtime.js";
import { createContextRpcHandler, safeContextError } from "./context/rpc-service.js";
import { CONTEXT_RPC_ENDPOINTS, createContextRpcRoute } from "./context/rpc-route.ts";
import { createDistiller } from "./gateway-distill.ts";
import { createHostDistiller } from "./host-distill.ts";
import { createObservability } from "./context/observability.js";
import { createConsolidationWorker } from "./context/consolidation-worker.js";
import { createHostAnswerer } from "./host-answer.ts";
import { AuthorizationError, createRouteGrantAuthority, createLegacyDirectPrincipal, normalizeRoutePolicy } from "./context/authorization.ts";
import { createModelRouter } from "./context/model-router.ts";
import { createRpcAuthorizationAdapter, withRouteEventLlm } from "./context/rpc-authorization-adapter.ts";
import { createOperationsController } from "./context/operations.js";
import { createLocalRevocationLedger } from "./context/revocation-ledger.ts";
import { assertTrustedGatewayBase } from "./gateway-policy.js";
import { createEmbeddingProvider } from "./embedding-providers.ts";
import { loadPeer } from "./peers.js";
import { registerRecall } from "./recall.js";
import { registerSkill } from "./skill.js";
import { registerInsightsTools } from "./tools-insights.js";
import { registerKnowledgeTools } from "./tools-knowledge.js";
import { registerSummaryTools } from "./tools-summary.js";
import { registerTools } from "./tools.js";
import { restoreNativeReadableStream } from "./web-runtime-compat.js";
import { dirname } from "node:path";
/** Read-only members a degraded store keeps so the UI can still boot. */
const DEGRADED_STORE_METHODS = ["saveMemory", "importLegacy", "getMemory", "listMemories", "searchMemories", "reviseMemory", "transitionMemory", "reinforceMemory", "retireMemory", "versions", "createEntity", "listEntities", "getEntity", "mergeEntities", "validateRelation", "createRelation", "reviewRelation", "listRelations", "listReviews", "changes", "recordUsage", "updateUsage", "setUsagePolicy", "getSchema", "graph"];
/**
 * Keep the plugin loaded when the sidecar cannot open (missing feature flag,
 * corrupt file, disk full, locked database). Tools and RPC stay registered and
 * answer STORE_UNAVAILABLE while legacy reads keep working (HOST-REVIEW H3).
 */
export function createUnavailableStore(reason) {
    const unavailable = () => { throw Object.assign(new Error("memory store unavailable"), { code: "STORE_UNAVAILABLE", detail: reason }); };
    const store = { driver: "unavailable", listScopes: () => [], expireMemories: () => [], listUsage: () => [], findUsageByMessageId: () => undefined, getUsagePolicy: () => ({ revision: 0, paused: false, excludedIds: [], preferredIds: [] }), close: () => { } };
    for (const method of DEGRADED_STORE_METHODS) store[method] = unavailable;
    return store;
}
/** Vectors are a cache; a bounded scan keeps interactive recall predictable. */
const VECTOR_MAX_ROWS = 20000;
export const name = "dsh-agentos-context";
export const inject = [
    "tools",
    "agents",
    "agentDefaultModel",
    "systemPrompt",
    "commands",
    "llm",
    "sessions",
    "credentials",
    "connection",
];
export { ConfigSchema };
export const Config = ConfigSchema;
export async function apply(ctx, config) {
    // Older OpenContext dependencies can replace the native constructor while
    // this entry module is loading. Undici requires constructor identity, so
    // repair it before any DSH HTTP/RPC request can be bridged.
    restoreNativeReadableStream();
    const resolved = resolveConfig(config);
    resolved.compatibilityWorkspaceScopeIds = [...new Set([
        'local:default',
        `local:${process.cwd()}`,
        `local:${dirname(process.execPath)}`,
    ])];
    const gatewayOptions = { allowRemote: resolved.allowRemoteModels === true, allowLocal: true };
    resolved.embeddingBaseUrl = resolved.embeddingBaseUrl ? assertTrustedGatewayBase(resolved.embeddingBaseUrl, process.env, gatewayOptions) : '';
    if (resolved.distillBaseUrl) resolved.distillBaseUrl = assertTrustedGatewayBase(resolved.distillBaseUrl, process.env, gatewayOptions);
    const restartOnly = { baseUrl: resolved.baseUrl, enableInsights: resolved.enableInsights, enableKnowledge: resolved.enableKnowledge, apiKeyEnv: resolved.apiKeyEnv };
    // Official 0.2.1 Settings projects this Loader entry's volatile Config fields.
    // The custom page owns presentation, while ConfigEditor owns validation,
    // persistence, revision fencing, and live reference updates.
    ctx.inject(["settings"], (settingsCtx) => {
        settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber));
    });
    ctx.on("loader/volatile-update", () => {
        const openContextDb = resolved.contextDbPath;
        try {
            // Patch (Settings) values now win over environment defaults, so a
            // live edit is what the next operation actually uses (HOST-REVIEW M4).
            Object.assign(resolved, resolveConfig(config), restartOnly, { contextDbPath: openContextDb });
            if (runtimeController.snapshot().state === 'Running') scheduleBackfill();
            if (consolidationWorker) { if (resolved.consolidationEnabled) consolidationWorker.start(); else void consolidationWorker.stop(); }
        }
        catch (error) {
            ctx.logger.warn?.("[agentOS context] volatile config update rejected; keeping the previous values (" + (error?.code ?? "INVALID_INPUT") + ")");
        }
    });
    // model gateway embedding: resolves the key per call through the
    // credentials seam, so a saved/rotated key reaches the next embed without
    // a restart. Embedding failures degrade to plain-text memories (the
    // backend never lets an embed error block a write).
    const embeddingProvider = createEmbeddingProvider(ctx, resolved);
    const observability = createObservability({ capacity: 500 });
    const writerCoordinator = createWriterCoordinator();
    const legacyBackend = createBackend(resolved, { embeddingProvider, credentials: ctx.credentials, coordinator: writerCoordinator });
    let contextStore;
    let storeDegraded = false;
    let sourceScheduler, sourceProjection, multiDeviceService, evolutionRuntime, evolutionWorker;
    try {
        const contextDbPath = prepareContextDbPath(resolved, process.env, getOpenContextDir());
        resolved.contextDbPath = contextDbPath;
        contextStore = createContextStore({ dbPath: contextDbPath, coordinator: writerCoordinator });
    }
    catch (error) {
        storeDegraded = true;
        resolved.contextDbPath = '';
        ctx.logger.warn?.("[agentOS context] memory sidecar unavailable (" + (error?.code ?? "STORE_UNAVAILABLE") + "); memory, recall and capture stay disabled until the store opens. Legacy OpenContext reads remain available.");
        contextStore = createUnavailableStore(error?.code ?? "STORE_UNAVAILABLE");
    }
    const productionSecurity = storeDegraded ? {
        public: { vaultId: 'unavailable', deviceId: process.env.AGENTOS_DEVICE_ID ?? 'device:local', deviceGeneration: 1, rootPublicKey: '', roster: { devices: [] } },
        identity: null,
        securityObjects() { return []; },
        backupState() { return null; },
        async close() {},
    } : await createProductionSecurity({
        contextStore,
        directory: path.join(path.dirname(resolved.contextDbPath), 'security'),
        deviceId: process.env.AGENTOS_DEVICE_ID ?? 'device:local',
        scope: resolved.scopeId || 'local',
        recoverySecret: process.env.AGENTOS_RECOVERY_SECRET,
        credentials: ctx.credentials,
    });
    legacyBackend.setOperationsSecurity?.(productionSecurity.public);
    if (!storeDegraded) {
        const runtimeDb = contextStore.localWriter.database;
        runtimeDb.exec('CREATE TABLE IF NOT EXISTS ctx_runtime_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), state TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT');
        if (!contextStore.localWriter.registrations.has('runtime.control')) contextStore.localWriter.registrations.set('runtime.control', ({ payload }) => {
            if (!['Running', 'Paused', 'SafeStopped'].includes(payload?.state) || !Number.isSafeInteger(payload?.revision) || payload.revision < 1 || !Number.isSafeInteger(payload?.updatedAt)) throw Object.assign(new Error('invalid runtime state'), { code: 'INVALID_INPUT' });
            runtimeDb.run('INSERT INTO ctx_runtime_state(singleton,state,revision,updated_at) VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET state=excluded.state,revision=excluded.revision,updated_at=excluded.updated_at', payload.state, payload.revision, payload.updatedAt);
            return payload;
        });
    }
    const runtimeController = new RuntimeController({
        initialState: 'SafeStopped',
        database: storeDegraded ? undefined : contextStore.localWriter.database,
        persist: storeDegraded ? undefined : snapshot => contextStore.localWriter.enqueueSync({ type: 'runtime.control', scopeId: resolved.scopeId || 'local', payload: snapshot, effect: { write: true, runtime: true } }),
    });
    const sourceHomeDirectory = process.env.AGENTOS_RECOMMENDED_HOME || os.homedir();
    const sourceRegistry = storeDegraded ? null : new SourceRegistry({ database: contextStore.localWriter.database, homeDirectory: sourceHomeDirectory, caseSensitive: detectVolumeCaseSensitivity(sourceHomeDirectory) });
    const sourceEvidence = storeDegraded ? null : new EvidenceStore({ database: contextStore.localWriter.database, registry: sourceRegistry });
    const sourceStateStore = storeDegraded ? null : new SourceStateStore({ database: contextStore.localWriter.database });
    const sourceFetcher = storeDegraded ? null : new SourceFetcherHub({ registry: sourceRegistry, evidenceStore: sourceEvidence, stateStore: sourceStateStore });
    let vectorIndex;
    let contextService;
    let backend;
    let usage;
    let consolidationWorker;
    let backfillSerial = Promise.resolve();
    let disposed = false;
    try {
        try {
            if (storeDegraded || !resolved.contextDbPath) throw Object.assign(new Error("sidecar unavailable"), { code: "STORE_UNAVAILABLE" });
            vectorIndex = createContextVectorIndex({ dbPath: resolved.contextDbPath + ".vectors", provider: embeddingProvider, maxRows: VECTOR_MAX_ROWS, listMemories: (input) => contextStore.listRetrievalMemories(input), coordinator: writerCoordinator });
        }
        catch (error) { ctx.logger.warn("[agentOS context] semantic sidecar unavailable; lexical and graph search remain active (" + (error?.code ?? "VECTOR_UNAVAILABLE") + ")"); }
        contextService = createContextService({ store: contextStore, legacy: legacyBackend, config: resolved, sessions: ctx.sessions, vectorIndex, observability, defaultScope: () => resolved.scopeId || "local:default" });
        backend = createBackendBridge({ service: contextService, legacy: legacyBackend, defaultScope: () => resolved.scopeId || "local:default", config: resolved });
        usage = createUsageTracker(ctx, contextStore);
        let lastBackfillKey;
        const scheduleBackfill = () => {
            if (disposed || runtimeController.snapshot().state !== 'Running') return backfillSerial;
            if (!vectorIndex || typeof vectorIndex.backfill !== 'function') return backfillSerial;
            const backfillKey = JSON.stringify([resolved.embeddingProvider, resolved.embeddingBaseUrl, resolved.embeddingModel, resolved.localEmbeddingModel, resolved.localEmbeddingDtype, resolved.localEmbeddingCacheDir]);
            if (backfillKey === lastBackfillKey) return backfillSerial;
            lastBackfillKey = backfillKey;
            backfillSerial = backfillSerial.then(async () => {
                if (disposed) return;
                if (await embeddingProvider.isConfigured() !== true) return;
                if (disposed) return;
                const scopes = await contextService.listScopes();
                if (disposed) return;
                for (const scope of scopes) { if (disposed) break; await vectorIndex.backfill(scope.id); }
            }).catch(error => { ctx.logger.warn?.('[agentOS context] semantic backfill unavailable (' + (error?.code ?? 'EMBEDDING_UNAVAILABLE') + ')'); });
            return backfillSerial;
        };
        setTimeout(() => void (async () => {
            if (disposed) return;
            try {
                const scopes = await contextService.listScopes();
                if (disposed) return;
                for (const scope of scopes.slice(0, 32)) { if (disposed) break; contextService.prewarm?.(scope.id); }
            }
            catch (error) { ctx.logger.warn?.('[agentOS context] BM25 prewarm unavailable (' + (error?.code ?? 'STORE_UNAVAILABLE') + ')'); }
            await scheduleBackfill();
        })(), 0);
    } catch (error) {
        disposed = true;
        await backfillSerial;
        await runtimeController.close();
        await evolutionWorker?.close?.();
        await evolutionRuntime?.close?.();
        await multiDeviceService?.close?.();
        await sourceProjection?.close?.();
        await sourceScheduler?.close?.();
        await Promise.resolve().then(() => vectorIndex?.close?.()).catch(() => {});
        await Promise.allSettled([Promise.resolve().then(() => contextStore.close()), Promise.resolve().then(() => legacyBackend.dispose?.())]);
        await writerCoordinator.close();
        throw error;
    }
    // Own native resources before any consumer/child registration. Cordis disposes in reverse order.
    ctx.effect(() => async () => {
        disposed = true;
        await backfillSerial;
        usage.dispose();
        await runtimeController.close();
        await evolutionWorker?.close?.();
        await evolutionRuntime?.close?.();
        await multiDeviceService?.close?.();
        await sourceProjection?.close?.();
        await sourceScheduler?.close?.();
        // Drain vector commits and source-outbox acknowledgements before the
        // authoritative context/knowledge connections begin closing.
        await vectorIndex?.close?.();
        await backend.dispose?.();
        await embeddingProvider.dispose?.();
        await contextStore.close?.();
        await writerCoordinator.close();
        await productionSecurity.close();
    });
    // M6 蒸馏器：capture 分支按 config.distillOnCapture 决定是否调用；
    // 与 embedding 同样按次 resolve 密钥，轮换即时生效。
    const distiller = resolved.distillProvider === 'gateway' || (resolved.distillProvider === 'auto' && (resolved.distillBaseUrl || resolved.embeddingBaseUrl))
        ? createDistiller(ctx, resolved)
        : createHostDistiller(ctx, resolved);
    const answerer = createHostAnswerer({ ...ctx, llm: withRouteEventLlm(ctx.llm) }, resolved);
    let operationsStorage = legacyBackend.getOperationsState?.() ?? {
        knowledgeDbPath: getOpenContextPath('dsh-knowledge.db'),
        legacyDbPath: getOpenContextPath('memory', 'store.db'),
        knowledgeLocalWriter: null,
        syncState: undefined,
        revocationLedger: undefined,
    };
    if (legacyBackend.mode === 'lib' && typeof legacyBackend.ensureKnowledgeStorage === 'function') {
        try { operationsStorage = legacyBackend.ensureKnowledgeStorage(); }
        catch (error) { ctx.logger.warn?.('[agentOS context] knowledge authority unavailable; disaster recovery backup will report it (' + (error?.code ?? 'STORE_UNAVAILABLE') + ')'); }
    }
    const operations = createOperationsController({
        disasterRecovery: true,
        dbPath: resolved.contextDbPath,
        knowledgeDbPath: operationsStorage.knowledgeDbPath,
        legacyDbPath: operationsStorage.legacyDbPath,
        legacyOptional: true,
        vectorDbPath: resolved.contextDbPath + '.vectors',
        service: contextService,
        vectorIndex,
        syncState: () => productionSecurity.backupState(),
        casObjects: () => productionSecurity.securityObjects(),
        recoverySecret: productionSecurity.recoverySecret,
        generatedRecoverySecret: productionSecurity.generatedRecoverySecret,
        recoveryPrerequisites: async () => {
            const security = await productionSecurity.refresh();
            return {
                identityRoot: { format: 'ProductionIdentityRoot', vaultId: security.vaultId, rootPublicKey: security.rootPublicKey, deviceId: security.deviceId, deviceGeneration: security.deviceGeneration },
                rosterEpoch: security.roster.rosterEpoch,
                roster: security.roster,
                retrieval: { schemaVersion: 1 },
            };
        },
        revocationLedger: () => createLocalRevocationLedger(contextStore.localWriter.database),
        localWriter: contextStore.localWriter,
        knowledgeLocalWriter: operationsStorage.knowledgeLocalWriter,
        coordinator: writerCoordinator,
        commitPoints: () => ({
            context: contextStore.getCommitGeneration?.() ?? 0,
            knowledge: legacyBackend.getOperationsState?.().knowledgeLocalWriter?.getCommitGeneration?.() ?? 0,
            vectors: vectorIndex?.generation?.() ?? 0,
        }),
        backupDir: path.join(path.dirname(resolved.contextDbPath), 'backups'),
    });
    consolidationWorker = createConsolidationWorker({ store: contextStore, service: contextService, config: resolved, logger: ctx.logger });
    runtimeController.register({ pause: () => consolidationWorker.stop(), resume: () => consolidationWorker.start() });
    // Authenticated Client Connection routes; no raw public webServer memory or credential endpoints.
    const routeGrantAuthority = storeDegraded ? null : createRouteGrantAuthority({ database: contextStore.localWriter.database });
    if (sourceRegistry && routeGrantAuthority) sourceRegistry.cloudController.authority = routeGrantAuthority;
    const modelRouter = createModelRouter({ authority: routeGrantAuthority });
    modelRouter.registerProvider({
        id: 'local', kind: 'local', label: 'Local models', capabilities: ['embedding', 'llm'],
        destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' },
        models: [
            { id: resolved.localEmbeddingModel, version: resolved.localEmbeddingModel, versionPinned: true, capabilities: ['embedding'] },
            { id: resolved.answerModel || resolved.distillModel || 'host-default', version: resolved.answerModel || resolved.distillModel || 'host-default', versionPinned: true, capabilities: ['llm'] },
        ],
    });
    const remoteBase = resolved.distillBaseUrl || resolved.embeddingBaseUrl;
    const routePolicies = {};
    let providerForEffect;
    let policyForPrincipal;
    if (remoteBase && !storeDegraded) {
        const destinationForUrl = base => {
            if (!base) return null;
            const url = new URL(base);
            return { kind: ['localhost', '127.0.0.1', '::1'].includes(url.hostname) ? 'loopback' : 'internet', canonical_uri: url.href, account: '', project: '', region: '' };
        };
        const remoteDestination = destinationForUrl(remoteBase);
        const embeddingDestination = destinationForUrl(resolved.embeddingBaseUrl);
        const cloudEmbeddingDestination = destinationForUrl(resolved.embeddingBaseUrl || resolved.distillBaseUrl);
        const remoteLlmModel = resolved.distillModel || resolved.answerModel || resolved.embeddingModel;
        modelRouter.registerProvider({
            id: 'gateway', kind: resolved.embeddingProvider === 'openai' ? 'saas' : 'self-hosted', label: 'Configured gateway', capabilities: ['embedding', 'llm'],
            destination: remoteDestination,
            models: [
                { id: resolved.embeddingModel, version: resolved.embeddingModel, versionPinned: true, capabilities: ['embedding'] },
                { id: remoteLlmModel, version: remoteLlmModel, versionPinned: true, capabilities: ['llm'] },
            ],
        });
        const ownerRoutePolicies = {};
        const policyPrincipals = [
            { suffix: 'legacy', value: createLegacyDirectPrincipal() },
            { suffix: 'owner', value: { issuer: 'dsh-connection-owner', subject: 'owner', deviceId: 'host-connection', audience: 'agentos-context', sessionId: 'owner', scopeIds: [], externalScopeIds: [], capabilities: ['rpc:*', 'scope:*'], notAfter: null } },
        ];
        for (const action of ['answer.judge', 'answer.evaluate', 'memory.distill', 'verify-key', 'image.ocr', 'sources.grant-cloud', 'assistant.chat']) {
            const tool = 'agentos-context.' + action;
            const model = ['verify-key', 'sources.grant-cloud'].includes(action) ? resolved.embeddingModel : remoteLlmModel;
            const actionDestination = action === 'verify-key' ? embeddingDestination : action === 'sources.grant-cloud' ? cloudEmbeddingDestination : remoteDestination;
            if (!actionDestination) continue;
            for (const { suffix, value: principal } of policyPrincipals) {
                const policyId = 'gateway-' + action + '-' + suffix;
                const policyInput = {
                    policyId, issuer: principal.issuer, subject: principal.subject, deviceId: principal.deviceId, audience: principal.audience,
                    action: tool, purposes: ['production', 'evaluation', 'tuning', 'health_check'], dataClasses: ['personal_content', 'personal_metadata', 'credential'],
                    destinations: [actionDestination], provider: 'gateway', models: [model], retention: 'provider-default',
                    notAfter: Date.now() + 24 * 60 * 60 * 1000,
                    budgets: { callCount: 1000, tokenCount: 1000000, costMicros: 1000000000, networkBytes: 1000000000 },
                };
                const previous = routeGrantAuthority.getPolicy?.(policyId) ?? null;
                const normalized = normalizeRoutePolicy({ ...policyInput, revocationSequence: previous?.revocation_sequence ?? 1 });
                const sameDimensions = previous && Object.keys(normalized).filter(key => !['not_after', 'revocation_sequence'].includes(key)).every(key => JSON.stringify(normalized[key]) === JSON.stringify(previous[key]));
                await modelRouter.registerPolicy({ ...policyInput, revocationSequence: previous ? (sameDimensions ? previous.revocation_sequence : previous.revocation_sequence + 1) : 1 });
                if (suffix === 'owner') ownerRoutePolicies[tool] = policyId;
                else routePolicies[tool] = policyId;
            }
        }
        policyForPrincipal = (principal, effect) => principal.issuer === 'dsh-connection-owner' ? ownerRoutePolicies[effect.tool] : routePolicies[effect.tool];
        providerForEffect = effect => ({ provider: 'gateway', model: ['agentos-context.verify-key', 'agentos-context.sources.grant-cloud'].includes(effect.tool) ? resolved.embeddingModel : remoteLlmModel });
    }
    const ocrProviders = (() => { try { return ctx.get?.('ocrProviders') ?? {} } catch { return {} } })();
    const ocrDefaultProvider = (() => { try { return ctx.get?.('ocrDefaultProvider') } catch { return undefined } })();
    const imagePipeline = storeDegraded ? null : new ImagePipeline({ evidenceStore: sourceEvidence, modelRouter, providers: ocrProviders, defaultProvider: ocrDefaultProvider });
    sourceScheduler = storeDegraded ? null : new PersistentScheduler({ registry: sourceRegistry, evidenceStore: sourceEvidence, fetcher: new ImageAwareSourceFetcher({ fetcher: sourceFetcher, imagePipeline }), stateStore: sourceStateStore, database: contextStore.localWriter.database, coordinator: writerCoordinator });
    const sourceDirectoryWatcher = sourceRegistry && sourceScheduler ? new SourceDirectoryWatcher({ registry: sourceRegistry, scheduler: sourceScheduler, onError: error => ctx.logger.warn?.('[agentOS context] directory watch degraded (' + (error?.code ?? 'WATCH_FAILED') + ')') }) : null;
    if (sourceRegistry) sourceRegistry.watcher = sourceDirectoryWatcher;
    if (sourceDirectoryWatcher) runtimeController.register({ pause: () => sourceDirectoryWatcher.stop(), resume: () => sourceDirectoryWatcher.start(), stop: () => sourceDirectoryWatcher.close() });
    sourceProjection = storeDegraded ? null : new KnowledgeProjection({ evidenceStore: sourceEvidence, knowledgeStore: legacyBackend.getKnowledgeStoreInstance() });
    if (sourceRegistry) sourceRegistry.knowledgeProjection = sourceProjection;
    if (!storeDegraded) {
        try {
            const multiDeviceStore = new PersistentMultiDeviceStore({ database: contextStore.localWriter.database, localWriter: contextStore.localWriter, vaultId: productionSecurity.public.vaultId, rootPublicKey: productionSecurity.public.rootPublicKey });
            multiDeviceService = createMultiDeviceService({ store: multiDeviceStore, root: productionSecurity.identity.root, identity: productionSecurity.identity, vaultId: productionSecurity.public.vaultId, scope: resolved.scopeId || 'local' });
        }
        catch (error) { ctx.logger.warn?.('[agentOS context] multi-device service unavailable (' + (error?.code ?? 'MULTI_DEVICE_UNAVAILABLE') + ')'); }
    }
    let evolutionService = (() => { try { return ctx.get?.('evolutionService') } catch { return undefined } })();
    if (!evolutionService && !storeDegraded && process.env.AGENTOS_EVOLUTION_SIGNER_SECRET) {
        try {
            evolutionRuntime = await createEvolutionRuntime({
                database: contextStore.localWriter.database,
                coordinator: writerCoordinator,
                directory: path.join(path.dirname(resolved.contextDbPath), 'security', 'evolution-signer'),
                secret: process.env.AGENTOS_EVOLUTION_SIGNER_SECRET,
                signerId: process.env.AGENTOS_EVOLUTION_SIGNER_ID ?? 'agentos-local-evolution',
                storeId: 'local',
                actor: 'local-control',
            });
            evolutionService = evolutionRuntime.service;
        }
        catch (error) { ctx.logger.warn?.('[agentOS context] evolution service unavailable (' + (error?.code ?? 'EVOLUTION_UNAVAILABLE') + ')'); }
    }
    const evolutionWorkerDriver = (() => { try { return ctx.get?.('evolutionWorkerDriver') } catch { return undefined } })();
    const evolutionObservationSource = (() => { try { return ctx.get?.('evolutionObservationSource') } catch { return undefined } })();
    if (evolutionRuntime && evolutionWorkerDriver) {
        evolutionWorker = new EvolutionWorker({ service: evolutionService, signer: evolutionServiceSigner(evolutionRuntime.vault.getSigner()), driver: evolutionWorkerDriver, observe: evolutionObservationSource, onError: error => ctx.logger.warn?.('[agentOS context] evolution worker iteration failed (' + (error?.code ?? 'EVOLUTION_WORKER_FAILED') + ')') });
    }
    if (sourceScheduler) runtimeController.register({ pause: () => sourceScheduler.stop(), resume: () => sourceScheduler.start() });
    if (sourceProjection) runtimeController.register({ pause: () => sourceProjection.pause(), resume: () => sourceProjection.resume() });
    if (evolutionWorker) runtimeController.register({ pause: () => evolutionWorker.pause(), resume: () => evolutionWorker.resume(), stop: () => evolutionWorker.safeStop() });
    legacyBackend.setOperationsSources?.({ registry: sourceRegistry, scheduler: sourceScheduler, projection: sourceProjection, imagePipeline, runtime: runtimeController, devices: multiDeviceService, evolution: evolutionService, worker: evolutionWorker });
    if (sourceRegistry && sourceScheduler) sourceRegistry.scheduler = sourceScheduler;
    if (sourceFetcher && sourceScheduler) sourceFetcher.scheduler = sourceScheduler;
    if (sourceRegistry && sourceScheduler && sourceProjection) for (const definition of resolved.sources ?? []) {
        const identity = definition.type === 'file' ? definition.root : definition.type === 'github' ? [definition.repo, definition.path, definition.ref].join('|') : definition.url;
        const id = definition.id ?? 'source:' + createHash('sha256').update(definition.type + '|' + identity).digest('hex').slice(0, 24);
        try {
            sourceRegistry.register({ ...definition, id, scope: definition.scope ?? resolved.scopeId ?? 'local', mode: definition.mode ?? (definition.pollIntervalMs ? 'poll' : 'manual'), pollIntervalMs: definition.pollIntervalMs ?? resolved.sourcePollIntervalMs });
        }
        catch (error) { if (error?.code !== 'SOURCE_EXISTS') throw error; }
    }
    if (runtimeController.shouldStart && sourceProjection) {
        sourceRegistry?.recoverPurges?.();
        for (const plan of sourceEvidence?.listPendingPurgePlans?.() ?? []) {
            try { await sourceProjection.completePurgePlan(plan.id, { recovery: 'startup' }); }
            catch (error) { ctx.logger.warn?.('[agentOS context] pending source purge recovery failed (' + (error?.code ?? 'PURGE_RECOVERY_FAILED') + ')'); }
        }
    }
    for (const source of sourceRegistry?.list() ?? []) {
        if (source.status !== 'active' || source.mode === 'disabled') continue;
        if (source.mode === 'poll') sourceScheduler.setFrequency(source.id, source.pollIntervalMs ?? resolved.sourcePollIntervalMs, true);
        if (resolved.sourceAutoStart) sourceScheduler.schedule(source.id, { runAt: 0, intervalMs: source.mode === 'poll' ? source.pollIntervalMs ?? resolved.sourcePollIntervalMs : null });
    }
    if (sourceRegistry && sourceScheduler && sourceProjection && runtimeController.shouldStart) {
        sourceDirectoryWatcher?.start({ reconcile: resolved.sourceAutoStart });
        sourceScheduler.start();
        sourceProjection.start();
    }
    if (runtimeController.shouldStart && (resolved.sourceAutoStart || sourceRegistry?.list().some(source => source.mode === 'poll'))) evolutionWorker?.start();
    if (runtimeController.shouldStart) await runtimeController.markRunning();
    const authorization = storeDegraded ? undefined : createRpcAuthorizationAdapter({ database: contextStore.localWriter.database, authority: routeGrantAuthority, policies: routePolicies, policyForPrincipal, providerForEffect });
    const rpcHandler = createContextRpcHandler({ service: contextService, credentials: ctx.credentials, config: resolved, distiller, sessions: ctx.sessions, consolidationWorker, answerer, operations, runtime: runtimeController, sources: { registry: sourceRegistry, scheduler: sourceScheduler, directoryGrantValidator: (() => { try { return ctx.get?.('directoryGrantValidator') } catch { return undefined } })() }, security: productionSecurity, evolution: evolutionService, devices: multiDeviceService, authorization, modelRouter });
    ctx.inject(["connection"], (inner) => {
        for (const endpoint of CONTEXT_RPC_ENDPOINTS) inner.connection.fetch.register(createContextRpcRoute(endpoint, async (method, payload, signal, transportContext) => {
            try { return { ok: true, value: await rpcHandler(method, payload, signal, transportContext) }; }
            catch (error) { if (endpoint === 'answer/evaluate') ctx.logger.warn?.('[agentOS context] answer evaluation failed (' + (error?.code ?? 'UNKNOWN') + ')'); return { ok: false, error: safeContextError(error) }; }
        }, {
            requirePrincipal: true,
            // DSH exact routes admit only peer.principal.kind === 'owner' before invoking this verifier.
            // Never install this mapping on an unauthenticated public HTTP listener.
            principalVerifier: ({ payload, transportContext }) => {
                // Trust boundary (verified by the real DSH Connection E2E): the HostConnectionService
                // shared fetch handler rejects non-owner peers with 403 BEFORE invoking the route, and
                // invokes route.fetch with no transport context for already-admitted owner peers. So a
                // context-free call is admitted only when the injected connection is the real DSH
                // service shape (which pre-admits owners); an explicit peer context always governs and
                // any explicit non-owner peer is rejected. Context-free calls on a non-DSH connection
                // fail closed. Never install this mapping on an unauthenticated public HTTP listener.
                const peerKind = transportContext?.peer?.principal?.kind
                if (peerKind && peerKind !== 'owner') throw new AuthorizationError('UNAUTHENTICATED')
                const dshConnection = inner.connection?.browserPeer?.principal?.kind === 'owner' && inner.connection?.fetchRoutes instanceof Map && typeof inner.connection?.createSharedFetchHandler === 'function'
                const peerOwner = peerKind === 'owner'
                if (!dshConnection && !peerOwner) throw new AuthorizationError('UNAUTHENTICATED')
                return {
                issuer: 'dsh-connection-owner', subject: 'owner', deviceId: 'host-connection', audience: 'agentos-context',
                sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : 'owner',
                scopeIds: [], externalScopeIds: [], capabilities: ['rpc:*', 'scope:*'], notAfter: null,
                }
            },
        }));
    });
    // Log enabled features
    const features = [];
    if (resolved.enableInsights)
        features.push("insights");
    if (resolved.enableKnowledge)
        features.push("knowledge");
    if (resolved.autoSummarize)
        features.push("auto-summarize");
    if (resolved.captureToolResults)
        features.push("tool-capture");
    if (resolved.capturePrompts)
        features.push("prompt-capture");
    ctx.logger.info?.(`[agentOS context] active backend=${backend.mode} scope=${resolved.scopeId || "(auto)"} maxBytes=${resolved.maxBytes} features=${features.join(",") || "core"}`);
    const disposers = [];
    // Load DSH tools peer dependency for proper tool registration
    const toolsMod = await loadPeer("@deepseek-ai/dsh-tools");
    const runtime = { backend, config: resolved };
    // Core tools (always registered)
    disposers.push(registerTools(ctx, runtime, toolsMod.defineTool));
    // Optional tools based on config
    if (resolved.enableInsights) {
        disposers.push(registerInsightsTools(ctx, runtime, toolsMod.defineTool));
    }
    if (resolved.enableKnowledge) {
        disposers.push(registerKnowledgeTools(ctx, runtime, toolsMod.defineTool));
    }
    // Summary tools (always available)
    disposers.push(registerSummaryTools(ctx, runtime, toolsMod.defineTool));
    // Event listeners
    // Capture wraps recall: both observe the downstream-admitted human snapshot,
    // while recall executes before capture writes and cannot echo the current prompt.
    disposers.push(registerCapture(ctx, backend, resolved, { distiller }));
    disposers.push(registerRecall(ctx, backend, resolved, { usage, observability }));
    disposers.push(registerTurnEndListener(ctx, backend, resolved));
    disposers.push(registerToolResultListener(ctx, backend, resolved));
    // Skill and command
    disposers.push(registerSkill(ctx));
    disposers.push(registerCommand(ctx, backend, resolved, embeddingProvider));
    if (resolved.consolidationEnabled && runtimeController.shouldStart) consolidationWorker.start();
    ctx.effect(() => consolidationWorker.stop());
    ctx.effect(() => {
        return async () => {
            for (const dispose of disposers) {
                try {
                    await dispose();
                }
                catch {
                    // ignore
                }
            }
        };
    });
}
//# sourceMappingURL=index.js.map
