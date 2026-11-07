import test from 'node:test';
import assert from 'node:assert/strict';
import { registerCommand } from '../src/commands.js';

test('memory diagnostics command is primary and legacy command is opt-in', async () => {
  const registrations = [];
  const disposed = [];
  const ctx = {
    get(name) {
      if (name !== 'commands') return undefined;
      return {
        register(spec) {
          registrations.push(spec);
          return () => disposed.push(spec.name);
        },
      };
    },
    credentials: { describe: async () => ({ configured: true }) },
  };
  const backend = {
    mode: 'lib',
    health: async () => ({ ok: true }),
    list: async () => [],
  };
  const dispose = registerCommand(ctx, backend, {
    apiKeyEnv: 'AGENTOS_CONTEXT_API_KEY',
    timeoutMs: 1_000,
  });
  assert.deepEqual(registrations.map(row => row.name), ['memory']);
  for (const command of registrations) {
    const result = await command.handler({ rawInput: 'doctor' });
    assert.equal(result.kind, 'success');
    assert.match(result.text, /agentos-context/);
  }
  const unknown = await registrations[0].handler({ rawInput: 'missing' });
  assert.match(unknown.text, /\/memory doctor/);
  dispose();
  assert.deepEqual(disposed, ['memory']);
});

test('legacy command alias can be enabled explicitly for an old profile', async () => {
  const registrations = [];
  const ctx = {
    get(name) {
      if (name !== 'commands') return undefined;
      return { register(spec) { registrations.push(spec); return () => {}; } };
    },
    credentials: { describe: async () => ({ configured: true }) },
  };
  const backend = { mode: 'lib', health: async () => ({ ok: true }), list: async () => [] };
  registerCommand(ctx, backend, { apiKeyEnv: 'AGENTOS_CONTEXT_API_KEY', timeoutMs: 1_000, legacyToolAliases: true });
  assert.deepEqual(registrations.map(row => row.name), ['memory', 'oc']);
});
