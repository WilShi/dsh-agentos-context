#!/usr/bin/env node
import path from 'node:path';
import { installRelease, recoverRelease, runLifecycleSuite, uninstallRelease } from './lifecycle.mjs';
import { getTarget } from './matrix.mjs';

const [command, ...args] = process.argv.slice(2);
const option = name => { const index = args.indexOf('--' + name); return index < 0 ? undefined : args[index + 1]; };
const target = option('target');
const installRootValue = option('install-root');
if (!installRootValue) throw new Error('TARGET_AND_INSTALL_ROOT_REQUIRED');
const installRoot = path.resolve(installRootValue);
getTarget(target);
const binding = option('device-id') ? { device_id: option('device-id'), device_generation: Number(option('device-generation')) } : null;
let result;
if (command === 'install' || command === 'upgrade') result = await installRelease({ archive: path.resolve(option('archive') ?? ''), installRoot, target, upgrade: command === 'upgrade', expectedSha256: option('sha256'), binding });
else if (command === 'recover') result = await recoverRelease({ installRoot, target, binding });
else if (command === 'uninstall') result = await uninstallRelease({ installRoot, userDataRoot: option('user-data-root') ? path.resolve(option('user-data-root')) : null, keepRecovery: !args.includes('--remove-recovery'), removeReleases: args.includes('--remove-releases'), removeCache: args.includes('--remove-cache'), removeUserData: args.includes('--remove-user-data'), confirmation: option('confirmation') ?? '' });
else if (command === 'self-test') result = await runLifecycleSuite({ archive: path.resolve(option('archive') ?? ''), installRoot: undefined, target, workRoot: path.join(installRoot, 'suite'), binding });
else throw new Error('Usage: lifecycle-cli.mjs <install|upgrade|recover|uninstall|self-test> --target <id> --install-root <dir> [--archive <zip>] [--sha256 <hash>] [--device-id <id> --device-generation <n>]');
console.log(JSON.stringify(result, null, 2));
