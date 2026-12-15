import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallResult } from '../../installer/index.js';

const success: InstallResult = {
  success: true,
  message: 'ok',
  installedAgents: [],
  installedCommands: [],
  installedSkills: [],
  hooksConfigured: true,
  hookConflicts: [],
  errors: [],
};
const failure = { ...success, success: false, message: 'Permission denied' };
const install = vi.fn(() => success);
const isInstalled = vi.fn(() => false);
const hasEnabledOmcPlugin = vi.fn(() => true);
const hasPluginProvidedSkillFiles = vi.fn(() => true);

vi.mock(import('../../installer/index.js'), async (importOriginal) => ({
  ...await importOriginal(),
  install,
  isInstalled,
  hasEnabledOmcPlugin,
  hasPluginProvidedSkillFiles,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

async function run(...args: string[]): Promise<string> {
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/tmp/omc-install-test/.claude');
  // Each parse needs a fresh Commander instance so --quiet cannot leak.
  vi.resetModules();
  const { buildProgram } = await import('../index.js');

  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  await buildProgram().parseAsync(args, { from: 'user' });
  return log.mock.calls.flat().join('\n');
}

describe.each([
  ['install', 'Installation Complete'],
])('omc %s', (command, successText) => {
  it('shows each setup skill invocation once for the enabled plugin', async () => {
    const output = await run(command);
    expect(output).toContain(successText);
    expect(output).not.toContain('/omc-default');
    expect(output.match(/\/oh-my-claudecode:omc-setup --local\b/g)).toHaveLength(1);
    expect(output.match(/\/oh-my-claudecode:omc-setup --global\b/g)).toHaveLength(1);
    expect(output).not.toMatch(/omc setup --(local|global)/);
  });

  it.each([[false, false], [false, true], [true, false]])(
    'omits setup hints with plugin enabled=%s and skill files present=%s',
    async (enabled, provided) => {
      hasEnabledOmcPlugin.mockReturnValue(enabled);
      hasPluginProvidedSkillFiles.mockReturnValue(provided);
      const output = await run(command);
      expect(output).toContain(successText);
      expect(output).not.toMatch(/\/omc-default|omc-setup|--local|--global/);
    },
  );
});

it('refuses to reinstall an existing installation without --force', async () => {
  isInstalled.mockReturnValueOnce(true);
  const output = await run('install');
  expect(install).not.toHaveBeenCalled();
  expect(output).toContain('OMC is already installed.');
});

it('prints a deprecation note for omc install unless --quiet', async () => {
  await run('install');
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[omc] `omc install` is deprecated and will be removed in the next major. Use `omc setup` instead.'));
});

it('keeps a successful omc install --quiet silent', async () => {
  await run('install', '--quiet');
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ verbose: false }));
  expect(console.log).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

it('reports an install failure even with --quiet and exits 1', async () => {
  install.mockReturnValueOnce(failure);
  await expect(run('install', '--quiet')).rejects.toThrow(/^exit 1$/);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Installation failed: Permission denied'));
  expect(console.log).not.toHaveBeenCalled();
});
