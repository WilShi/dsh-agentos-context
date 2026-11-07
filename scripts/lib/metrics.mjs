// Retrieval metrics for the LoCoMo session-recall benchmark.
// These are *retrieval* metrics (did the gold session appear in top-k), never
// answer accuracy. Do not compare them with vendor LoCoMo answer scores.

export function hitAtK(rankedSessions, goldSessions, k) {
  const top = rankedSessions.slice(0, k);
  return top.some((session) => goldSessions.includes(session)) ? 1 : 0;
}

export function reciprocalRank(rankedSessions, goldSessions, k = 10) {
  const top = rankedSessions.slice(0, k);
  for (let index = 0; index < top.length; index++) {
    if (goldSessions.includes(top[index])) return 1 / (index + 1);
  }
  return 0;
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

// Approximation, not a tokenizer: CJK characters count as one token each and
// the remaining characters as one token per four. Used only for relative
// "injected context" comparisons inside this benchmark.
export function estimateTokens(text) {
  const value = String(text ?? '');
  let cjk = 0;
  let other = 0;
  for (const char of value) {
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u.test(char)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}

export function mean(values) {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function summarize(records, options = {}) {
  const kList = options.kList ?? [1, 3, 5, 10];
  const empty = {
    questions: 0,
    recall: Object.fromEntries(kList.map((k) => ['at' + k, 0])),
    mrrAt10: 0,
    missedAt10: 0,
    zeroHitRate: 0,
    latencyMs: { p50: 0, p95: 0 },
    injectedTokens: { mean: 0, p95: 0 },
    budgetedTokens: { mean: 0, p95: 0 },
    multiSession: { questions: 0, recallAt10: 0 },
  };
  if (!records.length) return empty;
  const recall = {};
  for (const k of kList) recall['at' + k] = mean(records.map((record) => record.hit[k] ?? 0));
  const latencies = records.map((record) => record.latencyMs);
  const injected = records.map((record) => record.injectedTokens);
  const budgeted = records.map((record) => record.budgetedTokens ?? record.injectedTokens);
  const multi = records.filter((record) => record.multiSession);
  return {
    questions: records.length,
    recall,
    mrrAt10: mean(records.map((record) => record.mrr)),
    missedAt10: mean(records.map((record) => (record.hit[10] ? 0 : 1))),
    zeroHitRate: mean(records.map((record) => (record.empty ? 1 : 0))),
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    injectedTokens: { mean: mean(injected), p95: percentile(injected, 95) },
    budgetedTokens: { mean: mean(budgeted), p95: percentile(budgeted, 95) },
    multiSession: {
      questions: multi.length,
      recallAt10: multi.length ? mean(multi.map((record) => record.hit[10])) : 0,
    },
    missedByCategory: {},
  };
}
