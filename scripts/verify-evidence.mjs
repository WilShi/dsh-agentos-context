#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  parseEvidenceDag,
  runEvidenceSelfTests,
  validateEvidenceDocument,
} from '../src/evidence/index.ts';

const DEFAULT_PLAN = '/Users/wilson/Documents/Code/personal-context-rsi-design/implementation-plan.md';
const args = process.argv.slice(2);
function option(name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(name + ' requires a path');
  return resolve(value);
}
if (args.includes('--help')) {
  console.log('Usage: node --experimental-strip-types scripts/verify-evidence.mjs [--self-test] [--plan PATH] [--rsi PATH] [--evidence PATH]');
  process.exit(0);
}
try {
  const planPath = option('--plan') ?? DEFAULT_PLAN;
  const sourceText = readFileSync(planPath, 'utf8');
  const dag = parseEvidenceDag(sourceText);
  if (args.includes('--self-test')) {
    const { checks } = runEvidenceSelfTests(sourceText);
    console.log('Evidence executable vectors: ' + checks + ' checks passed');
  }
  const rsiPath = option('--rsi');
  const evidencePath = option('--evidence');
  const result = validateEvidenceDocument(dag, {
    sourceText,
    ...(rsiPath ? { rsiEvidence: JSON.parse(readFileSync(rsiPath, 'utf8')) } : {}),
    ...(evidencePath ? { evidenceItems: JSON.parse(readFileSync(evidencePath, 'utf8')) } : {}),
  });
  if (!result.valid) {
    for (const issue of result.issues) console.error(issue.code + ' ' + issue.path + ': ' + issue.message);
    throw new Error('Evidence document validation failed with ' + result.issues.length + ' issue(s)');
  }
  console.log('Evidence DAG/invariants valid: ' + Object.keys(dag.tasks).length + ' tasks, ' + Object.keys(dag.milestones).length + ' milestones, ' + Object.keys(dag.gates).length + ' gates');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
