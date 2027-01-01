/**
 * Model selection, the default opencode adapter and a missing opencode program. OpenCode 2 has no session/set_model: its model is a
 * session config option.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AcpConnection, programOnPath } from '../client.js';
import { loadAcpConfig, resolveAgentSpec } from '../config.js';
import { permissionContext } from '../permissions.js';
import { projectWithAlias, runAcp, STUB, useAcpEnv } from './support.js';

const run = (cwd: string, model: string) => runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping', '--model', model]);
const logOf = (log: string) => readFileSync(log, 'utf8');
const failureOf = (promise: Promise<unknown>) => promise.then(
  () => undefined,
  (error: unknown) => error as Error & { code?: string },
);

describe('omc acp --model', () => {
  useAcpEnv();

  it('sets the model config option when the agent has no session/set_model', async () => {
    const { cwd, log } = projectWithAlias(['--model-option']);

    expect(await run(cwd, 'provider/model/high')).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^config model provider\/model\/high$/m);
    expect(logOf(log)).not.toMatch(/^set_model /m);
  });

  it('sets the model through the config option when session/set_model rejects a plain name, with no failed attempt', async () => {
    const { cwd, log } = projectWithAlias(['--model-option', '--set-model', '--effort-model']);

    expect(await run(cwd, 'provider/model')).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^config model provider\/model$/m);
    expect(logOf(log)).not.toMatch(/^set_model /m);
  });

  it('sends a model[effort] name to session/set_model first, even when the agent offers a model config option', async () => {
    const { cwd, log } = projectWithAlias(['--model-option', '--set-model', '--effort-model']);

    expect(await run(cwd, 'provider/model[high]')).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^set_model provider\/model\[high\]$/m);
    expect(logOf(log)).not.toMatch(/^config /m);
  });

  it('reports a model[effort] name the model config option refuses, when session/set_model is missing, before the prompt', async () => {
    const { cwd, log } = projectWithAlias(['--model-option']);

    const failure = await failureOf(run(cwd, 'provider/model[high]'));
    expect(failure).toMatchObject({ code: 'ACP_MODEL_UNSUPPORTED' });
    expect(failure?.message).toContain('"provider/model[high]"');
    expect(failure?.message).toContain('not a config option value');
    expect(logOf(log)).toMatch(/^config model provider\/model\[high\]$/m);
    expect(logOf(log)).not.toContain('prompt ping');
  });

  it('uses the config option, not session/set_model, when the agent offers both', async () => {
    const { cwd, log } = projectWithAlias(['--model-option', '--set-model']);

    expect(await run(cwd, 'model/high')).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^config model model\/high$/m);
    expect(logOf(log)).not.toMatch(/^set_model /m);
  });

  it('sends session/set_model for an agent that has it and no model config option', async () => {
    const { cwd, log } = projectWithAlias(['--set-model']);

    expect(await run(cwd, 'model/high')).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^set_model model\/high$/m);
  });

  it('reports a model session/set_model rejects, when there is no model config option', async () => {
    const { cwd, log } = projectWithAlias(['--set-model']);

    const failure = await failureOf(run(cwd, 'nope'));
    expect(failure).toMatchObject({ code: 'ACP_MODEL_UNSUPPORTED' });
    expect(failure?.message).toContain('unknown model');
    expect(logOf(log)).not.toMatch(/^config /m);
  });

  it('reports a model the config option rejects, with the agent reason', async () => {
    const { cwd, log } = projectWithAlias(['--model-option']);

    const failure = await failureOf(run(cwd, 'nope'));
    expect(failure).toMatchObject({ code: 'ACP_MODEL_UNSUPPORTED' });
    expect(failure?.message).toContain('"nope"');
    expect(failure?.message).toContain('unknown model');
    expect(logOf(log)).not.toContain('prompt ping');
  });

  it('fails with ACP_MODEL_UNSUPPORTED for an agent with neither method, before the prompt', async () => {
    const { cwd, log } = projectWithAlias([]);

    await expect(run(cwd, 'provider/model')).rejects.toMatchObject({ code: 'ACP_MODEL_UNSUPPORTED' });
    expect(logOf(log)).not.toContain('prompt ping');
  });

  it('sends neither method when no --model is given', async () => {
    const { cwd, log } = projectWithAlias(['--model-option', '--set-model']);

    expect(await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping'])).toEqual(['pong']);
    expect(logOf(log)).not.toMatch(/^set_model /m);
    expect(logOf(log)).not.toMatch(/^config /m);
  });

  it.each(['1', '2'])('sets the model config option on a resumed session (protocol %s)', async (proto) => {
    const { cwd, log } = projectWithAlias(['--model-option', '--proto', proto]);
    const config = loadAcpConfig(cwd);
    const connection = await AcpConnection.open({
      spec: resolveAgentSpec(config, 'stub'),
      cwd,
      onUpdate: () => undefined,
      permission: permissionContext(config, true),
    });
    try {
      await connection.resumeSession('agent-s1', cwd);
      await connection.setModel('agent-s1', 'provider/model');
    } finally {
      await connection.close();
    }

    expect(logOf(log)).toMatch(/^config model provider\/model$/m);
  });
});

describe('default opencode adapter', () => {
  useAcpEnv();

  let savedHome: string | undefined;
  beforeEach(() => {
    savedHome = process.env.OMC_HOME;
    // An empty user config directory, so the user's own acp.agents never applies.
    process.env.OMC_HOME = mkdtempSync(join(tmpdir(), 'omc-acp-home-'));
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
  });

  it('runs the installed opencode with acp, as a built-in adapter', () => {
    const { cwd } = projectWithAlias([]);

    expect(loadAcpConfig(cwd).agents.opencode).toEqual({ command: 'opencode', args: ['acp'], envAllow: [], origin: 'default' });
  });
});

describe('a missing opencode program', () => {
  useAcpEnv();

  let saved: { home?: string; path?: string; pathext?: string };
  let userRoot = '';
  beforeEach(() => {
    saved = { home: process.env.OMC_HOME, path: process.env.PATH, pathext: process.env.PATHEXT };
    userRoot = mkdtempSync(join(tmpdir(), 'omc-acp-home-'));
    process.env.OMC_HOME = userRoot;
    // An empty directory: no opencode on PATH.
    process.env.PATH = mkdtempSync(join(tmpdir(), 'omc-acp-path-'));
    process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
  });
  afterEach(() => {
    const restore = (name: 'OMC_HOME' | 'PATH' | 'PATHEXT', value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore('OMC_HOME', saved.home);
    restore('PATH', saved.path);
    restore('PATHEXT', saved.pathext);
  });

  it('fails before the start, naming the program and the two ways out', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-acp-noprog-'));

    const failure = await failureOf(runAcp(['run', 'opencode', '--cwd', cwd, '--task', 'ping']));
    expect(failure).toMatchObject({ code: 'ACP_ADAPTER_FAILED' });
    expect(failure?.message).toContain('"opencode" is not on PATH');
    expect(failure?.message).toContain('Install it');
    expect(failure?.message).toContain('acp.agents');
  });

  it('fails the same way on win32, with the stubbed platform', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-acp-noprog-win-'));
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const failure = await failureOf(runAcp(['run', 'opencode', '--cwd', cwd, '--task', 'ping']));
      expect(failure).toMatchObject({ code: 'ACP_ADAPTER_FAILED' });
      expect(failure?.message).toContain('"opencode" is not on PATH');
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it('uses the user entry for opencode when the program is not on PATH', async () => {
    const { cwd, log } = projectWithAlias([]);
    writeFileSync(
      join(userRoot, 'config.json'),
      JSON.stringify({ acp: { agents: { opencode: { command: process.execPath, args: [STUB, '--log', log] } } } }),
    );

    expect(await runAcp(['run', 'opencode', '--cwd', cwd, '--task', 'ping'])).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^prompt ping$/m);
  });
});

describe('programOnPath', () => {
  it('finds a program on a POSIX PATH and not a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-acp-bin-'));
    writeFileSync(join(dir, 'opencode'), '');

    expect(programOnPath('opencode', '/', { PATH: dir }, 'linux')).toBe(true);
    expect(programOnPath('opencode', '/', { PATH: join(dir, 'missing') }, 'linux')).toBe(false);
  });

  it('finds a PATHEXT launcher on win32 and not a missing one', () => {
    const dir = 'C:\\omc-tools';
    const onDisk = new Set([win32.join(dir, 'opencode.CMD')]);
    const isFile = (file: string) => onDisk.has(file);

    expect(programOnPath('opencode', 'C:\\work', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32', isFile)).toBe(true);
    expect(programOnPath('opencode', 'C:\\work', { PATH: 'C:\\empty', PATHEXT: '.EXE;.CMD' }, 'win32', isFile)).toBe(false);
  });
});
