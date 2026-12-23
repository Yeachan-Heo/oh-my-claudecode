import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWorkerLaunchBootstrapSpec, prepareWorkerLaunchAttempt } from '../worker-launch-ack.js';
import {
  buildLaunchArgs,
  buildValidatedWorkerLaunchDescriptor,
  getContract,
  getCliBinaryName,
  getPromptModeArgs,
  parseCliOutput,
  validateWorkerLaunchDescriptor,
  type CliAgentType,
} from '../model-contract.js';
import { installCustomProviders } from '../custom-providers.js';
import { isKnownProvider, listKnownProviders, type CustomProviderName } from '../providers.js';
import { validateTeamConfig } from '../../config/loader.js';
import type { PluginConfig } from '../../shared/types.js';

const mycli = 'mycli' as CustomProviderName as CliAgentType;
const config = { teamName: 'team', workerName: 'worker-1', cwd: '/tmp' };

function register(entries: Parameters<typeof installCustomProviders>[0]): void {
  installCustomProviders(entries);
}

afterEach(() => {
  register({});
});

describe('custom provider identity with an empty registry', () => {
  it('builds a bootstrap spec for a custom provider without loading its config', async () => {
    installCustomProviders({});
    const cwd = await mkdtemp(join(tmpdir(), 'custom-identity-'));
    try {
      const attempt = await prepareWorkerLaunchAttempt({
        cwd,
        teamName: 'custom-team',
        workerName: 'worker-1',
        instanceId: randomUUID(),
        paneId: '%2',
        provider: 'mycli' as CustomProviderName,
        runtimeCliPath: '/runtime-cli.cjs',
      });
      expect(buildWorkerLaunchBootstrapSpec(attempt, ['mycli'], cwd).provider).toBe('mycli');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('still rejects a provider name whose shape is not a provider name', async () => {
    installCustomProviders({});
    const cwd = await mkdtemp(join(tmpdir(), 'custom-identity-'));
    try {
      const attempt = await prepareWorkerLaunchAttempt({
        cwd,
        teamName: 'custom-team',
        workerName: 'worker-1',
        instanceId: randomUUID(),
        paneId: '%2',
        provider: 'mycli' as CustomProviderName,
        runtimeCliPath: '/runtime-cli.cjs',
      });
      const forged = { ...attempt, provider: 'My_CLI' } as unknown as typeof attempt;
      expect(() => buildWorkerLaunchBootstrapSpec(forged, ['mycli'], cwd))
        .toThrow('worker_launch_attempt_identity_invalid');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe('custom provider contract', () => {
  it('builds launch arguments from the entry flags, model first, extra flags last', () => {
    register({ mycli: { binary: 'mycli', launchArgs: ['--yes'], modelFlag: '--model' } });
    expect(buildLaunchArgs(mycli, { ...config, model: 'm1' })).toEqual(['--yes', '--model', 'm1']);
    expect(buildLaunchArgs(mycli, { ...config, model: 'm1', extraFlags: ['--debug'] }))
      .toEqual(['--yes', '--model', 'm1', '--debug']);
  });

  it('uses the entry binary name and registers the name as a known provider', () => {
    register({ mycli: { binary: 'mycli-bin' } });
    expect(getCliBinaryName(mycli)).toBe('mycli-bin');
    expect(isKnownProvider('mycli')).toBe(true);
    expect(listKnownProviders()).toContain('mycli');
  });

  it('resolves an unregistered name to an unknown agent type error', () => {
    expect(() => getContract(mycli)).toThrow('Unknown agent type: mycli');
    expect(isKnownProvider('mycli')).toBe(false);
  });

  it('forgets a provider once the registry is replaced without it', () => {
    register({ mycli: { binary: 'mycli' } });
    register({});
    expect(() => getContract(mycli)).toThrow('Unknown agent type');
  });

  it('blocks a custom provider when external LLMs are disabled, as it blocks built-in ones', async () => {
    register({ mycli: { binary: 'mycli' } });
    const origSecurity = process.env.OMC_SECURITY;
    process.env.OMC_SECURITY = 'strict';
    try {
      const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
      clearSecurityConfigCache();
      expect(() => getContract(mycli)).toThrow('blocked by security policy');
    } finally {
      if (origSecurity === undefined) {
        delete process.env.OMC_SECURITY;
      } else {
        process.env.OMC_SECURITY = origSecurity;
      }
      const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
      clearSecurityConfigCache();
    }
  });

  it('passes the entry prompt flag in prompt mode only when it supports prompt mode', () => {
    register({ mycli: { binary: 'mycli', supportsPromptMode: true, promptModeFlag: '-p' } });
    expect(getPromptModeArgs(mycli, 'go')).toEqual(['-p', 'go']);
    register({ mycli: { binary: 'mycli' } });
    expect(getPromptModeArgs(mycli, 'go')).toEqual([]);
  });

  it('reads the last assistant message when the entry declares jsonl-last-message output', () => {
    register({ mycli: { binary: 'mycli', outputFormat: 'jsonl-last-message' } });
    const raw = [
      JSON.stringify({ type: 'message', role: 'assistant', content: 'first' }),
      JSON.stringify({ type: 'message', role: 'assistant', content: 'last' }),
    ].join('\n');
    expect(parseCliOutput(mycli, raw)).toBe('last');
  });

  it('keeps plain output trimmed when the entry does not declare a format', () => {
    register({ mycli: { binary: 'mycli' } });
    expect(parseCliOutput(mycli, '  done \n')).toBe('done');
  });

  it('accepts a persisted launch descriptor for a registered provider only', () => {
    register({ mycli: { binary: 'mycli' } });
    const descriptor = buildValidatedWorkerLaunchDescriptor(mycli, { ...config, resolvedBinaryPath: '/usr/bin/mycli' });
    expect(validateWorkerLaunchDescriptor(descriptor).provider).toBe('mycli');
    register({});
    expect(() => validateWorkerLaunchDescriptor(descriptor)).toThrow('Unknown agent type');
  });
});

describe('team.roleRouting accepts registered custom providers', () => {
  beforeEach(() => {
    vi.stubEnv('OMC_TEAM_CUSTOM_PROVIDERS', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const withRouting = (roleRouting: unknown, customProviders: unknown) =>
    ({ team: { customProviders, roleRouting } }) as unknown as PluginConfig;

  it('routes a role to a registered custom provider', () => {
    expect(() => validateTeamConfig(withRouting(
      { executor: { provider: 'mycli' } },
      { mycli: { binary: 'mycli', launchArgs: ['--yes'] } },
    ))).not.toThrow();
  });

  it('rejects a role routed to a name that is not registered, listing the known providers', () => {
    expect(() => validateTeamConfig(withRouting({ executor: { provider: 'nope' } }, undefined)))
      .toThrow(/team\.roleRouting\.executor\.provider: invalid value "nope"\. Allowed: claude, codex/);
  });
});
