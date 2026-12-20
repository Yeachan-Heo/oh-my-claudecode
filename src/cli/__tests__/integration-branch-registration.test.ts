import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The CLI program is built at module load, so the switch is read when index.ts
// is imported. Each case re-imports it with the variable set or unset.
async function commandNames(switchValue: string | undefined): Promise<string[]> {
  vi.resetModules();
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
  if (switchValue === undefined) {
    vi.stubEnv('OMC_INTEGRATION_BRANCH', '');
  } else {
    vi.stubEnv('OMC_INTEGRATION_BRANCH', switchValue);
  }
  const { buildProgram } = await import('../index.js');
  return buildProgram().commands.map((command) => command.name());
}

describe('integration-branch CLI registration', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('is not registered by default', async () => {
    expect(await commandNames(undefined)).not.toContain('integration-branch');
  });

  it('is not registered for any value other than 1', async () => {
    expect(await commandNames('true')).not.toContain('integration-branch');
  });

  it('is registered when OMC_INTEGRATION_BRANCH=1', async () => {
    expect(await commandNames('1')).toContain('integration-branch');
  });
});
