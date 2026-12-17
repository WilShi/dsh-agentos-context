import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../src-client/operations-console.module.css', import.meta.url), 'utf8')
const pages = readFileSync(new URL('../src-client/operations-pages.tsx', import.meta.url), 'utf8')
const consoleSource = readFileSync(new URL('../src-client/operations-console.tsx', import.meta.url), 'utf8')

test('operations console preserves the approved visual grammar and structural styles', () => {
  for (const token of ['--ops-bg: #F4F6F8', '--ops-panel: #FFFFFF', '--ops-accent: #2F6F6A', '--ops-sidebar: #202927', 'color-scheme: light']) assert.ok(css.includes(token), token)
  for (const forbidden of ['#0b111b', '#111a28', '#67b7ff', '#8bc7ff']) assert.equal(css.includes(forbidden), false, forbidden)
  const used = [...pages.matchAll(/className="([^"]+)"/gu)].flatMap(match => match[1].split(/\s+/u)).filter(name => name.startsWith('ops-'))
  const defined = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/gu)].map(match => match[1]))
  assert.deepEqual([...new Set(used)].filter(name => !defined.has(name)).sort(), [])
  for (const dynamicClass of ['ops-experiment-item', 'ops-metric-grid', 'ops-record-card', 'ops-answer-comparison', 'ops-graph-panel']) assert.ok(defined.has(dynamicClass), dynamicClass)
  assert.match(css, /\.ops-metric > strong \{[^}]*display: block/u)
  assert.match(consoleSource, /LogoMark/u)
  assert.match(consoleSource, /<strong>Context<\/strong>/u)
})
