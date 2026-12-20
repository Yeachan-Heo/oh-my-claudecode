import { afterEach, describe, it, expect } from 'vitest';
import {
  buildValidatedWorkerLaunchDescriptor,
  validateWorkerLaunchDescriptor,
  type CliAgentType,
} from '../model-contract.js';
import { installCustomProviders } from '../custom-providers.js';
import type { CustomProviderName } from '../providers.js';

const mycli = 'mycli' as CustomProviderName as CliAgentType;
const config = {
  teamName: 'team',
  workerName: 'worker-1',
  cwd: '/tmp',
  resolvedBinaryPath: '/usr/bin/mycli',
};

describe('custom provider launch fingerprint', () => {
  afterEach(() => {
    installCustomProviders({});
  });

  it('records a sha256 of the entry in the launch descriptor of a custom provider', () => {
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--yes'] } });
    const descriptor = buildValidatedWorkerLaunchDescriptor(mycli, config);
    expect(descriptor.provider_config_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the fingerprint stable for the same entry, whatever the key order in config', () => {
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--yes'], modelFlag: '--model' } });
    const first = buildValidatedWorkerLaunchDescriptor(mycli, config).provider_config_sha256;
    installCustomProviders({ mycli: { modelFlag: '--model', launchArgs: ['--yes'], binary: 'mycli' } });
    const second = buildValidatedWorkerLaunchDescriptor(mycli, config).provider_config_sha256;
    expect(second).toBe(first);
  });

  it('changes the fingerprint when a launch flag changes', () => {
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--yes'] } });
    const before = buildValidatedWorkerLaunchDescriptor(mycli, config).provider_config_sha256;
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--no'] } });
    const after = buildValidatedWorkerLaunchDescriptor(mycli, config).provider_config_sha256;
    expect(after).not.toBe(before);
  });

  it('refuses to resume a custom provider descriptor after its entry changed', () => {
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--yes'] } });
    const persisted = buildValidatedWorkerLaunchDescriptor(mycli, config);
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--no'] } });
    expect(() => validateWorkerLaunchDescriptor(persisted)).toThrow('provider_config_changed');
  });

  it('accepts the descriptor again when the entry is restored', () => {
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--yes'] } });
    const persisted = buildValidatedWorkerLaunchDescriptor(mycli, config);
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--no'] } });
    installCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--yes'] } });
    expect(validateWorkerLaunchDescriptor(persisted).provider_config_sha256)
      .toBe(persisted.provider_config_sha256);
  });

  it('adds no fingerprint to a built-in provider descriptor', () => {
    const descriptor = buildValidatedWorkerLaunchDescriptor('codex', {
      ...config,
      resolvedBinaryPath: '/usr/bin/codex',
    });
    expect(descriptor.provider_config_sha256).toBeUndefined();
  });
});
