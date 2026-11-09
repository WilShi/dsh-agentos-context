function safeUrl(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(host);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw Object.assign(new Error('Remote connectors require HTTPS'), { code: 'REMOTE_HTTP_REQUIRES_HTTPS' });
  url.username = ''; url.password = '';
  for (const key of [...url.searchParams.keys()]) if (/token|key|secret|password|auth/iu.test(key)) url.searchParams.delete(key);
  return url;
}

export function createHttpConnector({ fetcher = globalThis.fetch, allowedHosts = [], maxBytes = 1_000_000, timeoutMs = 10000 } = {}) {
  const allowed = new Set(allowedHosts.map(host => String(host).toLowerCase()));
  async function getText(value, options = {}) {
    const url = safeUrl(value);
    if (!allowed.has(url.hostname.toLowerCase())) throw Object.assign(new Error('Host is not allowlisted'), { code: 'HOST_NOT_ALLOWED' });
    if (typeof fetcher !== 'function') throw Object.assign(new Error('fetch is unavailable'), { code: 'FETCH_UNAVAILABLE' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Connector request timed out')), timeoutMs);
    const abort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) abort(); else options.signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetcher(url, { signal: controller.signal, headers: { accept: 'text/plain, text/markdown, application/json' } });
      if (!response.ok) throw Object.assign(new Error('Connector request failed'), { code: 'CONNECTOR_HTTP_' + response.status });
      const length = Number(response.headers.get('content-length') ?? 0);
      if (length > maxBytes) throw Object.assign(new Error('Response exceeds connector limits'), { code: 'CONNECTOR_LIMIT' });
      const content = await response.text();
      if (content.length > maxBytes) throw Object.assign(new Error('Response exceeds connector limits'), { code: 'CONNECTOR_LIMIT' });
      return { url: url.toString(), content, contentType: response.headers.get('content-type') ?? '' };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    }
  }
  return {
    getText,
    async capture({ url, backend, scopeId, ...options }) {
      const result = await getText(url, options);
      return backend.captureSource({ scopeId, content: result.content, sourceType: 'http', metadata: { url: result.url, contentType: result.contentType } });
    },
  };
}
