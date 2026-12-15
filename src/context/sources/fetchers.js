import { open, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SourceError, buffer, excluded, fail, nowIso, publicUrl, sha256, sleep as defaultSleep } from './common.js';
import { SourceStateStore } from './state-store.js';
import { isCloudPlaceholder, isIncompleteFile, isOfflineVolumeError, isSensitiveRelativePath } from '../file-access-policy.ts';

function mimeFor(name) {
  const extension = path.extname(name).toLowerCase();
  return ({ '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml', '.rss': 'application/rss+xml', '.csv': 'text/csv', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' })[extension] ?? 'application/octet-stream';
}
function responseHeader(response, name) {
  if (typeof response?.get === 'function') return response.get(name);
  if (typeof response?.headers?.get === 'function') return response.headers.get(name);
  const key = Object.keys(response.headers ?? {}).find(header => header.toLowerCase() === name.toLowerCase());
  return key ? response.headers[key] : null;
}
function decodeEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (_, entity) => {
    if (entity[0] !== '#') return named[entity.toLowerCase()] ?? '';
    const radix = entity[1]?.toLowerCase() === 'x' ? 16 : 10;
    const number = Number.parseInt(entity.slice(radix === 16 ? 2 : 1), radix);
    return Number.isSafeInteger(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : '';
  });
}
export function textFromHtml(html) {
  return decodeEntities(String(html).replace(/<(?:script|style|noscript|template)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|template)>/giu, ' ').replace(/<!--[\s\S]*?-->/gu, ' ').replace(/<[^>]+>/gu, ' ')).replace(/\s+/gu, ' ').trim();
}
function xmlTag(xml, name) {
  const match = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + name + '>', 'iu').exec(xml);
  if (!match) return '';
  return decodeEntities(match[1].replace(/^\s*<!\[CDATA\[/u, '').replace(/\]\]>\s*$/u, '').replace(/<[^>]+>/gu, ' ')).replace(/\s+/gu, ' ').trim();
}
export function parseRss(xml, maxItems = 1000) {
  const source = String(xml);
  if (/<!\s*(?:DOCTYPE|ENTITY)/iu.test(source)) fail('MALICIOUS_XML', 'DTD and entity declarations are not accepted in feeds.');
  const entries = [...source.matchAll(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/giu), ...source.matchAll(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/giu)];
  if (!entries.length && !/<(?:rss|feed|channel)(?:\s|>)/iu.test(source)) fail('INVALID_FEED', 'The response is not an RSS or Atom feed.');
  if (entries.length > maxItems) fail('RESOURCE_LIMIT', 'The feed exceeds the item limit.');
  return entries.map((match, index) => {
    const raw = match[0];
    const title = xmlTag(raw, 'title');
    const description = xmlTag(raw, 'description') || xmlTag(raw, 'summary') || xmlTag(raw, 'content');
    let link = xmlTag(raw, 'link') || xmlTag(raw, 'guid');
    if (!link) {
      const href = /<link(?:\s[^>]*)?\shref=["']([^"']+)["']/iu.exec(raw);
      link = decodeEntities(href?.[1] ?? '');
    }
    const published = xmlTag(raw, 'pubdate') || xmlTag(raw, 'published') || xmlTag(raw, 'updated') || xmlTag(raw, 'date');
    const validAt = published ? Date.parse(published) : NaN;
    return { uri: link || 'feed-item:' + sha256(raw), title, parsedText: [title, description].filter(Boolean).join('\n'), raw, validFrom: Number.isFinite(validAt) && validAt >= 0 ? validAt : null, index };
  });
}
export function robotsRules(text, userAgent = 'agentos-context') {
  const groups = [];
  let current = null;
  for (const original of String(text).split(/\r?\n/u).slice(0, 10_000)) {
    const line = original.replace(/#.*$/u, '').trim();
    if (!line) continue;
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === 'user-agent') {
      if (!current || current.rules.length) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
    } else if (current && (key === 'allow' || key === 'disallow')) current.rules.push({ allow: key === 'allow', path: value });
  }
  const selected = groups.filter(group => group.agents.some(agent => agent !== '*' && userAgent.toLowerCase().includes(agent)));
  const wildcard = groups.filter(group => group.agents.includes('*'));
  return (selected.length ? selected : wildcard).flatMap(group => group.rules);
}
export function allowedByRobots(text, target, userAgent) {
  const pathname = new URL(target).pathname + new URL(target).search;
  let best = null;
  for (const rule of robotsRules(text, userAgent)) {
    if (!rule.path) { if (!rule.allow) continue; }
    if (!pathname.startsWith(rule.path)) continue;
    if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) best = rule;
  }
  return best ? best.allow : true;
}

class CircuitBreaker {
  constructor(now) { this.now = now; this.states = new Map(); }
  before(key, limits) {
    const state = this.states.get(key);
    if (state?.openedUntil > this.now()) throw new SourceError('CIRCUIT_OPEN', 'The source circuit breaker is open.', { retryable: true, retryAfterMs: state.openedUntil - this.now() });
  }
  success(key) { this.states.delete(key); }
  failure(key, limits) {
    const state = this.states.get(key) ?? { failures: 0, openedUntil: 0 };
    state.failures++;
    if (state.failures >= limits.circuitFailures) state.openedUntil = this.now() + limits.circuitCooldownMs;
    this.states.set(key, state);
  }
  status(key) { return { ...(this.states.get(key) ?? { failures: 0, openedUntil: 0 }) }; }
}

async function readAuthorizedFile(registry, sourceId, authorized, info) {
  let handle;
  try {
    handle = await open(authorized.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size || opened.mtimeMs !== info.mtimeMs) throw new SourceError('SOURCE_CHANGED_DURING_READ', 'The file changed before it could be read.', { retryable: true });
    const content = await handle.readFile();
    const after = await handle.stat();
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new SourceError('SOURCE_CHANGED_DURING_READ', 'The file changed while it was being read.', { retryable: true });
    const canonical = registry.assertPath(sourceId, authorized.path).path;
    if (canonical !== authorized.path) throw new SourceError('SOURCE_CHANGED_DURING_READ', 'The authorized path changed while it was being read.', { retryable: true });
    return content;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    if (['ELOOP', 'ENOENT', 'ESTALE'].includes(error?.code)) throw new SourceError('SOURCE_CHANGED_DURING_READ', 'The file changed before it could be read safely.', { retryable: true });
    throw error;
  } finally { if (handle) await handle.close().catch(() => {}); }
}

export class BaseSourceFetcher {
  constructor(options = {}) {
    if (!options.registry) fail('REGISTRY_REQUIRED', 'A SourceRegistry is required.');
    this.registry = options.registry;
    this.stateStore = options.stateStore ?? new SourceStateStore({ database: options.database });
    this.stateContext = new AsyncLocalStorage();
    const store = this.stateStore;
    this.state = new Proxy(store, {
      get: (target, property) => {
        if (property === 'success') return (...args) => {
          const context = this.stateContext.getStore();
          if (!context) return target.success(...args);
          context.changes.push(args);
          return target.get(args[0], args[1]);
        };
        if (property === 'recordRun') return run => {
          const context = this.stateContext.getStore();
          if (!context) return target.recordRun(run);
          context.runRecord = run;
          return undefined;
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }
  time() { return this.now(); }
  async fetch(sourceId, options = {}) {
    const startedAt = this.time();
    const source = this.registry.assertActive(sourceId, options.scope);
    return this.stateContext.run({ changes: [], runRecord: null }, () => this.registry.run(sourceId, async active => {
      try {
        const result = await this._fetch(active, options);
        const finishedAt = this.time();
        const complete = { ...result, sourceId, scope: active.scope, sourceType: active.type, fetchedAt: nowIso(finishedAt), fetchedAtMs: finishedAt, items: result.items ?? [], unchanged: result.unchanged ?? 0 };
        this.state.recordRun({ sourceId, startedAt, finishedAt, outcome: 'success', itemCount: complete.items.length, details: { unchanged: complete.unchanged, notModified: complete.notModified === true } });
        const context = this.stateContext.getStore();
        if (!options.scheduler) {
          for (const [stateSourceId, uri, state, at] of context?.changes ?? []) this.stateStore.success(stateSourceId, uri, state, at);
          if (context?.runRecord) this.stateStore.recordRun(context.runRecord);
          return complete;
        }
        return { ...complete, stateChanges: context?.changes ?? [], runRecord: context?.runRecord ?? null };
      } catch (error) {
        const finishedAt = this.time();
        this.state.failure(sourceId, source.config.root ?? source.config.url ?? source.config.repo, finishedAt, { code: error.code ?? 'FETCH_FAILED' });
        this.stateStore.recordRun({ sourceId, startedAt, finishedAt, outcome: 'error', itemCount: 0, errorCode: String(error.code ?? 'FETCH_FAILED').slice(0, 128), details: { retryable: error.retryable === true } });
        throw error;
      }
    }, { signal: options.signal, scope: options.scope }));
  }
}

export class FileFetcher extends BaseSourceFetcher {
  async _fetch(source, options) {
    const items = [];
    const seen = new Set();
    const visitedDirectories = new Set();
    let totalBytes = 0;
    let unchanged = 0;
    let deferred = 0;
    const walk = async directory => {
      const canonicalDirectory = this.registry.assertPath(source.id, directory).path;
      if (visitedDirectories.has(canonicalDirectory)) return;
      visitedDirectories.add(canonicalDirectory);
      const entries = await readdir(canonicalDirectory, { withFileTypes: true });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (options.signal?.aborted) throw new SourceError('CANCELLED', 'The file collection was cancelled.');
        const candidate = path.join(canonicalDirectory, entry.name);
        const relative = path.relative(source.config.root, candidate).split(path.sep).join('/');
        if (excluded(relative, source.exclude)) continue;
        if (source.config.includeSensitive !== true && isSensitiveRelativePath(relative)) continue;
        if (isIncompleteFile(relative)) continue;
        let authorized, info;
        try {
          authorized = this.registry.assertPath(source.id, candidate);
          info = await stat(authorized.path);
        } catch (error) {
          if (error.code === 'SOURCE_NOT_FOUND') continue;
          throw error;
        }
        if (isCloudPlaceholder(authorized.path, info)) {
          deferred++;
          seen.add(pathToFileURL(authorized.path).href);
          continue;
        }
        if (info.isDirectory()) { await walk(authorized.path); continue; }
        if (!info.isFile()) continue;
        if (seen.size >= source.limits.maxFiles) throw new SourceError('RESOURCE_LIMIT', 'The file source exceeds maxFiles.');
        if (info.size > source.limits.maxBytes || totalBytes + info.size > source.limits.maxTotalBytes) throw new SourceError('RESOURCE_LIMIT', 'The file source exceeds its byte limit.');
        const content = await readAuthorizedFile(this.registry, source.id, authorized, info);
        totalBytes += content.length;
        const uri = pathToFileURL(authorized.path).href;
        seen.add(uri);
        const hash = sha256(content);
        const previous = this.state.get(source.id, uri);
        const at = this.time();
        if (previous?.contentHash === hash && previous.metadata?.deleted !== true) {
          unchanged++;
          this.state.success(source.id, uri, { size: content.length }, at);
          continue;
        }
        const mimeType = mimeFor(authorized.path);
        items.push({ uri, name: authorized.relativePath, raw: content, mimeType, parsedText: mimeType.startsWith('text/') || ['application/json', 'application/xml'].includes(mimeType) ? content.toString('utf8') : null, contentHash: hash, etag: null, lastModified: info.mtime.toISOString(), validFrom: info.mtimeMs >= 0 ? Math.floor(info.mtimeMs) : null, metadata: { size: content.length, modifiedAt: info.mtime.toISOString(), relativePath: authorized.relativePath } });
        this.state.success(source.id, uri, { contentHash: hash, size: content.length, lastModified: info.mtime.toISOString(), metadata: { deleted: false } }, at);
      }
    };
    try { await walk(source.config.root); }
    catch (error) {
      if (isOfflineVolumeError(error)) throw new SourceError('SOURCE_OFFLINE', 'The authorized file volume is offline.', { retryable: true });
      throw error;
    }
    for (const previous of this.state.list(source.id)) {
      if (!previous.uri.startsWith('file:') || seen.has(previous.uri) || previous.metadata?.deleted === true) continue;
      items.push({ uri: previous.uri, deleted: true, reason: 'file removed from authorized directory' });
      this.state.success(source.id, previous.uri, { metadata: { ...previous.metadata, deleted: true } }, this.time());
    }
    return { items, unchanged, deferred, notModified: items.length === 0 && deferred === 0 };
  }
}

export class HttpFetcher extends BaseSourceFetcher {
  constructor(options = {}) {
    super(options);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') fail('FETCH_UNAVAILABLE', 'An HTTP fetch implementation is required.');
    this.circuit = options.circuitBreaker ?? new CircuitBreaker(this.now);
    this.robotsCache = new Map();
  }
  async request(source, target, options = {}) {
    const operation = options.operation ?? 'resource';
    let current = this.registry.assertUrl(source.id, target, operation).url;
    const maxRedirects = 3;
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      const circuitKey = source.id + '|' + current.origin;
      this.circuit.before(circuitKey, source.limits);
      let lastError;
      let redirected = false;
      for (let attempt = 0; attempt < source.limits.maxAttempts; attempt++) {
        if (options.signal?.aborted) throw new SourceError('CANCELLED', 'The HTTP collection was cancelled.');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('timeout')), source.limits.timeoutMs);
        const aborted = () => controller.abort(options.signal.reason);
        options.signal?.addEventListener('abort', aborted, { once: true });
        try {
          const headers = { 'user-agent': 'agentos-context/1 source-evidence', accept: options.accept ?? '*/*', ...(options.headers ?? {}) };
          for (const name of Object.keys(headers)) if (/^(?:authorization|cookie|proxy-authorization)$/iu.test(name)) fail('CREDENTIALS_FORBIDDEN', 'Credential headers are not accepted.');
          if (options.conditional) {
            const previous = this.state.get(source.id, options.conditional);
            if (previous?.etag) headers['if-none-match'] = previous.etag;
            if (previous?.lastModified) headers['if-modified-since'] = previous.lastModified;
          }
          const response = await this.fetchImpl(current.href, { method: 'GET', headers, redirect: 'manual', signal: controller.signal });
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            if (!options.allowRedirects) throw new SourceError('REDIRECT_FORBIDDEN', 'Redirects require explicit same-origin authorization.');
            const location = responseHeader(response, 'location');
            if (!location) throw new SourceError('INVALID_REDIRECT', 'The redirect has no location.');
            current = this.registry.assertUrl(source.id, new URL(location, current).href, 'redirect').url;
            redirected = true;
            break;
          }
          if (response.status === 304 || options.allowStatuses?.includes(response.status)) return { status: response.status, headers: response.headers, content: Buffer.alloc(0), url: current.href };
          if (response.status < 200 || response.status >= 300) {
            const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
            const retryAfter = Number(responseHeader(response, 'retry-after'));
            throw new SourceError('HTTP_STATUS', 'The source returned HTTP ' + response.status + '.', { status: response.status, retryable, retryAfterMs: Number.isFinite(retryAfter) ? Math.min(60_000, Math.max(0, retryAfter * 1000)) : undefined });
          }
          const length = Number(responseHeader(response, 'content-length'));
          const limit = Math.min(options.maxBytes ?? source.limits.maxBytes, source.limits.maxBytes);
          if (Number.isFinite(length) && length > limit) throw new SourceError('RESOURCE_LIMIT', 'The HTTP response exceeds maxBytes.');
          let content;
          if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body) {
              size += chunk.byteLength ?? chunk.length;
              if (size > limit) throw new SourceError('RESOURCE_LIMIT', 'The streamed HTTP response exceeds maxBytes.');
              chunks.push(Buffer.from(chunk));
            }
            content = Buffer.concat(chunks, size);
          } else {
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length > limit) throw new SourceError('RESOURCE_LIMIT', 'The HTTP response exceeds maxBytes.');
            content = bytes;
          }
          this.circuit.success(circuitKey);
          return { status: response.status, headers: response.headers, content, url: current.href, mediaType: responseHeader(response, 'content-type')?.split(';')[0]?.toLowerCase() || 'application/octet-stream' };
        } catch (error) {
          if (error instanceof SourceError && error.code === 'REDIRECT_FORBIDDEN') throw error;
          if (error.code === 'RESOURCE_LIMIT' || error.code === 'URL_FORBIDDEN' || error.code === 'PATH_FORBIDDEN' || error.code === 'CREDENTIALS_FORBIDDEN') throw error;
          const normalized = error instanceof SourceError ? error : new SourceError(controller.signal.aborted ? 'HTTP_TIMEOUT' : 'NETWORK_ERROR', 'The source request failed.', { retryable: true });
          lastError = normalized;
          if (!normalized.retryable || attempt + 1 >= source.limits.maxAttempts) break;
          const delay = normalized.retryAfterMs ?? Math.min(10_000, source.limits.retryBaseMs * (2 ** attempt));
          await this.sleep(delay, options.signal);
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', aborted);
        }
      }
      if (lastError && !redirected) {
        this.circuit.failure(circuitKey, source.limits);
        throw lastError;
      }
      // The loop reaches this point only after a redirect was accepted.
      if (redirects >= maxRedirects) throw new SourceError('TOO_MANY_REDIRECTS', 'The source exceeded the redirect limit.');
      continue;
    }
    throw new SourceError('HTTP_STATUS', 'The source request did not complete.');
  }
  async robotsAllowed(source, target, signal) {
    if (!['web', 'rss'].includes(source.type)) return true;
    const origin = new URL(target).origin;
    const key = source.id + '|' + origin;
    if (this.robotsCache.has(key)) {
      const cached = this.robotsCache.get(key);
      if (cached.expiresAt > this.time()) return allowedByRobots(cached.text, target);
    }
    const response = await this.request(source, origin + '/robots.txt', { operation: 'robots', allowStatuses: [401, 403, 404], maxBytes: 65_536, signal });
    if (response.status === 401 || response.status === 403) return false;
    const text = response.status === 404 ? '' : response.content.toString('utf8');
    this.robotsCache.set(key, { text, expiresAt: this.time() + 300_000 });
    return allowedByRobots(text, target);
  }
  async document(source, url, options = {}) {
    if (options.robots !== false && !(await this.robotsAllowed(source, url, options.signal))) throw new SourceError('ROBOTS_FORBIDDEN', 'robots.txt does not authorize this collection.');
    return this.request(source, url, { ...options, conditional: options.conditionalUri });
  }
}


export class WebFetcher extends HttpFetcher {
  async _fetch(source, options) {
    const uri = source.config.url;
    const previous = this.state.get(source.id, uri);
    let response;
    try {
      response = await this.document(source, uri, { conditionalUri: uri, allowRedirects: source.config.allowSameOriginRedirects === true, signal: options.signal });
    } catch (error) {
      if (![404, 410].includes(error.status)) throw error;
      if (!previous || previous.metadata?.deleted === true) return { items: [], notModified: true };
      this.state.success(source.id, uri, { metadata: { ...previous.metadata, deleted: true } }, this.time());
      return { items: [{ uri, deleted: true, reason: 'web resource returned ' + error.status }] };
    }
    const at = this.time();
    if (response.status === 304) {
      this.state.success(source.id, uri, {}, at);
      return { items: [], unchanged: 1, notModified: true };
    }
    const hash = sha256(response.content);
    const etag = responseHeader(response.headers, 'etag');
    const lastModified = responseHeader(response.headers, 'last-modified');
    if (previous?.contentHash === hash && previous.metadata?.deleted !== true) {
      this.state.success(source.id, uri, { etag, lastModified, size: response.content.length }, at);
      return { items: [], unchanged: 1, notModified: true };
    }
    const mediaType = response.mediaType;
    if (!/^(?:text\/|application\/(?:json|xml|xhtml\+xml|rss\+xml|atom\+xml)|image\/)/u.test(mediaType)) throw new SourceError('UNSUPPORTED_CONTENT', 'The web response media type is unsupported.');
    this.state.success(source.id, uri, { contentHash: hash, etag, lastModified, size: response.content.length, metadata: { deleted: false } }, at);
    const text = /^(?:text\/|application\/(?:json|xml|xhtml\+xml))/u.test(mediaType) ? response.content.toString('utf8') : null;
    return { items: [{ uri, name: new URL(uri).pathname.split('/').at(-1) || 'index', raw: response.content, mimeType: mediaType, parsedText: mediaType === 'text/html' || mediaType === 'application/xhtml+xml' ? textFromHtml(text) : text, contentHash: hash, etag, lastModified, metadata: { finalUrl: response.url, status: response.status, mediaType } }] };
  }
}

export class RssFetcher extends HttpFetcher {
  async _fetch(source, options) {
    const feedUri = source.config.url;
    const previousFeed = this.state.get(source.id, feedUri);
    const response = await this.document(source, feedUri, { conditionalUri: feedUri, allowRedirects: source.config.allowSameOriginRedirects === true, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml', signal: options.signal });
    const at = this.time();
    if (response.status === 304) {
      this.state.success(source.id, feedUri, {}, at);
      return { items: [], unchanged: 1, notModified: true };
    }
    const feedHash = sha256(response.content);
    const etag = responseHeader(response.headers, 'etag');
    const lastModified = responseHeader(response.headers, 'last-modified');
    if (previousFeed?.contentHash === feedHash) {
      this.state.success(source.id, feedUri, { etag, lastModified }, at);
      return { items: [], unchanged: 1, notModified: true };
    }
    const entries = parseRss(response.content.toString('utf8'), source.limits.maxFiles);
    this.state.success(source.id, feedUri, { contentHash: feedHash, etag, lastModified, size: response.content.length }, at);
    const items = [];
    let unchanged = 0;
    for (const entry of entries) {
      const hash = sha256(entry.raw);
      const previous = this.state.get(source.id, entry.uri);
      if (previous?.contentHash === hash) { unchanged++; this.state.success(source.id, entry.uri, {}, at); continue; }
      this.state.success(source.id, entry.uri, { contentHash: hash, size: Buffer.byteLength(entry.raw) }, at);
      items.push({ uri: entry.uri, name: entry.title || 'feed-item-' + entry.index, raw: Buffer.from(entry.raw), mimeType: 'application/xml', parsedText: entry.parsedText, contentHash: hash, validFrom: entry.validFrom, metadata: { title: entry.title, feed: feedUri, feedHash } });
    }
    return { items, unchanged, notModified: items.length === 0 };
  }
}

export class GitHubFetcher extends HttpFetcher {
  apiUrl(source, repoPath) {
    const encoded = repoPath ? repoPath.split('/').map(encodeURIComponent).join('/') : '';
    const url = new URL(source.config.apiBaseUrl + '/repos/' + source.config.repo + '/contents/' + encoded);
    url.searchParams.set('ref', source.config.ref);
    return url.href;
  }
  async json(source, url, signal) {
    const response = await this.request(source, url, { accept: 'application/vnd.github+json', signal, maxBytes: source.limits.maxTotalBytes });
    try {
      const parsed = JSON.parse(response.content.toString('utf8'));
      if (!parsed || typeof parsed !== 'object') fail('INVALID_GITHUB_RESPONSE', 'GitHub returned an invalid JSON value.');
      return parsed;
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError('INVALID_GITHUB_RESPONSE', 'GitHub returned malformed JSON.');
    }
  }
  async _fetch(source, options) {
    const files = [];
    const walk = async repoPath => {
      const payload = await this.json(source, this.apiUrl(source, repoPath), options.signal);
      if (Array.isArray(payload)) {
        for (const entry of payload) {
          if (files.length >= source.limits.maxFiles) throw new SourceError('RESOURCE_LIMIT', 'The GitHub source exceeds maxFiles.');
          if (!entry || typeof entry.path !== 'string' || entry.path.split('/').some(part => part === '..')) throw new SourceError('INVALID_GITHUB_RESPONSE', 'GitHub returned an unsafe path.');
          if (source.config.path && entry.path !== source.config.path && !entry.path.startsWith(source.config.path + '/')) throw new SourceError('PATH_FORBIDDEN', 'GitHub returned a path outside the authorized root.');
          if (excluded(entry.path, source.exclude)) continue;
          if (entry.type === 'dir') await walk(entry.path);
          else if (entry.type === 'file') {
            const detail = entry.content ? entry : await this.json(source, this.registry.assertUrl(source.id, entry.url).url.href, options.signal);
            files.push(detail);
          } else if (entry.type === 'symlink' || entry.type === 'submodule') throw new SourceError('UNSUPPORTED_GITHUB_OBJECT', 'Symlinks and submodules are not collected.');
          else throw new SourceError('INVALID_GITHUB_RESPONSE', 'GitHub returned an unsupported object type.');
        }
      } else if (payload.type === 'file') files.push(payload);
      else throw new SourceError('INVALID_GITHUB_RESPONSE', 'The authorized GitHub path is not a file or directory.');
    };
    await walk(source.config.path);
    const items = [];
    const seen = new Set();
    let unchanged = 0;
    let totalBytes = 0;
    for (const file of files) {
      if (typeof file.path !== 'string' || typeof file.content !== 'string' || file.encoding !== 'base64' || !/^[a-zA-Z0-9+/=\s]*$/u.test(file.content)) throw new SourceError('INVALID_GITHUB_RESPONSE', 'GitHub returned invalid file content.');
      if (source.config.path && file.path !== source.config.path && !file.path.startsWith(source.config.path + '/')) throw new SourceError('PATH_FORBIDDEN', 'GitHub returned an unauthorized file.');
      const content = Buffer.from(file.content.replace(/\s/gu, ''), 'base64');
      if (content.length > source.limits.maxBytes || totalBytes + content.length > source.limits.maxTotalBytes) throw new SourceError('RESOURCE_LIMIT', 'The GitHub content exceeds its byte limit.');
      totalBytes += content.length;
      const uri = 'github://' + source.config.repo + '/' + file.path;
      seen.add(uri);
      const hash = sha256(content);
      const previous = this.state.get(source.id, uri);
      const at = this.time();
      if (previous?.contentHash === hash && previous.metadata?.deleted !== true) { unchanged++; this.state.success(source.id, uri, { etag: file.sha ?? null }, at); continue; }
      const mimeType = mimeFor(file.path);
      items.push({ uri, name: file.path, raw: content, mimeType, parsedText: mimeType.startsWith('text/') || mimeType === 'application/json' ? content.toString('utf8') : null, contentHash: hash, etag: file.sha ?? null, lastModified: null, metadata: { repo: source.config.repo, path: file.path, ref: source.config.ref, sha: file.sha ?? null, size: content.length } });
      this.state.success(source.id, uri, { contentHash: hash, etag: file.sha ?? null, size: content.length, metadata: { deleted: false } }, at);
    }
    for (const previous of this.state.list(source.id)) {
      if (!previous.uri.startsWith('github://') || seen.has(previous.uri) || previous.metadata?.deleted === true) continue;
      items.push({ uri: previous.uri, deleted: true, reason: 'file removed from GitHub source tree' });
      this.state.success(source.id, previous.uri, { metadata: { ...previous.metadata, deleted: true } }, this.time());
    }
    return { items, unchanged, notModified: items.length === 0 };
  }
}

export class SourceFetcherHub {
  constructor(options = {}) {
    this.registry = options.registry;
    this.evidenceStore = options.evidenceStore;
    this.stateStore = options.stateStore ?? this.fetchers?.file?.stateStore ?? null;
    this.scheduler = options.scheduler ?? null;
    this.fetchers = {
      file: options.fileFetcher ?? new FileFetcher(options),
      web: options.webFetcher ?? new WebFetcher(options),
      rss: options.rssFetcher ?? new RssFetcher(options),
      github: options.githubFetcher ?? new GitHubFetcher(options),
    };
  }
  fetcher(sourceId) {
    const source = this.registry.require(sourceId);
    const fetcher = this.fetchers[source.type];
    if (!fetcher) fail('UNSUPPORTED_SOURCE', 'No fetcher supports this source.');
    return fetcher;
  }
  fetch(sourceId, options) { return this.fetcher(sourceId).fetch(sourceId, options); }
  async ingest(sourceId, options = {}) {
    if (!this.evidenceStore) fail('EVIDENCE_STORE_REQUIRED', 'An EvidenceStore is required for ingestion.');
    if (this.scheduler) return this.scheduler.ingest(sourceId, options);
    const result = await this.fetch(sourceId, { ...options, scheduler: { publicIngest: true } });
    return this.evidenceStore.db.transaction(() => {
      const evidence = this.evidenceStore.ingest(result);
      if (this.stateStore) {
        for (const [stateSourceId, uri, state, at] of result.stateChanges ?? []) this.stateStore.success(stateSourceId, uri, state, at);
        if (result.runRecord) this.stateStore.recordRun(result.runRecord);
      }
      return { fetch: result, evidence };
    });
  }
}
