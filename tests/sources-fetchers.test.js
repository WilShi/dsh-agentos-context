import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvidenceStore } from '../src/context/evidence-store.ts';
import { FileFetcher, GitHubFetcher, RssFetcher, SourceRegistry, SourceStateStore, WebFetcher, openSourceDatabase } from '../src/context/sources/index.ts';

function fixture(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-sources-fetch-'));
  const db = openSourceDatabase(':memory:');
  let now = 1_000;
  const clock = () => now;
  const registry = new SourceRegistry({ database: db, now: clock });
  const evidence = new EvidenceStore({ database: db, registry, now: clock });
  const state = new SourceStateStore({ database: db });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, registry, evidence, state, now: clock, setNow: value => { now = value; }, ...options };
}
function response(status, content, headers = {}) {
  return new Response(status === 204 || status === 304 || status >= 300 && !content ? null : content, { status, headers });
}
function httpMock(routes, calls) {
  return async (url, init) => {
    calls.push({ url, headers: init.headers });
    const route = routes[url];
    if (route === undefined) return response(404);
    if (typeof route === 'function') return route(init);
    return route instanceof Response ? route.clone() : route;
  };
}

test('file fetcher honors exclusions and emits content-hash changes and deletions', async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.dir, 'note.md'), '# synthetic one');
  writeFileSync(path.join(f.dir, 'secret.txt'), 'must not be read');
  mkdirSync(path.join(f.dir, 'nested'));
  writeFileSync(path.join(f.dir, 'nested', 'data.json'), '{"ok":true}');
  const source = f.registry.register({ type: 'file', root: f.dir, scope: 'local:files', exclude: ['secret.txt'] });
  const fetcher = new FileFetcher({ registry: f.registry, stateStore: f.state, now: f.now });
  const first = await fetcher.fetch(source.id);
  assert.equal(first.items.length, 2);
  assert.ok(first.items.every(item => !item.name.includes('secret')));
  f.evidence.ingest(first);
  const second = await fetcher.fetch(source.id);
  assert.equal(second.items.length, 0);
  assert.equal(second.unchanged, 2);
  assert.equal(second.notModified, true);
  writeFileSync(path.join(f.dir, 'note.md'), '# synthetic two');
  rmSync(path.join(f.dir, 'nested', 'data.json'));
  const third = await fetcher.fetch(source.id);
  assert.equal(third.items.filter(item => !item.deleted).length, 1);
  assert.equal(third.items.filter(item => item.deleted).length, 1);
  f.evidence.ingest(third);
  assert.equal(f.evidence.query({ sourceId: source.id }).length, 2);
  assert.equal(f.evidence.query({ sourceId: source.id, includeTombstoned: true }).length, 3);
  assert.equal(f.evidence.latest({ sourceId: source.id, uri: third.items.find(item => !item.deleted).uri }).revision, 2);
  assert.equal(f.state.history(source.id).length, 3);
});
test('file fetcher rejects symlink escapes and resource limits before storing content', async t => {
  const f = fixture(t);
  const outside = mkdtempSync(path.join(os.tmpdir(), 'agentos-source-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(path.join(outside, 'private.txt'), 'synthetic outside');
  symlinkSync(outside, path.join(f.dir, 'escape'), 'dir');
  const source = f.registry.register({ type: 'file', root: f.dir, scope: 'local:files' });
  const fetcher = new FileFetcher({ registry: f.registry, stateStore: f.state });
  await assert.rejects(fetcher.fetch(source.id), error => error.code === 'PATH_FORBIDDEN');
  assert.equal(f.evidence.query({ sourceId: source.id, includeTombstoned: true }).length, 0);
  const limitedDir = mkdtempSync(path.join(os.tmpdir(), 'agentos-source-limit-'));
  t.after(() => rmSync(limitedDir, { recursive: true, force: true }));
  writeFileSync(path.join(limitedDir, 'large.txt'), 'too large');
  const limited = f.registry.register({ type: 'file', root: limitedDir, scope: 'local:files', limits: { maxBytes: 2 } });
  await assert.rejects(fetcher.fetch(limited.id), error => error.code === 'RESOURCE_LIMIT');
});

test('web fetcher sends conditional headers, stores revisions, and tombstones 410', async t => {
  const f = fixture(t);
  const calls = [];
  let version = 1;
  const routes = {
    'https://example.test/robots.txt': response(404),
    'https://example.test/doc': init => {
      if (init.headers['if-none-match'] === 'etag-v' + version) return response(304, null, { etag: 'etag-v' + version });
      return response(200, 'synthetic web v' + version, { etag: 'etag-v' + version, 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT', 'content-type': 'text/plain' });
    },
  };
  const source = f.registry.register({ type: 'web', url: 'https://example.test/doc', scope: 'local:web' });
  const fetcher = new WebFetcher({ registry: f.registry, stateStore: f.state, fetch: httpMock(routes, calls), now: f.now });
  const first = await fetcher.fetch(source.id);
  assert.equal(first.items.length, 1);
  f.evidence.ingest(first);
  const second = await fetcher.fetch(source.id);
  assert.equal(second.notModified, true);
  assert.equal(second.unchanged, 1);
  assert.equal(calls.filter(call => call.url.endsWith('/doc'))[1].headers['if-none-match'], 'etag-v1');
  assert.ok(calls.filter(call => call.url.endsWith('/doc'))[1].headers['if-modified-since']);
  version = 2;
  const changed = await fetcher.fetch(source.id);
  f.evidence.ingest(changed);
  assert.equal(f.evidence.query({ sourceId: source.id }).length, 2);
  routes['https://example.test/doc'] = response(410);
  const deleted = await fetcher.fetch(source.id);
  assert.equal(deleted.items[0].deleted, true);
  f.evidence.ingest(deleted);
  assert.equal(f.evidence.query({ sourceId: source.id }).length, 0);
  assert.equal(f.evidence.readBlob(changed.items[0].contentHash).content.toString(), 'synthetic web v2');
});

test('RSS mock parses only synthetic entries, deduplicates feed items, and rejects DTD', async t => {
  const f = fixture(t);
  const calls = [];
  const feed = item => '<?xml version="1.0"?><rss><channel><title>Synthetic</title><item><guid>https://items.test/' + item + '</guid><title>Item ' + item + '</title><description><![CDATA[<p>Description ' + item + '</p>]]></description><pubDate>Wed, 01 Jan 2025 00:00:00 GMT</pubDate></item></channel></rss>';
  const routes = { 'https://feed.test/robots.txt': response(404), 'https://feed.test/rss': response(200, feed('one'), { 'content-type': 'application/rss+xml', etag: 'feed-1' }) };
  const source = f.registry.register({ type: 'rss', url: 'https://feed.test/rss', scope: 'local:rss' });
  const fetcher = new RssFetcher({ registry: f.registry, stateStore: f.state, fetch: httpMock(routes, calls), now: f.now });
  const first = await fetcher.fetch(source.id);
  assert.equal(first.items.length, 1);
  assert.match(first.items[0].parsedText, /Description one/);
  assert.equal(first.items[0].validFrom, Date.parse('Wed, 01 Jan 2025 00:00:00 GMT'));
  f.evidence.ingest(first);
  const duplicate = await fetcher.fetch(source.id);
  assert.equal(duplicate.items.length, 0);
  routes['https://feed.test/rss'] = response(200, feed('two'), { 'content-type': 'application/rss+xml', etag: 'feed-2' });
  const changed = await fetcher.fetch(source.id);
  assert.equal(changed.items.length, 1);
  assert.match(changed.items[0].uri, /two$/);
  routes['https://feed.test/rss'] = response(200, '<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><item><title>&xxe;</title></item></channel></rss>', { 'content-type': 'application/rss+xml' });
  await assert.rejects(fetcher.fetch(source.id), error => error.code === 'MALICIOUS_XML');
});

test('GitHub mock is repository/path scoped and detects changed and removed files', async t => {
  const f = fixture(t);
  const calls = [];
  const root = 'https://api.github.com/repos/acme/project/contents/docs?ref=main';
  const detail = 'https://api.github.com/repos/acme/project/contents/docs/a.md?ref=main';
  const encoded = value => Buffer.from(value).toString('base64');
  const routes = {
    [root]: response(200, JSON.stringify([{ type: 'file', path: 'docs/a.md', url: detail }]), { 'content-type': 'application/json' }),
    [detail]: response(200, JSON.stringify({ type: 'file', path: 'docs/a.md', encoding: 'base64', content: encoded('# one'), sha: 'sha-one' }), { 'content-type': 'application/json' }),
  };
  const source = f.registry.register({ type: 'github', repo: 'acme/project', path: 'docs', ref: 'main', scope: 'local:github' });
  const fetcher = new GitHubFetcher({ registry: f.registry, stateStore: f.state, fetch: httpMock(routes, calls), now: f.now });
  const first = await fetcher.fetch(source.id);
  assert.equal(first.items[0].parsedText, '# one');
  f.evidence.ingest(first);
  const duplicate = await fetcher.fetch(source.id);
  assert.equal(duplicate.unchanged, 1);
  assert.equal(duplicate.items.length, 0);
  routes[detail] = response(200, JSON.stringify({ type: 'file', path: 'docs/a.md', encoding: 'base64', content: encoded('# two'), sha: 'sha-two' }), { 'content-type': 'application/json' });
  const changed = await fetcher.fetch(source.id);
  assert.equal(changed.items[0].parsedText, '# two');
  f.evidence.ingest(changed);
  assert.equal(f.evidence.query({ sourceId: source.id }).length, 2);
  routes[root] = response(200, '[]', { 'content-type': 'application/json' });
  const removed = await fetcher.fetch(source.id);
  assert.equal(removed.items[0].deleted, true);
  routes[root] = response(200, JSON.stringify([{ type: 'file', path: 'outside/private.md', url: detail }]), { 'content-type': 'application/json' });
  await assert.rejects(fetcher.fetch(source.id), error => error.code === 'PATH_FORBIDDEN');
  assert.ok(calls.every(call => new URL(call.url).pathname.startsWith('/repos/acme/project/')));
});
