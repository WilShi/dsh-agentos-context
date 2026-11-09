function assertBaseUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw Object.assign(new Error('SDK base URL must use HTTP or HTTPS'), { code: 'INVALID_BASE_URL' });
  if (url.username || url.password) throw Object.assign(new Error('Credentials must not be embedded in the URL'), { code: 'CREDENTIALS_IN_URL' });
  const host = url.hostname.toLowerCase();
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(host);
  if (url.protocol === 'http:' && !loopback) throw Object.assign(new Error('Remote SDK connections require HTTPS'), { code: 'REMOTE_HTTP_REQUIRES_HTTPS' });
  return url.toString().replace(/\/$/u, '');
}

export function createAgentOSMemoryClient(options = {}) {
  const baseUrl = options.baseUrl ? assertBaseUrl(options.baseUrl) : '';
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15000;
  const controllers = new Set();
  let closed = false;
  async function call(endpoint, input = {}, signal) {
    if (closed) throw Object.assign(new Error('SDK client is closed'), { code: 'SDK_CLOSED' });
    if (typeof options.transport === 'function') return options.transport(endpoint, input, signal);
    if (!baseUrl) throw Object.assign(new Error('baseUrl or transport is required'), { code: 'INVALID_BASE_URL' });
    if (typeof fetcher !== 'function') throw Object.assign(new Error('fetch is unavailable'), { code: 'FETCH_UNAVAILABLE' });
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('SDK request timed out')), timeoutMs);
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetcher(baseUrl + '/agentos-api/agentos-context/v1/' + endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.token ? { authorization: 'Bearer ' + options.token } : {}) },
        body: JSON.stringify(input), signal: controller.signal,
      });
      const payload = await response.json();
      if (!response.ok || payload?.ok === false) throw Object.assign(new Error(payload?.error?.message ?? 'SDK request failed'), { code: payload?.error?.code ?? 'SDK_HTTP_' + response.status });
      return payload?.value ?? payload;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controllers.delete(controller);
    }
  }
  return {
    call,
    saveMemory: (input, signal) => call('memory/save', input, signal),
    searchMemories: (input, signal) => call('memory/search', input, signal),
    getMemory: (input, signal) => call('memory', input, signal),
    reviewMemory: (input, signal) => call('memory/review', input, signal),
    consolidate: (input = {}, signal) => call('consolidation/run', input, signal),
    exportMemories: (input, signal) => call('memory/export', input, signal),
    importMemories: (input, signal) => call('memory/import', input, signal),
    metrics: (signal) => call('metrics', {}, signal),
    evaluateAnswer: (input, signal) => call('answer/evaluate', input, signal),
    health: (signal) => call('ops/health', {}, signal),
    backup: (input = {}, signal) => call('ops/backup', input, signal),
    async close() {
      closed = true;
      for (const controller of controllers) controller.abort(new Error('SDK client closed'));
      controllers.clear();
    },
  };
}
