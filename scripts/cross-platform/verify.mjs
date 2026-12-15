#!/usr/bin/env node
import path from 'node:path';
import { validateArchive, validatePayload } from './artifact.mjs';
import { getTarget } from './matrix.mjs';

const args = process.argv.slice(2);
const target = args[args.indexOf('--target') + 1];
const inputFlag = args.includes('--payload') ? '--payload' : args.includes('--archive') ? '--archive' : null;
if (!inputFlag || !target || args.includes('--help')) {
  console.error('Usage: node scripts/cross-platform/verify.mjs --target <id> (--archive <zip> | --payload <directory>)');
  process.exitCode = 2;
} else {
  getTarget(target);
  const input = path.resolve(args[args.indexOf(inputFlag) + 1] ?? '');
  const result = inputFlag === '--archive' ? await validateArchive(input, target) : await validatePayload(input, target);
  console.log(JSON.stringify({ status: 'Passed', validationType: 'archive-structure', distributionEligible: false, nativeExecution: 'not-evaluated', vendorStatus: 'not-evaluated', target, input: inputFlag.slice(2), sha256: result.archiveSha256 ?? result.payloadSha256, fileCount: result.fileCount, binaries: result.binaries }, null, 2));
}
