#!/usr/bin/env node
import path from 'node:path';
import { loadEvidenceDirectory, writeReleaseDecision } from './release.mjs';

const root = path.resolve(process.argv[2] ?? 'artifacts/cross-platform');
const release = await writeReleaseDecision(root, await loadEvidenceDirectory(root));
console.log(JSON.stringify(release, null, 2));
if (!release.distributable) console.error('DistributionRelease Pending: only a DevelopmentRelease decision was produced; see targets[].missing.');
