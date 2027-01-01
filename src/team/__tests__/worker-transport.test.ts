import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../../config/models.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  buildAcpWorkerLaunchDescriptor,
  isPromptModeAgent,
  LaunchSettingsError,
  validateWorkerLaunchDescriptor,
  withLaunchSettings,
  type WorkerLaunchConfig,
} from '../model-contract.js';
import type { WorkerLaunchDescriptor } from '../types.js';
import { parseTeamAcpSwitch, resolveWorkerTransport, usesPromptMode } from '../worker-transport.js';

const RUNTIME_CLI = '/opt/omc/bridge/runtime-cli.cjs';

const ENV_NAMES = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'OMC_STATE_DIR',
  'OMC_RUNTIME_CLI_PATH',
  'OMC_TEAM_ACP',
  'OMC_TEAM_EXECUTION_BACKEND',
  'OMC_SANDBOX_MODE',
  'OMC_WORKER_BINARY_ATTEST',
  'OMC_TEAM_WORKER_PERMISSIONS',
  'OMC_TRUST_PROJECT_TOOLS',
] as const;

describe('ACP worker transport', () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let omcHome: string;
  let cwd: string;

  const writeUserConfig = (acp: unknown): void => writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ acp }));

  const writeProjectConfig = (acp: unknown): void => {
    const file = join(getOmcRoot(cwd), 'config.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ acp }));
  };

  const workerConfig = (extra: Partial<WorkerLaunchConfig> = {}): WorkerLaunchConfig => ({
    teamName: 'transport-team',
    workerName: 'worker-1',
    cwd,
    ...extra,
  });

  function thrownBy(run: () => unknown): unknown {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error('expected a throw');
  }

  const hostOf = (args: readonly string[]): string[] => args.slice(0, args.indexOf('--'));
  const programOf = (args: readonly string[]): string[] => args.slice(args.indexOf('--') + 1);

  function refusalOf(run: () => unknown): LaunchSettingsError {
    try {
      run();
    } catch (error) {
      if (error instanceof LaunchSettingsError) return error;
      throw error;
    }
    throw new Error('expected a LaunchSettingsError');
  }

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-worker-transport-')));
    omcHome = join(root, 'omc-home');
    cwd = join(root, 'project');
    mkdirSync(omcHome);
    mkdirSync(cwd);
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.OMC_HOME = omcHome;
    process.env.OMC_RUNTIME_CLI_PATH = RUNTIME_CLI;
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(root, { recursive: true, force: true });
  });

  describe('parseTeamAcpSwitch', () => {
    it.each([undefined, '', '0', ' 0 '])('names no provider for %j', (value) => {
      expect(parseTeamAcpSwitch(value).size).toBe(0);
    });

    it('reads a comma-separated list of providers', () => {
      expect([...parseTeamAcpSwitch('gemini, OpenCode')].sort()).toEqual(['gemini', 'opencode']);
    });

    it('refuses an unknown name with the full message', () => {
      expect(() => parseTeamAcpSwitch('foo')).toThrow(
        'Invalid OMC_TEAM_ACP value "foo": use 0 or a comma-separated list of gemini, opencode, codex',
      );
    });
  });

  describe('resolveWorkerTransport', () => {
    it('keeps every worker native when OMC_TEAM_ACP is unset', () => {
      expect(resolveWorkerTransport('gemini', {}, cwd)).toEqual({ transport: 'native' });
      expect(resolveWorkerTransport('codex', {}, cwd)).toEqual({ transport: 'native' });
    });

    it('runs the named providers over ACP and leaves the others native', () => {
      const env = { OMC_TEAM_ACP: 'gemini,opencode' };
      expect(resolveWorkerTransport('gemini', env, cwd)).toEqual({ transport: 'acp' });
      expect(resolveWorkerTransport('opencode', env, cwd)).toEqual({ transport: 'acp' });
      expect(resolveWorkerTransport('codex', env, cwd)).toEqual({ transport: 'native' });
    });

    it('refuses ACP under a container backend, with the reason', () => {
      const result = resolveWorkerTransport('gemini', { OMC_TEAM_ACP: 'gemini', OMC_TEAM_EXECUTION_BACKEND: 'docker' }, cwd);
      expect(result.transport).toBe('native');
      expect(result.reason).toContain('docker');
    });

    it('refuses ACP under OMC_SANDBOX_MODE and under binary attestation', () => {
      expect(resolveWorkerTransport('gemini', { OMC_TEAM_ACP: 'gemini', OMC_SANDBOX_MODE: 'workspace-write' }, cwd)).toMatchObject({
        transport: 'native',
        reason: 'OMC_SANDBOX_MODE is set',
      });
      expect(resolveWorkerTransport('gemini', { OMC_TEAM_ACP: 'gemini', OMC_WORKER_BINARY_ATTEST: '1' }, cwd)).toMatchObject({
        transport: 'native',
      });
    });

    it('refuses Codex ACP under a permission profile, and accepts bypass', () => {
      expect(
        resolveWorkerTransport('codex', { OMC_TEAM_ACP: 'codex', OMC_TEAM_WORKER_PERMISSIONS: 'guarded' }, cwd),
      ).toMatchObject({ transport: 'native' });
      expect(
        resolveWorkerTransport('codex', { OMC_TEAM_ACP: 'codex', OMC_TEAM_WORKER_PERMISSIONS: 'bypass' }, cwd),
      ).toEqual({ transport: 'acp' });
    });

    it('stays native with the reason when the ACP config cannot be read', () => {
      writeUserConfig({ agents: { codex: { args: [] } } });
      const result = resolveWorkerTransport('codex', { OMC_TEAM_ACP: 'codex' }, cwd);
      expect(result.transport).toBe('native');
      expect(result.reason).toContain('the ACP config cannot be read');
    });

    it('stays native with the reason when the project ACP config names a known alias', () => {
      writeProjectConfig({ agents: { gemini: { command: 'x' } } });
      const result = resolveWorkerTransport('gemini', { OMC_TEAM_ACP: 'gemini' }, cwd);
      expect(result.transport).toBe('native');
      expect(result.reason).toContain('the ACP config cannot be read');
    });

    it('throws on an unknown OMC_TEAM_ACP name before choosing a transport', () => {
      expect(() => resolveWorkerTransport('gemini', { OMC_TEAM_ACP: 'foo' }, cwd)).toThrow('Invalid OMC_TEAM_ACP value "foo"');
    });
  });

  describe('usesPromptMode', () => {
    it('never uses the prompt flag over ACP', () => {
      expect(usesPromptMode('gemini', 'acp')).toBe(false);
    });

    it('keeps the native answer for a native or unset transport', () => {
      expect(usesPromptMode('gemini', 'native')).toBe(isPromptModeAgent('gemini'));
      expect(usesPromptMode('gemini', undefined)).toBe(isPromptModeAgent('gemini'));
    });
  });

  describe('buildAcpWorkerLaunchDescriptor', () => {
    it('starts the runtime CLI in acp-worker mode with the origin from the table', () => {
      const codex = buildAcpWorkerLaunchDescriptor('codex', workerConfig(), {});
      expect(codex).toMatchObject({ schema_version: 1, provider: 'codex', model: null, binary: process.execPath, transport: 'acp' });
      expect(hostOf(codex.args)).toEqual([RUNTIME_CLI, '--acp-worker', '--provider', 'codex', '--origin', 'default']);
      expect(programOf(codex.args)).toEqual(['npx', '-y', '@agentclientprotocol/codex-acp']);

      const gemini = buildAcpWorkerLaunchDescriptor('gemini', workerConfig({ resolvedBinaryPath: '/opt/gemini/bin/gemini' }), {});
      expect(hostOf(gemini.args)).toEqual([RUNTIME_CLI, '--acp-worker', '--provider', 'gemini', '--origin', 'user']);
      expect(programOf(gemini.args)[0]).toBe('/opt/gemini/bin/gemini');
      expect(programOf(gemini.args).slice(-1)).toEqual(['--acp']);
      expect(programOf(gemini.args)).not.toContain('-p');

      const opencode = buildAcpWorkerLaunchDescriptor('opencode', workerConfig({ resolvedBinaryPath: '/opt/opencode/bin/opencode' }), {});
      expect(hostOf(opencode.args)).toEqual([RUNTIME_CLI, '--acp-worker', '--provider', 'opencode', '--origin', 'user']);
      expect(programOf(opencode.args)).toEqual(['/opt/opencode/bin/opencode', 'acp']);
    });

    it('takes the program of a user entry and its origin is user', () => {
      writeUserConfig({ agents: { codex: { command: '/usr/local/bin/codex-acp', args: ['--x'] }, gemini: { command: '/usr/local/bin/gemini-acp' } } });
      const codex = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'm1' }), {});
      expect(hostOf(codex.args)).toEqual([RUNTIME_CLI, '--acp-worker', '--provider', 'codex', '--origin', 'user', '--model', 'm1']);
      expect(programOf(codex.args)).toEqual(['/usr/local/bin/codex-acp', '--x']);

      const gemini = buildAcpWorkerLaunchDescriptor('gemini', workerConfig({ model: 'm1' }), {});
      expect(hostOf(gemini.args)).toEqual([RUNTIME_CLI, '--acp-worker', '--provider', 'gemini', '--origin', 'user', '--model', 'm1']);
      expect(programOf(gemini.args)).toEqual(['/usr/local/bin/gemini-acp']);
    });

    it('passes the model of a Codex or OpenCode launch to the host and of Gemini to its program', () => {
      const codex = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'm1' }), {});
      expect(hostOf(codex.args)).toEqual(expect.arrayContaining(['--model', 'm1']));
      expect(programOf(codex.args)).not.toContain('--model');

      const gemini = buildAcpWorkerLaunchDescriptor('gemini', workerConfig({ model: 'm1', resolvedBinaryPath: '/opt/gemini/bin/gemini' }), {});
      expect(hostOf(gemini.args)).not.toContain('--model');
      expect(programOf(gemini.args)).toEqual(expect.arrayContaining(['--model', 'm1']));
    });

    it('passes no model for Codex when the model is the built-in default, so the agent keeps its own', () => {
      const codex = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel }), {});
      expect(codex.model).toBeNull();
      expect(hostOf(codex.args)).not.toContain('--model');
      expect(codex.args).not.toContain(BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel);

      const userChoice = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'm1' }), {});
      expect(userChoice.model).toBe('m1');
      expect(hostOf(userChoice.args).slice(-2)).toEqual(['--model', 'm1']);
    });

    it('keeps the built-in Gemini default as the model of the Gemini program', () => {
      const gemini = buildAcpWorkerLaunchDescriptor(
        'gemini',
        workerConfig({ model: BUILTIN_EXTERNAL_MODEL_DEFAULTS.geminiModel, resolvedBinaryPath: '/opt/gemini/bin/gemini' }),
        {},
      );
      expect(gemini.model).toBe(BUILTIN_EXTERNAL_MODEL_DEFAULTS.geminiModel);
      expect(hostOf(gemini.args)).not.toContain('--model');
      expect(programOf(gemini.args)).toEqual(expect.arrayContaining(['--model', BUILTIN_EXTERNAL_MODEL_DEFAULTS.geminiModel]));
    });

    it('refuses a known alias set in the project ACP config with ACP_CONFIG_INVALID', () => {
      writeProjectConfig({ agents: { gemini: { command: 'x' } } });
      expect(thrownBy(() => buildAcpWorkerLaunchDescriptor('gemini', workerConfig(), {}))).toMatchObject({
        code: 'ACP_CONFIG_INVALID',
      });
    });

    it('refuses a container backend and an invalid model', () => {
      expect(() => buildAcpWorkerLaunchDescriptor('codex', workerConfig(), { OMC_TEAM_EXECUTION_BACKEND: 'docker' })).toThrow(
        'ACP workers run on the host',
      );
      expect(refusalOf(() => buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: '--x' }), {}))).toMatchObject({
        code: 'invalid_model',
      });
    });
  });

  describe('validateWorkerLaunchDescriptor transport', () => {
    const base = { schema_version: 1, provider: 'codex', model: null, binary: process.execPath, args: [] };

    it('keeps transport acp and leaves a native descriptor without the field', () => {
      expect(validateWorkerLaunchDescriptor({ ...base, transport: 'acp' }).transport).toBe('acp');
      expect(validateWorkerLaunchDescriptor(base)).not.toHaveProperty('transport');
    });

    it('refuses any other transport value', () => {
      expect(() => validateWorkerLaunchDescriptor({ ...base, transport: 'x' })).toThrow('Invalid worker launch descriptor');
    });
  });

  describe('withLaunchSettings over ACP', () => {
    const acpLaunch = (provider: 'codex' | 'gemini' | 'opencode', config: Partial<WorkerLaunchConfig>): WorkerLaunchDescriptor => {
      const resolvedBinaryPath = `/opt/${provider}/bin/${provider}`;
      return buildAcpWorkerLaunchDescriptor(provider, workerConfig({ resolvedBinaryPath, ...config }), {});
    };

    it('replaces the host model of Codex and OpenCode', () => {
      const set = withLaunchSettings(acpLaunch('codex', { model: 'm1' }), { model: 'm2' });
      expect(hostOf(set.args)).toEqual(expect.arrayContaining(['--model', 'm2']));
      expect(set.args).not.toContain('m1');
      expect(set.model).toBe('m2');
      expect(set.transport).toBe('acp');
    });

    it('adds the host model of an OpenCode launch that had none, before the program', () => {
      const set = withLaunchSettings(acpLaunch('opencode', {}), { model: 'm3' });
      expect(hostOf(set.args).slice(-2)).toEqual(['--model', 'm3']);
      expect(programOf(set.args)).toEqual(['/opt/opencode/bin/opencode', 'acp']);
    });

    it('replaces the Gemini model in the program arguments, and adds it to the host without one', () => {
      const withModel = withLaunchSettings(acpLaunch('gemini', { model: 'm1' }), { model: 'm2' });
      expect(hostOf(withModel.args)).not.toContain('--model');
      expect(programOf(withModel.args)).toEqual(expect.arrayContaining(['--model', 'm2']));
      expect(programOf(withModel.args)).not.toContain('m1');

      const withoutModel = withLaunchSettings(acpLaunch('gemini', {}), { model: 'm2' });
      expect(hostOf(withoutModel.args).slice(-2)).toEqual(['--model', 'm2']);
    });

    it('refuses an effort with effort_unsupported and an invalid model with invalid_model', () => {
      const base = acpLaunch('codex', {});
      expect(refusalOf(() => withLaunchSettings(base, { reasoningEffort: 'high' }))).toMatchObject({
        code: 'effort_unsupported',
        provider: 'codex',
      });
      expect(refusalOf(() => withLaunchSettings(base, { model: '-x' }))).toMatchObject({ code: 'invalid_model' });
    });
  });
});
