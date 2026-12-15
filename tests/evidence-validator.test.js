import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cli = path.resolve('scripts/verify-evidence.mjs');
const plan = '/Users/wilson/Documents/Code/personal-context-rsi-design/implementation-plan.md';
function run(args) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { encoding: 'utf8' });
}

test('effect/v1, compensation, DAG and invariants executable vectors all assert', () => {
  const result = run(['--self-test']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Evidence executable vectors: [1-9][0-9]* checks passed/);
  assert.ok(result.stdout.includes('Evidence DAG/invariants valid: 115 tasks, 2 milestones, 7 gates'));
});

test('CLI returns nonzero when the protected P1-114B path is removed', () => {
  const original = readFileSync(plan, 'utf8');
  const invalid = original.replace('P1-114B: [P1-114.M1, P3-311]', 'P1-114B: [P1-114.M1]');
  assert.notEqual(invalid, original);
  const directory = mkdtempSync(path.join(tmpdir(), 'evidence-dag-'));
  const file = path.join(directory, 'invalid-plan.md');
  writeFileSync(file, invalid);
  const result = run(['--plan', file]);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /dag.protected_b_path|dag.required_edge/);
  assert.match(result.stderr, /P3-311/);
});
