import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallResult } from '../../installer/index.js';
import type { OmcSession } from '../../index.js';

const SUFFIX = '(deprecated; removed in the next major)';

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

// Only the fields the info and test-prompt actions read; the rest of OmcSession is unused here.
const session = {
  queryOptions: { options: { agents: {}, mcpServers: {} } },
  config: { features: {}, magicKeywords: {} },
  detectKeywords: () => [],
  processPrompt: (prompt: string) => prompt,
} as unknown as OmcSession;
const createOmcSessionAsync = vi.fn(async () => session);

vi.mock(import('../../index.js'), () => ({ createOmcSessionAsync }));

const savedExitCode = process.exitCode;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = savedExitCode;
});

async function run(...args: string[]): Promise<{ stderr: string; exitCode: string | number | undefined }> {
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
  // Each parse needs a fresh Commander instance so option state cannot leak between runs.
  vi.resetModules();
  const { buildProgram } = await import('../index.js');
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  process.exitCode = undefined;
  await buildProgram().parseAsync(['node', 'omc', ...args], { from: 'node' });
  return { stderr: stderr.mock.calls.flat().join('\n'), exitCode: process.exitCode };
}

describe('deprecated commands: info, test-prompt, install', () => {
  it('appends the deprecation suffix to each command description', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const program = buildProgram();
    const description = (name: string) => program.commands.find((command) => command.name() === name)?.description();

    expect(description('info')).toBe(`Show system and agent information ${SUFFIX}`);
    expect(description('test-prompt')).toBe(`Test how a prompt would be enhanced ${SUFFIX}`);
    expect(description('install')).toContain(` ${SUFFIX}`);
  });

  it('shows the deprecation suffix in omc --help for install and omits hidden commands', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const help = buildProgram().helpInformation();

    expect(help).toMatch(new RegExp(`^ {2}install .*${SUFFIX.replace(/[()]/g, '\\$&')}$`, 'm'));
    expect(help).not.toMatch(/^ {2}(info|test-prompt)(\s|$)/m);
  });

  it('omc info exits 0 and prints the deprecation line on stderr', async () => {
    const { stderr, exitCode } = await run('info');

    expect(exitCode).toBeUndefined();
    expect(createOmcSessionAsync).toHaveBeenCalled();
    expect(stderr).toContain('[omc] `omc info` is deprecated and will be removed in the next major.');
  });

  it('omc test-prompt exits 0 and prints the deprecation line on stderr', async () => {
    const { stderr, exitCode } = await run('test-prompt', 'analyze this code');

    expect(exitCode).toBeUndefined();
    expect(stderr).toContain('[omc] `omc test-prompt` is deprecated and will be removed in the next major.');
  });

  it('omc install exits 0 and prints the deprecation line on stderr', async () => {
    const { stderr, exitCode } = await run('install');

    expect(exitCode).toBeUndefined();
    expect(install).toHaveBeenCalledTimes(1);
    expect(stderr).toContain('[omc] `omc install` is deprecated and will be removed in the next major. Use `omc setup` instead.');
  });

  it('omc install --quiet stays silent on stderr, including the deprecation line', async () => {
    const { stderr, exitCode } = await run('install', '--quiet');

    expect(exitCode).toBeUndefined();
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ verbose: false }));
    expect(stderr).toBe('');
  });
});
