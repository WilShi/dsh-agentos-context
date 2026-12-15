import assert from 'node:assert/strict'
import { readFile, access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const required = {
  'USER-GUIDE.md': ['安装', '配对', '授权', '撤销', '备份', '恢复', '卸载', 'SafeStopped'],
  'DEVELOPER-GUIDE.md': ['npm ci', 'verify:release', 'LocalRelease', 'DistributionRelease', 'RSI'],
  'SECURITY-MODEL.md': ['owner', 'scope', 'RoutePolicy', 'E2EE', 'RevocationFeed', 'N/N-1'],
  'MODEL-OPERATIONS.md': ['Qwen4-Max', 'EvaluationGrant', 'RoutePolicy', 'grounded'],
  'OPERATIONS-RUNBOOK.md': ['Paused', 'SafeStopped', 'ops/health', '恢复', 'schedule'],
}
const docs = [...Object.keys(required), 'PERSONAL-CONTEXT-V2.md', 'HARNESS.md', 'LIFECYCLE.md', 'CONTENT-TRUST.md', 'STORAGE-POLICY.md', 'DOCUMENT-SANDBOX.md', 'REVOCATION-FEED.md', 'HIDDEN-EVALUATION.md', 'BENCHMARKING.md', 'CONSOLE-E2E.md']
const secretPatterns = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/u, /\bsk-[A-Za-z0-9]{16,}\b/u, /\bBearer\s+[A-Za-z0-9._-]{20,}/u, /\b(?:password|token|secret|api[-_]?key)\s*[:=]\s*["']?[A-Za-z0-9_\-\/+=]{20,}/iu]
let links = 0, topics = 0, commands = 0
for (const name of docs) {
  const file = path.join(root, 'docs', name)
  const text = await readFile(file, 'utf8')
  for (const topic of required[name] ?? []) { assert.ok(text.includes(topic), name + ' missing topic ' + topic); topics++ }
  for (const pattern of secretPatterns) assert.equal(pattern.test(text), false, name + ' contains a credential-shaped literal')
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/gu)) {
    const target = match[1].replace(/^<|>$/gu, '').split('#')[0]
    if (!target || /^(?:https?:|mailto:|#)/u.test(target)) continue
    links++
    await access(path.resolve(path.dirname(file), target))
  }
  for (const match of text.matchAll(/```(?:bash|sh|shell)\n([\s\S]*?)```/gu)) {
    for (const raw of match[1].split(/\r?\n/u)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      commands++
      assert.equal(/(?:rm\s+-rf\s+\/|sudo\b|eval\b|dd\s+if=|git\s+push\s+--force|npm\s+publish)/u.test(line), false, name + ' has a destructive or release-mutating example')
      assert.match(line, /^(?:shasum|npm|node|python3|agentos-context|validation\/harness|scripts\/|lifecycle-cli\.mjs)/u, name + ' has an unapproved command example: ' + line)
    }
  }
}
assert.ok(links > 0, 'No relative documentation links were checked')
console.log(JSON.stringify({ ok: true, documents: docs.length, links, topics, commands, secretFindings: 0 }))
