/**
 * Model selection and the default OpenCode adapter. OpenCode 2 has no session/set_model: its model is a session config option.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AcpConnection } from '../client.js';
import { loadAcpConfig, resolveAgentSpec } from '../config.js';
import { permissionContext } from '../permissions.js';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

const run = (cwd: string, model: string) => runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping', '--model', model]);
const logOf = (log: string) => readFileSync(log, 'utf8');

describe('omc acp --model', () => {
  useAcpEnv();

  it('sets the model config option when the agent has no session/set_model', async () => {
    const { cwd, log } = projectWithAlias(['--model-option']);

    expect(await run(cwd, 'provider/model/high')).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^config model provider\/model\/high$/m);
  });

  it('keeps session/set_model for an agent that has it, also when it offers a model config option', async () => {
    const { cwd, log } = projectWithAlias(['--model-option', '--set-model']);

    expect(await run(cwd, 'model/high')).toEqual(['pong']);
    expect(logOf(log)).toMatch(/^set_model model\/high$/m);
    expect(logOf(log)).not.toMatch(/^config /m);
  });

  it('reports a rejected session/set_model without trying the config option', async () => {
    const { cwd, log } = projectWithAlias(['--model-option', '--set-model']);

    await expect(run(cwd, 'nope')).rejects.toMatchObject({ code: 'ACP_MODEL_UNSUPPORTED' });
    expect(logOf(log)).not.toMatch(/^config /m);
  });

  it.each([
    ['a value the config option rejects', ['--model-option']],
    ['an agent with neither method', []],
  ])('fails with ACP_MODEL_UNSUPPORTED for %s', async (_name, args) => {
    const { cwd, log } = projectWithAlias(args);

    await expect(run(cwd, 'nope')).rejects.toMatchObject({ code: 'ACP_MODEL_UNSUPPORTED' });
    expect(logOf(log)).not.toContain('prompt ping');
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

  it('runs the installed opencode, so its version matches its own database', () => {
    const { cwd } = projectWithAlias([]);

    expect(loadAcpConfig(cwd).agents.opencode).toEqual({ command: 'opencode', args: ['acp'], envAllow: [] });
  });
});
