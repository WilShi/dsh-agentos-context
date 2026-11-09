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
import { createBackend } from "./backend.js";
import { registerCapture } from "./capture.js";
import { registerCommand } from "./commands.js";
import { ConfigSchema, resolveConfig } from "./config.js";
import { registerToolResultListener } from "./events-tool-result.js";
import { registerTurnEndListener } from "./events-turn-end.js";
import { getOpenContextDir } from "@melandlabs/env-config";
import { createContextStore } from "./context/store.js";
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
import { createOperationsController } from "./context/operations.js";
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
            scheduleBackfill();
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
    const legacyBackend = createBackend(resolved, { embeddingProvider, credentials: ctx.credentials });
    let contextStore;
    let storeDegraded = false;
    try {
        const contextDbPath = prepareContextDbPath(resolved, process.env, getOpenContextDir());
        resolved.contextDbPath = contextDbPath;
        contextStore = createContextStore({ dbPath: contextDbPath });
    }
    catch (error) {
        storeDegraded = true;
        ctx.logger.warn?.("[agentOS context] memory sidecar unavailable (" + (error?.code ?? "STORE_UNAVAILABLE") + "); memory, recall and capture stay disabled until the store opens. Legacy OpenContext reads remain available.");
        contextStore = createUnavailableStore(error?.code ?? "STORE_UNAVAILABLE");
    }
    let vectorIndex;
    let contextService;
    let backend;
    let usage;
    let consolidationWorker;
    try {
        try {
            if (storeDegraded || !resolved.contextDbPath) throw Object.assign(new Error("sidecar unavailable"), { code: "STORE_UNAVAILABLE" });
            vectorIndex = createContextVectorIndex({ dbPath: resolved.contextDbPath + ".vectors", provider: embeddingProvider, maxRows: VECTOR_MAX_ROWS, listMemories: (input) => contextStore.listRetrievalMemories(input) });
        }
        catch (error) { ctx.logger.warn("[agentOS context] semantic sidecar unavailable; lexical and graph search remain active (" + (error?.code ?? "VECTOR_UNAVAILABLE") + ")"); }
        contextService = createContextService({ store: contextStore, legacy: legacyBackend, config: resolved, sessions: ctx.sessions, vectorIndex, observability, defaultScope: () => resolved.scopeId || "local:default" });
        backend = createBackendBridge({ service: contextService, legacy: legacyBackend, defaultScope: () => resolved.scopeId || "local:default", config: resolved });
        usage = createUsageTracker(ctx, contextStore);
        let backfillSerial = Promise.resolve(), lastBackfillKey;
        const scheduleBackfill = () => {
            if (!vectorIndex || typeof vectorIndex.backfill !== 'function') return backfillSerial;
            const backfillKey = JSON.stringify([resolved.embeddingProvider, resolved.embeddingBaseUrl, resolved.embeddingModel, resolved.localEmbeddingModel, resolved.localEmbeddingDtype, resolved.localEmbeddingCacheDir]);
            if (backfillKey === lastBackfillKey) return backfillSerial;
            lastBackfillKey = backfillKey;
            backfillSerial = backfillSerial.then(async () => {
                if (await embeddingProvider.isConfigured() !== true) return;
                const scopes = await contextService.listScopes();
                for (const scope of scopes) await vectorIndex.backfill(scope.id);
            }).catch(error => { ctx.logger.warn?.('[agentOS context] semantic backfill unavailable (' + (error?.code ?? 'EMBEDDING_UNAVAILABLE') + ')'); });
            return backfillSerial;
        };
        setTimeout(() => void (async () => {
            try {
                const scopes = await contextService.listScopes();
                for (const scope of scopes.slice(0, 32)) contextService.prewarm?.(scope.id);
            }
            catch (error) { ctx.logger.warn?.('[agentOS context] BM25 prewarm unavailable (' + (error?.code ?? 'STORE_UNAVAILABLE') + ')'); }
            await scheduleBackfill();
        })(), 0);
    } catch (error) {
        await Promise.allSettled([Promise.resolve().then(() => vectorIndex?.close?.()), Promise.resolve().then(() => contextStore.close()), Promise.resolve().then(() => legacyBackend.dispose?.())]);
        throw error;
    }
    // Own native resources before any consumer/child registration. Cordis disposes in reverse order.
    ctx.effect(() => async () => { usage.dispose(); await backend.dispose?.(); await embeddingProvider.dispose?.(); });
    // M6 蒸馏器：capture 分支按 config.distillOnCapture 决定是否调用；
    // 与 embedding 同样按次 resolve 密钥，轮换即时生效。
    const distiller = resolved.distillProvider === 'gateway' || (resolved.distillProvider === 'auto' && (resolved.distillBaseUrl || resolved.embeddingBaseUrl))
        ? createDistiller(ctx, resolved)
        : createHostDistiller(ctx, resolved);
    const answerer = createHostAnswerer(ctx, resolved);
    const operations = createOperationsController({ dbPath: resolved.contextDbPath, service: contextService, vectorIndex, backupDir: path.join(path.dirname(resolved.contextDbPath), 'backups') });
    consolidationWorker = createConsolidationWorker({ store: contextStore, service: contextService, config: resolved, logger: ctx.logger });
    // Authenticated Client Connection routes; no raw public webServer memory or credential endpoints.
    const rpcHandler = createContextRpcHandler({ service: contextService, credentials: ctx.credentials, config: resolved, distiller, sessions: ctx.sessions, consolidationWorker, answerer, operations });
    ctx.inject(["connection"], (inner) => {
        for (const endpoint of CONTEXT_RPC_ENDPOINTS) inner.connection.fetch.register(createContextRpcRoute(endpoint, async (method, payload, signal) => {
            try { return { ok: true, value: await rpcHandler(method, payload, signal) }; }
            catch (error) { if (endpoint === 'answer/evaluate') ctx.logger.warn?.('[agentOS context] answer evaluation failed (' + (error?.code ?? 'UNKNOWN') + ')'); return { ok: false, error: safeContextError(error) }; }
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
    if (resolved.consolidationEnabled) consolidationWorker.start();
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
