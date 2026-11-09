import test from 'node:test'
import assert from 'node:assert/strict'
import {detectMemoryLanguage, normalizeMemoryRecord, normalizeDistilledEnvelope} from '../src/context/memory-record.js'

test('MemoryRecord v2 preserves Chinese and English with source evidence', () => {
  const chinese = normalizeMemoryRecord({content:'用户偏好简洁回答', kind:'preference', derived:true, evidence:{quote:'简洁回答'}}, '用户偏好简洁回答')
  assert.equal(chinese.language, 'zh')
  assert.equal(chinese.derived, true)
  assert.equal(chinese.evidence.exact, true)
  assert.equal(chinese.schemaVersion, 'agentos-memory/v2')
  const english = normalizeMemoryRecord({content:'User prefers concise answers', kind:'preference'}, 'User prefers concise answers')
  assert.equal(english.language, 'en')
  assert.equal(english.evidence.sourceExcerpt, true)
  assert.equal(detectMemoryLanguage('我喜欢 concise answers'), 'mixed')
})

test('validity is normalized and invalid intervals become candidates', () => {
  const valid = normalizeMemoryRecord({content:'短期事实', validFrom:'2026-01-01', validTo:'2026-02-01'}, '短期事实')
  assert.equal(valid.validTo, Date.parse('2026-02-01'))
  const invalid = normalizeMemoryRecord({content:'冲突事实', validFrom:'2026-02-01', validTo:'2026-01-01'}, '冲突事实')
  assert.equal(invalid.lifecycle, 'candidate')
  assert.equal(invalid.validityError, 'INVALID_INTERVAL')
})

test('distilled envelopes retain only source-backed relations and bounded memories', () => {
  const result = normalizeDistilledEnvelope({
    memories: [{content:'A fact'}, {content:'一条事实'}],
    entities: [{name:'agentOS', type:'Project'}],
    relations: [{subject:'agentOS', predicate:'depends_on', object:'agentOS', quote:'agentOS'}],
  }, 'A fact and 一条事实 about agentOS')
  assert.equal(result.memories.length, 2)
  assert.equal(result.relations.length, 0)
})
