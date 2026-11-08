#!/usr/bin/env node
// Offline LoCoMo *retrieval* benchmark for agentOS context.
//
// Measures: with one memory per conversation session (content = that session's
// dialogue), does a ranker put the session containing the question's evidence
// turn into top-k? No LLM, no API key, repeatable.
//
// DO NOT compare these numbers with vendor LoCoMo/LongMemEval answer accuracy.
// Those are LLM-judge answer scores; this is session-level retrieval recall.
//
// Usage:
//   node scripts/verify-retrieval-benchmark.mjs
//   node scripts/verify-retrieval-benchmark.mjs --modes legacy,bm25-reference --limit 5
//   node scripts/verify-retrieval-benchmark.mjs --samples 0,1 --label smoke
//
// Adapter contract for src/context/retrieval.js (retrieval-quality module).
// The harness probes, in order:
//   createRetriever(memories, options) -> { search(query, limit) }
//   createRetrievalIndex(memories, options) -> { search(query, limit) }
//   search(query, memories, options) -> [{ id, score, rankScore? }]
//   rankMemories(query, memories, options) -> [{ id, score, rankScore? }]
// If the module is absent the improved mode is reported as unavailable, not failed.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildDataset, CATEGORY_NAMES } from './lib/locomo-dataset.mjs';
import { rankLegacy } from './lib/legacy-lexical.mjs';
import { createBm25Index } from './lib/bm25.mjs';
import { estimateTokens, hitAtK, reciprocalRank, summarize } from './lib/metrics.mjs';
import { formatPreparedContext } from '../src/prepared-context.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DATA_PATH = path.resolve(HERE, '../../research/benchmarks/data/locomo10.json');
export const DEFAULT_OUT_DIR = path.resolve(HERE, '../../research/benchmarks');
export const IMPROVED_MODULE_URL = new URL('../src/context/retrieval.js', import.meta.url);
export const K_LIST = [1, 3, 5, 10];

export function parseArgs(argv) {
  const options = {
    dataPath: DEFAULT_DATA_PATH,
    outDir: DEFAULT_OUT_DIR,
    modes: ['legacy', 'bm25-reference', 'improved'],
    limit: null,
    samples: null,
    k: 10,
    injectK: 5,
    label: 'full',
    diversity: undefined,
    legacyTailWeight: undefined,
    includeAdversarial: false,
    write: true,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => argv[++index];
    if (arg === '--data') options.dataPath = path.resolve(value());
    else if (arg === '--out') options.outDir = path.resolve(value());
    else if (arg === '--modes') options.modes = String(value()).split(',').map((item) => item.trim()).filter(Boolean);
    else if (arg === '--limit') options.limit = Number(value());
    else if (arg === '--samples') options.samples = String(value()).split(',').map(Number);
    else if (arg === '--k') options.k = Number(value());
    else if (arg === '--inject-k') options.injectK = Number(value());
    else if (arg === '--diversity') options.diversity = Number(value());
    else if (arg === '--legacy-tail-weight') options.legacyTailWeight = Number(value());
    else if (arg === '--label') options.label = String(value());
    else if (arg === '--include-adversarial') options.includeAdversarial = true;
    else if (arg === '--no-write') options.write = false;
    else if (arg === '--help' || arg === '-h') {
      console.log('node scripts/verify-retrieval-benchmark.mjs [--data path] [--out dir] [--modes legacy,bm25-reference,improved] [--limit n] [--samples 0,1] [--k 10] [--inject-k 5] [--label name] [--include-adversarial] [--no-write]');
      process.exit(0);
    } else throw new Error('Unknown argument: ' + arg);
  }
  return options;
}

export async function probeImprovedModule() {
  let module;
  try {
    module = await import(IMPROVED_MODULE_URL.href);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return { available: false, reason: 'src/context/retrieval.js not present yet (retrieval-quality WIP)' };
    return { available: false, reason: 'import failed: ' + (error?.message ?? String(error)) };
  }
  for (const kind of ['createRetriever', 'createRetrievalIndex', 'search', 'rankMemories']) {
    if (typeof module[kind] === 'function') return { available: true, kind, module };
  }
  return { available: false, reason: 'module exists but exports none of createRetriever/createRetrievalIndex/search/rankMemories' };
}

function improvedSearch(probe, memories, options = {}) {
  // Factory modes build their index once per conversation, matching the
  // production scope-level cache instead of charging every query a rebuild.
  const retriever = probe.kind === 'search' || probe.kind === 'rankMemories'
    ? null
    : probe.module[probe.kind](memories, { limit: 10, diversity: options.diversity, legacyTailWeight: options.legacyTailWeight, legacyTailQueryPattern: options.legacyTailQueryPattern });
  return (query, limit) => retriever
    ? retriever.search(query, limit)
    : probe.module[probe.kind](query, memories, { limit, diversity: options.diversity, legacyTailWeight: options.legacyTailWeight, legacyTailQueryPattern: options.legacyTailQueryPattern });
}

function normalizeRanked(rows, limit) {
  const list = Array.isArray(rows) ? rows : [];
  const normalized = [];
  for (const row of list) {
    if (!row) continue;
    const id = row.id ?? row.memoryId ?? row.memory?.id;
    if (typeof id !== 'string') continue;
    const score = Number.isFinite(row.rankScore) ? row.rankScore : (Number.isFinite(row.score) ? row.score : 0);
    normalized.push({ id, score });
  }
  normalized.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1));
  return normalized.slice(0, limit);
}

function memoriesOf(sample) {
  return sample.sessions.map((session) => ({
    id: session.sessionId,
    content: session.content,
    recordedAt: null,
    importance: 0.5,
    layer: 'semantic',
    metadata: { sessionNumber: session.sessionNumber, dateText: session.dateText },
  }));
}

function selectQuestions(questions, limit) {
  if (!Number.isInteger(limit) || limit <= 0) return questions;
  const perCategory = new Map();
  return questions.filter((question) => {
    const count = (perCategory.get(question.category) ?? 0) + 1;
    perCategory.set(question.category, count);
    return count <= limit;
  });
}

export function evaluateRanker(samples, options, searchFactory) {
  const records = [];
  const byCategory = new Map();
  for (const sample of samples) {
    const memories = memoriesOf(sample);
    const byId = new Map(memories.map((memory) => [memory.id, memory]));
    const sessionNumberById = new Map(sample.sessions.map((session) => [session.sessionId, session.sessionNumber]));
    const search = searchFactory(memories);
    if (!search) return { available: false, reason: (options.reason ?? 'ranker unavailable'), records: [] };
    for (const question of selectQuestions(sample.questions, options.limit)) {
      const started = performance.now();
      const ranked = normalizeRanked(search(question.question, options.k), options.k);
      const latencyMs = performance.now() - started;
      const rankedSessions = ranked.map((row) => sessionNumberById.get(row.id)).filter((value) => value !== undefined);
      const hit = {};
      for (const k of K_LIST) hit[k] = hitAtK(rankedSessions, question.goldSessions, k);
      const injectedTokens = ranked.slice(0, options.injectK)
        .map((row) => estimateTokens(byId.get(row.id)?.content ?? ''))
        .reduce((sum, value) => sum + value, 0);
      const prepared = formatPreparedContext(ranked.slice(0, options.injectK).map(row => byId.get(row.id)), {
        maxBytes: 8000, maxTokens: 1600, maxItemChars: 600, query: question.question,
      });
      const record = {
        sampleId: sample.sampleId,
        questionId: question.questionId,
        category: question.category,
        categoryName: question.categoryName,
        goldSessions: question.goldSessions,
        rankedTop: rankedSessions.slice(0, 10),
        hit,
        mrr: reciprocalRank(rankedSessions, question.goldSessions, 10),
        empty: ranked.length === 0,
        multiSession: question.multiSession,
        latencyMs,
        injectedTokens,
        budgetedTokens: prepared.contentTokens ?? 0,
        budgetedItems: prepared.items.length,
      };
      records.push(record);
      const bucket = byCategory.get(question.categoryName) ?? [];
      bucket.push(record);
      byCategory.set(question.categoryName, bucket);
    }
  }
  const byCategorySummary = {};
  for (const [categoryName, bucket] of [...byCategory.entries()].sort()) byCategorySummary[categoryName] = summarize(bucket, { kList: K_LIST });
  const overall = summarize(records, { kList: K_LIST });
  overall.perCategory = byCategorySummary;
  return { available: true, overall, byCategory: byCategorySummary, records };
}

export async function runBenchmark(rawDataset, options = {}) {
  const config = {
    modes: options.modes ?? ['legacy', 'bm25-reference', 'improved'],
    limit: options.limit ?? null,
    k: options.k ?? 10,
    injectK: options.injectK ?? 5,
    includeAdversarial: options.includeAdversarial === true,
    diversity: options.diversity,
    legacyTailWeight: options.legacyTailWeight,
    legacyTailQueryPattern: options.legacyTailQueryPattern,
  };
  const dataset = buildDataset(rawDataset, { includeAdversarial: config.includeAdversarial });
  const indexes = Array.isArray(options.samples) ? options.samples : dataset.samples.map((_, index) => index);
  const samples = indexes.map((index) => dataset.samples[index]).filter(Boolean);
  const modes = {};

  if (config.modes.includes('legacy')) {
    modes.legacy = {
      kind: 'legacy-lexical (mirror of src/context/service.js v0.8.2)',
      ...evaluateRanker(samples, config, (memories) => (query, limit) => rankLegacy(query, memories, limit)),
    };
  }
  if (config.modes.includes('bm25-reference')) {
    modes['bm25-reference'] = {
      kind: 'bm25 harness reference (not production)',
      ...evaluateRanker(samples, config, (memories) => {
        const index = createBm25Index(memories);
        return (query, limit) => index.search(query, limit);
      }),
    };
  }
  if (config.modes.includes('random-baseline')) {
    // Deterministic pseudo-random ranking: a floor that shows what "no signal"
    // looks like (expected R@10 roughly 10/numMemories) so 95% is interpretable.
    modes['random-baseline'] = {
      kind: 'deterministic random order (floor)',
      ...evaluateRanker(samples, config, (memories) => (query) => {
        const hash = (value) => {
          let h = 2166136261;
          for (let index = 0; index < value.length; index++) {
            h ^= value.charCodeAt(index);
            h = Math.imul(h, 16777619);
          }
          return h >>> 0;
        };
        return memories
          .map((memory) => ({ id: memory.id, score: hash(query + '|' + memory.id) / 4294967296 }))
          .sort((a, b) => b.score - a.score);
      }),
    };
  }
  if (config.modes.includes('improved')) {
    const probe = await probeImprovedModule();
    if (!probe.available) modes.improved = { available: false, reason: probe.reason };
    else modes.improved = { kind: 'src/context/retrieval.js via ' + probe.kind, ...evaluateRanker(samples, config, (memories) => improvedSearch(probe, memories, config)) };
  }

  return {
    config: {
      ...config,
      sampleIndexes: indexes,
      memoryCount: samples.reduce((sum, sample) => sum + sample.sessions.length, 0),
      questionCount: samples.reduce((sum, sample) => sum + sample.questions.length, 0),
      metric: 'session-level recall of evidence sessions (any-hit)',
      categoryNames: CATEGORY_NAMES,
    },
    modes,
  };
}

function formatPercent(value) {
  return (value * 100).toFixed(1) + '%';
}

function pad(value, width) {
  const text = String(value);
  return (text + ' '.repeat(width)).slice(0, width);
}

export function printSummary(result, options) {
  const lines = [];
  lines.push('');
  lines.push('LoCoMo session-recall benchmark - retrieval only, no LLM, no answers');
  lines.push('dataset : ' + result.dataset.path);
  lines.push('sha256  : ' + result.dataset.sha256);
  lines.push('memories: ' + result.config.memoryCount + ' sessions | questions: ' + result.config.questionCount + (options.limit ? ' (per-category limit ' + options.limit + ')' : ''));
  lines.push('');
  lines.push(pad('mode', 18) + pad('avail', 7) + pad('R@1', 8) + pad('R@3', 8) + pad('R@5', 8) + pad('R@10', 8) + pad('MRR@10', 8) + pad('miss@10', 8) + pad('zero', 8) + pad('p50ms', 8) + pad('p95ms', 8) + 'raw/budget tokens');
  for (const [name, mode] of Object.entries(result.modes)) {
    if (!mode.available) {
      lines.push(pad(name, 18) + pad('no', 7) + (mode.reason ?? 'unavailable'));
      continue;
    }
    const overall = mode.overall;
    lines.push(
      pad(name, 18) +
      pad('yes', 7) +
      pad(formatPercent(overall.recall.at1), 8) +
      pad(formatPercent(overall.recall.at3), 8) +
      pad(formatPercent(overall.recall.at5), 8) +
      pad(formatPercent(overall.recall.at10), 8) +
      pad(overall.mrrAt10.toFixed(3), 8) +
      pad(formatPercent(overall.missedAt10), 8) +
      pad(formatPercent(overall.zeroHitRate), 8) +
      pad(overall.latencyMs.p50.toFixed(2), 8) +
      pad(overall.latencyMs.p95.toFixed(2), 8) +
      overall.injectedTokens.mean.toFixed(0) + '/' + overall.budgetedTokens.mean.toFixed(0)
    );
  }
  lines.push('');
  lines.push('by category:');
  const available = Object.entries(result.modes).filter(([, mode]) => mode.available);
  const categories = available.length ? Object.keys(available[0][1].byCategory) : [];
  for (const category of categories) {
    const cells = available.map(([name, mode]) => name + ' R@10=' + formatPercent(mode.byCategory[category]?.recall.at10 ?? 0) + ' R@1=' + formatPercent(mode.byCategory[category]?.recall.at1 ?? 0));
    lines.push('  ' + pad(category, 14) + cells.join(' | ') + '  (n=' + (available[0][1].byCategory[category]?.questions ?? 0) + ')');
  }
  lines.push('');
  lines.push('NOTE: retrieval recall, NOT answer accuracy. Never compare to vendor LoCoMo scores.');
  console.log(lines.join('\n'));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const text = await readFile(options.dataPath, 'utf8');
  const raw = JSON.parse(text);
  const sha256 = createHash('sha256').update(text).digest('hex');
  const benchmark = await runBenchmark(raw, options);

  const result = {
    schemaVersion: 1,
    kind: 'locomo-session-recall-retrieval-benchmark',
    generatedAt: new Date().toISOString(),
    dataset: {
      name: 'snap-research/locomo locomo10.json',
      sourceUrl: 'https://github.com/snap-research/locomo/blob/main/data/locomo10.json',
      path: options.dataPath,
      sha256,
      upstreamCommit: 'main @ 2024-08-13T03:21:21Z (3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376, GitHub commits atom feed)',
      license: 'GitHub API license: NOASSERTION (repo ships no LICENSE file). Data kept locally for internal evaluation only; not redistributed.',
    },
    config: benchmark.config,
    modes: Object.fromEntries(Object.entries(benchmark.modes).map(([name, mode]) => [name, mode.available ? {
      available: true,
      kind: mode.kind,
      overall: mode.overall,
      byCategory: mode.byCategory,
    } : { available: false, reason: mode.reason }])),
    notes: [
      'Retrieval metric only: hit if any gold evidence session is in top-k. Not answer accuracy.',
      'One memory per conversation session; queries are raw LoCoMo questions.',
      'Search scoped per conversation (one index per sample), like a per-user memory scope.',
      'Latency is in-memory ranking only; excludes SQLite/host overhead.',
      'Token estimate is chars-based (CJK=1, other/4), not a real tokenizer.',
      'Category 5 (adversarial) excluded by default; use --include-adversarial.',
    ],
  };

  printSummary(result, options);

  if (options.write) {
    await mkdir(options.outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19);
    const target = path.join(options.outDir, 'locomo-retrieval-' + options.label + '-' + stamp + '.json');
    await writeFile(target, JSON.stringify(result, null, 2) + '\n', 'utf8');
    console.log('wrote ' + target);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}
