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
  ['install', 'Setup complete!'],
  ['postinstall', 'installed successfully'],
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
      expect(output).not.toMatch(/\/omc-default|omc-setup --|--local|--global/);
    },
  );
});

it('resyncs an existing installation without --force', async () => {
  isInstalled.mockReturnValue(true);
  const output = await run('install');
  expect(install).toHaveBeenCalledTimes(1);
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ force: false }));
  expect(output).toContain('Setup complete!');
});

it('keeps a successful omc install --quiet silent', async () => {
  await run('install', '--quiet');
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ verbose: false }));
  expect(console.log).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

it('warns that --skip-claude-check has no effect and still runs setup', async () => {
  await run('install', '--skip-claude-check');
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('--skip-claude-check has no effect'));
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ skipClaudeCheck: true }));
});

it('reports an install failure even with --quiet and exits 1', async () => {
  install.mockReturnValueOnce(failure);
  await expect(run('install', '--quiet')).rejects.toThrow(/^exit 1$/);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Setup failed: Permission denied'));
  expect(console.log).not.toHaveBeenCalled();
});

it('warns on postinstall failure without exiting or printing success hints', async () => {
  install.mockReturnValueOnce(failure);
  await run('postinstall');
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Could not complete OMC setup'), failure.message);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('oh-my-claudecode install'));
  expect(console.log).not.toHaveBeenCalled();
  expect(process.exit).not.toHaveBeenCalled();
});
