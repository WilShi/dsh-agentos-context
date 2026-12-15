import path from 'node:path';
import { promises as fs } from 'node:fs';
import { listFiles, run, commandEvidence, writeJson } from './common.mjs';
import { writeDeterministicZip } from './artifact.mjs';
import { getTarget } from './matrix.mjs';

export class VendorCredentialError extends Error {
  constructor(target, missing) {
    super('VENDOR_CREDENTIALS_MISSING: ' + target + ': ' + missing.join(', ') + '; DistributionRelease blocked, no unsigned artifact was promoted');
    this.name = 'VendorCredentialError';
    this.code = 'VENDOR_CREDENTIALS_MISSING';
    this.target = target;
    this.missing = missing;
  }
}

export function vendorRequirements(targetId, env = process.env) {
  const target = getTarget(targetId);
  if (target.vendor === 'macos') return {
    identity: 'AGENTOS_MACOS_SIGN_IDENTITY',
    notaryProfile: 'AGENTOS_NOTARY_KEYCHAIN_PROFILE',
    missing: ['AGENTOS_MACOS_SIGN_IDENTITY', 'AGENTOS_NOTARY_KEYCHAIN_PROFILE'].filter(name => !env[name]),
  };
  const missing = ['AGENTOS_WINDOWS_SIGNTOOL', 'AGENTOS_WINDOWS_CERT_SHA1'].filter(name => !env[name]);
  if (env.AGENTOS_WINDOWS_CERT_FILE && !env.AGENTOS_WINDOWS_CERT_PASSWORD) missing.push('AGENTOS_WINDOWS_CERT_PASSWORD');
  return { signTool: 'AGENTOS_WINDOWS_SIGNTOOL', certificate: 'AGENTOS_WINDOWS_CERT_SHA1', missing };
}

export function planVendorSteps(targetId, releaseKind, env = process.env) {
  const target = getTarget(targetId);
  const required = releaseKind === 'DistributionRelease' || env.AGENTOS_VENDOR_SIGN === '1';
  if (!required) return { required: false, status: 'NotRequired', steps: [], credentialsExposed: false };
  const requirements = vendorRequirements(targetId, env);
  if (requirements.missing.length) throw new VendorCredentialError(targetId, requirements.missing);
  return {
    required: true, status: 'Planned', credentialsExposed: false,
    steps: target.vendor === 'macos' ? ['codesign', 'codesign-verify', 'notarytool-submit-wait', 'stapler-staple', 'stapler-validate'] : ['signtool-sign-pe', 'signtool-verify-pe'],
  };
}

export async function runVendorSteps({ target: targetId, payloadRoot, workDirectory, env = process.env, releaseKind = 'DistributionRelease', applicationBundle = false }) {
  const target = getTarget(targetId);
  const plan = planVendorSteps(targetId, releaseKind, env);
  if (!plan.required) return plan;
  if (process.platform + '-' + process.arch !== targetId) throw new Error('VENDOR_NATIVE_HOST_REQUIRED: ' + targetId + ' on ' + process.platform + '-' + process.arch);
  if (!applicationBundle) throw new Error('DISTRIBUTION_APP_BUNDLE_REQUIRED: portable development payload cannot become a signed application');
  await fs.mkdir(workDirectory, { recursive: true });
  const evidence = [];
  if (target.vendor === 'macos') {
    if (!payloadRoot.endsWith('.app')) throw new Error('MACOS_APP_BUNDLE_REQUIRED');
    const identity = env.AGENTOS_MACOS_SIGN_IDENTITY;
    const profile = env.AGENTOS_NOTARY_KEYCHAIN_PROFILE;
    for (const [step, command, args] of [
      ['codesign', 'codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', identity, payloadRoot]],
      ['codesign-verify', 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', payloadRoot]],
    ]) {
      const result = await run(command, args, { env, timeoutMs: 300000 });
      evidence.push({ step, status: 'Passed', ...commandEvidence(result) });
    }
    const notarizationZip = path.join(workDirectory, 'notarization-input.zip');
    await writeDeterministicZip(path.dirname(payloadRoot), notarizationZip);
    const notary = await run('xcrun', ['notarytool', 'submit', notarizationZip, '--keychain-profile', profile, '--wait'], { env, timeoutMs: 3600000 });
    evidence.push({ step: 'notarytool-submit-wait', status: 'Passed', ...commandEvidence(notary) });
    for (const [step, args] of [
      ['stapler-staple', ['stapler', 'staple', payloadRoot]],
      ['stapler-validate', ['stapler', 'validate', payloadRoot]],
    ]) {
      const result = await run('xcrun', args, { env, timeoutMs: 300000 });
      evidence.push({ step, status: 'Passed', ...commandEvidence(result) });
    }
  } else {
    const peFiles = (await listFiles(payloadRoot)).filter(name => /\.(?:exe|dll)$/iu.test(name));
    if (!peFiles.length) throw new Error('WINDOWS_PE_PAYLOAD_REQUIRED');
    const signArgs = ['sign', '/fd', 'SHA256', '/td', 'SHA256', '/tr', env.AGENTOS_WINDOWS_TIMESTAMP_URL ?? 'http://timestamp.digicert.com'];
    if (env.AGENTOS_WINDOWS_CERT_FILE) signArgs.push('/f', env.AGENTOS_WINDOWS_CERT_FILE, '/p', env.AGENTOS_WINDOWS_CERT_PASSWORD);
    else signArgs.push('/sha1', env.AGENTOS_WINDOWS_CERT_SHA1);
    signArgs.push(...peFiles.map(name => path.join(payloadRoot, name)));
    const signed = await run(env.AGENTOS_WINDOWS_SIGNTOOL, signArgs, { env, timeoutMs: 600000, allowFailure: true });
    if (signed.code !== 0) throw new Error('WINDOWS_SIGNING_FAILED: exit ' + signed.code + '; credential arguments redacted');
    // Never persist command arguments for PFX signing: they can contain a password.
    const signEvidence = commandEvidence(signed);
    if (env.AGENTOS_WINDOWS_CERT_FILE) signEvidence.args = ['sign', '<redacted-pfx-and-password>', ...peFiles];
    evidence.push({ step: 'signtool-sign-pe', status: 'Passed', ...signEvidence });
    for (const name of peFiles) {
      const result = await run(env.AGENTOS_WINDOWS_SIGNTOOL, ['verify', '/pa', '/all', path.join(payloadRoot, name)], { env, timeoutMs: 300000 });
      evidence.push({ step: 'signtool-verify-pe', file: name, status: 'Passed', ...commandEvidence(result) });
    }
  }
  return { required: true, status: 'Passed', steps: evidence, credentialsExposed: false, appBundleAfterStaple: target.vendor === 'macos' ? payloadRoot : undefined };
}
