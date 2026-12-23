import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  probeTeamCli: vi.fn(),
}));

vi.mock('../../../config/loader.js', () => ({
  loadConfig: mocks.loadConfig,
}));

vi.mock('../../../team/cli-detection.js', () => ({
  probeTeamCli: mocks.probeTeamCli,
}));

import { installCustomProviders } from '../../../team/custom-providers.js';
import { doctorTeamRoutingCommand } from '../doctor-team-routing.js';

type Probe = {
  provider: string;
  binary: string;
  found: boolean;
  error?: string;
};

describe('doctorTeamRoutingCommand with a custom provider', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // loadConfig registers the validated team.customProviders entries before the probe runs.
    mocks.loadConfig.mockImplementation(() => {
      const cfg = {
        team: {
          customProviders: { mycli: { binary: 'mycli-bin', launchArgs: ['--yes'] } },
          roleRouting: { executor: { provider: 'mycli' } },
        },
      };
      installCustomProviders(cfg.team.customProviders);
      return cfg;
    });
    // claude is always probed; every provider in this config is installed.
    mocks.probeTeamCli.mockImplementation((provider: string) => provider === 'mycli'
      ? { found: true, path: '/opt/mycli-bin' }
      : { found: true, path: `/usr/bin/${provider}` });
  });

  afterEach(() => {
    installCustomProviders({});
    vi.clearAllMocks();
    logSpy.mockRestore();
  });

  it('probes a custom provider under its entry binary and reports its row', async () => {
    const exitCode = await doctorTeamRoutingCommand({ json: true });

    const json = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      probes: Probe[];
      missing: string[];
    };
    expect(exitCode).toBe(0);
    expect(json.probes).toContainEqual({
      provider: 'mycli',
      binary: 'mycli-bin',
      found: true,
      path: '/opt/mycli-bin',
    });
    expect(json.missing).toEqual([]);
  });
});
