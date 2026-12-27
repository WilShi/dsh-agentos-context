import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm/types'
import {
  apply as applyPlugin,
} from './plugin.js'
import { ConfigSchema } from './config.js'

export { createAgentOSMemoryClient } from './sdk.js'
export { createFileConnector } from './connectors/file-connector.js'
export { createHttpConnector } from './connectors/http-connector.js'

// Controlled local-writer, replayable sync, E2EE, backup and evidence APIs.
export { createLocalWriter, createWriterCoordinator } from './context/local-writer.js'
export { createMutationEvent, createSyncEnvelope, applyRemoteBatch, createPersistentSyncState, createSyncState, verifySyncEnvelope } from './context/sync.js'
export { generateRootKeyPair, generateDeviceKeyPair, createDeviceRoster, verifyDeviceRoster, createScopeKey, rotateScopeKey, encryptSyncEnvelope, decryptSyncEnvelope, getRelayMetadata, E2EE_SECURITY_SEMANTICS } from './context/e2ee.ts'
export { createVaultDisasterRecoveryBackup, verifyRecoveryPackage, restoreRecoveryPackage } from './context/operations.js'
export { createRouteGrantAuthority, createRpcEffectManifest } from './context/authorization.ts'
export { validateEffectManifest, validateDag, validateInvariants, parseEvidenceDag } from './evidence/index.ts'
export { getOrCreateIdentity, readPublicDeviceRoster, KEY_VAULT_SECURITY_SEMANTICS } from './context/key-vault.ts'
export { createProductionSecurity, securityPublicState, createCredentialRecoverySecretStore, RECOVERY_SECRET_CREDENTIAL_KEY } from './context/production-security.ts'
export { createModelRouter, createProviderRegistry } from './context/model-router.ts'
export { SourceRegistry, SourceFetcherHub, createSourceRegistry } from './context/sources/index.ts'
export { EvidenceStore } from './context/evidence-store.ts'
export { PersistentScheduler, createPersistentScheduler } from './context/source-scheduler.ts'
export { KnowledgeProjection, createKnowledgeProjection } from './context/knowledge-projection.ts'
export { ImagePipeline } from './context/image-pipeline.ts'
export { ImageAwareSourceFetcher, createImageAwareSourceFetcher } from './context/image-source-fetcher.ts'
export { LocalOcrWorker, OcrWorkerError, inspectImage } from './context/ocr-worker.ts'
export { createMacOsVisionOcrProvider } from './context/macos-vision-ocr.ts'
export { PreferenceLearning } from './context/preference-learning.ts'
export { DeliveryTuning } from './context/delivery-tuning.ts'
export { ProceduralMemory } from './context/procedural-memory.ts'
export { RuntimeController, RuntimeError } from './context/runtime-controller.ts'
export * as Evolution from './context/evolution/index.ts'
export { createLocalHeuristicDriver, createFrozenObservationSource } from './context/evolution/local-heuristic-driver.ts'
export { createLocalRevocationLedger } from './context/revocation-ledger.ts'
export { assertSqliteLocation, assertBackupLayout, inspectAtRestEncryption, AuditCapacityController } from './context/storage-policy.ts'
export { assertSafeFilename, assertSafeRelativePath, inspectPathLength, classifyPathCollision, assertWritableDirectory } from './context/filesystem-policy.ts'
export { evaluateContentForMemory } from './context/content-trust.ts'
export { assertSafeArchive } from './document-sandbox.ts'
export { PersistentRevocationFeed } from './context/revocation-feed.ts'
export { prepareKnowledgeDocument, officeParser, restoreOfficeParserEnvironment } from './document-parser.js'
export { pathsRepresentSameTarget, detectVolumeCaseSensitivity } from './context/file-access-policy.ts'
export { SharedContextAdapter, createSharedContextAdapter } from './adapters/shared-context.ts'
export { createLocalHarnessAdapter } from './adapters/runtime.ts'
export { createMcpContextServer, connectMcpStdioServer } from './adapters/mcp.ts'
export { runContextCli } from './adapters/cli.ts'
export * as MultiDevice from './context/multi-device/index.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /**
     * Bounded memory or knowledge evidence recalled by agentOS Context.
     * Readers preserve the evidence and its source metadata even when this
     * producer is not installed.
     * @persistenceAttribution
     */
    'agentos-context': {
      readonly kind: 'agentos-context'
      readonly form: 'recall'
    }
  }
}

/** Loader name retained for existing Desktop profiles and plugin upgrades. */
export const name = 'dsh-agentos-context'

/** Host services required before the memory plugin activates. */
export const inject = [
  'tools',
  'agents',
  'agentDefaultModel',
  'systemPrompt',
  'commands',
  'llm',
  'sessions',
  'credentials',
  'connection',
]

/** Runtime-validated plugin configuration accepted by the Loader. */
export interface Config {
  /** Legacy OpenContext service base URL. */
  baseUrl?: string
  /** Credential-store reference for legacy HTTP authorization. */
  authorizationRef?: string
  /** Fixed scope override; an empty value derives the active Workspace scope. */
  scopeId?: string
  /** General backend-operation deadline in milliseconds. */
  timeoutMs?: number
  /** Interactive recall request deadline in milliseconds. */
  requestTimeoutMs?: number
  /** Maximum UTF-8 evidence bytes appended to one model request. */
  maxBytes?: number
  /** Whether accepted human prompts are captured automatically. */
  capturePrompts: Volatile<boolean>
  /** Whether capture requests an immediate legacy-backend flush. */
  flushOnCapture?: boolean
  /** Maximum memory records selected for one automatic recall. */
  maxRecallItems?: number
  /** Approximate token ceiling for one automatic recall evidence block. */
  recallTokenBudget: Volatile<number>
  /** Maximum source characters considered for one evidence item excerpt. */
  recallItemMaxChars: Volatile<number>
  /** Whether completed turns produce automatic summary memories. */
  autoSummarize?: boolean
  /** Whether successful tool results may be captured as memory. */
  captureToolResults?: boolean
  /** Whether tool-result capture includes outcome metadata. */
  captureToolOutcomes?: boolean
  /** Whether insight tools are registered. */
  enableInsights?: boolean
  /** Whether knowledge tools and document routes are registered. */
  enableKnowledge?: boolean
  /** Optional legacy aliases for old sessions; disabled for the independent OSS product. */
  legacyToolAliases?: boolean
  /** Embedding implementation selected by the user. */
  embeddingProvider: Volatile<'auto' | 'local' | 'openai' | 'gateway' | 'off'>
  /** Company embedding gateway base URL. */
  embeddingBaseUrl?: string
  /** Local Transformers.js model identifier. */
  localEmbeddingModel: Volatile<string>
  /** Local model numeric weight format, for example int8 or fp32. */
  localEmbeddingDtype: Volatile<string>
  /** Optional local model cache directory. */
  localEmbeddingCacheDir: Volatile<string>
  /** Explicit consent to send selected text and credentials to remote HTTPS models. */
  allowRemoteModels: Volatile<boolean>
  /** Explicit consent to download the selected local model on first use. */
  allowModelDownloads: Volatile<boolean>
  /** Embedding model identifier sent to the configured gateway. */
  embeddingModel: Volatile<string>
  /** Credential-store reference used by embedding and distillation calls. */
  apiKeyEnv?: string
  /** Maximum texts sent in one embedding batch. */
  embeddingBatchSize?: number
  /** One embedding-request deadline in milliseconds. */
  embeddingTimeoutMs?: number
  /** Complete knowledge-indexing deadline in milliseconds. */
  knowledgeUploadTimeoutMs?: number
  /** Complete knowledge-search deadline in milliseconds. */
  knowledgeSearchTimeoutMs?: number
  /** Whether captured prompts are distilled before storage. */
  distillOnCapture: Volatile<boolean>
  /** Model route used for structured capture: host, gateway or automatic selection. */
  distillProvider: Volatile<'auto' | 'host' | 'gateway'>
  /** Optional host provider/model used only by answer/evaluate. */
  answerProvider?: string
  answerModel?: string
  /** Distillation model identifier; an empty value selects an available model. */
  distillModel: Volatile<string>
  /** Distillation gateway override; an empty value uses the embedding gateway. */
  distillBaseUrl?: string
  /** One distillation-request deadline in milliseconds. */
  distillTimeoutMs?: number
  /** Maximum output tokens requested for structured distillation. */
  distillMaxTokens?: number
  /** Whether semantic duplicate handling runs before a memory write. */
  dedupEnabled?: boolean
  /** Skip vector search for a very strong single-channel BM25 match. */
  semanticSkipIfStrongBm25?: boolean
  /** Optional per-session diversity caps; off by default to preserve ranking. */
  sessionDiversityEnabled?: boolean
  /** Similarity at or above which an incoming memory is skipped. */
  dedupSkipThreshold?: number
  /** Similarity at or above which an incoming memory becomes a revision candidate. */
  dedupReviseThreshold?: number
  /** Absolute agentOS Context sidecar path; an empty value uses the managed default. */
  contextDbPath?: string
  /** Whether source-backed ontology extraction and graph operations are enabled. */
  ontologyEnabled: Volatile<boolean>
  /** Whether automatic prompt recall is enabled. */
  recallEnabled: Volatile<boolean>
  /** Whether the working, episodic, semantic and procedural hierarchy is enabled. */
  memoryLayeringEnabled: Volatile<boolean>
  /** Whether repeated evidence can reinforce and promote memory layers. */
  autoConsolidate: Volatile<boolean>
  /** Whether background graph/observation consolidation is enabled. */
  consolidationEnabled: Volatile<boolean>
  /** Background consolidation interval in milliseconds. */
  consolidationIntervalMs?: number
  /** Maximum observations generated per scope per run. */
  consolidationMaxObservations: Volatile<number>
  /** Working-memory retention in hours. */
  workingMemoryHours: Volatile<number>
  /** Episodic-memory retention in days. */
  episodicMemoryDays: Volatile<number>
  /** Optional trusted user identity for a cross-Workspace user scope. */
  scopeUserId: Volatile<string>
  /** Optional trusted Agent identity for a cross-Workspace Agent scope. */
  scopeAgentId: Volatile<string>
  /** Optional trusted application identity for a cross-Workspace app scope. */
  scopeAppId: Volatile<string>
  /**
   * Opt-out of the identity-scope authorization introduced in 0.7.1. When true,
   * any user:/agent:/app: scope id the caller names is accepted (previous
   * behavior); workspace, run and global scopes are always available.
   */
  allowForeignScopeIds?: boolean
}

/** Schemastery validator used by Loader configuration and settings. */
export const Config = ConfigSchema

/**
 * Mount the memory, ontology, knowledge, command, tool, and RPC contributions.
 * @param ctx - Cordis context that owns every registered contribution.
 * @param config - Loader configuration validated by {@link Config}.
 * @returns a promise that settles after the Host capability is active.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  await applyPlugin(ctx, config)
}
