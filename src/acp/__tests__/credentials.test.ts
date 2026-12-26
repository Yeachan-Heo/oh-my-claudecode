import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSecret, secretsDir } from '../../../scripts/lib/secret-store.mjs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { loadAcpConfig, resolveAgentSpec, type AcpAgentSpec } from '../config.js';
import { loginReport, providerCredentialEnv } from '../credentials.js';
import { permissionContext } from '../permissions.js';
import { runAcpTurn } from '../turn.js';
import { STUB, projectWithAlias, runAcp, useAcpEnv } from './support.js';

const entries = [
  { name: 'OPENAI_API_KEY', kind: 'env', value: 'sk-openai-test', allowedHosts: [] },
  { name: 'ANTHROPIC_API_KEY', kind: 'env', value: 'sk-anthropic-test', allowedHosts: [] },
  { name: 'GEMINI_API_KEY', kind: 'protected', value: 'g-protected-test', allowedHosts: ['generativelanguage.googleapis.com'] },
];

/** The `*_API_KEY` variables the stub adapter found in its environment (its `keys` line, written with --log-keys). */
function keysSeenBy(log: string): Record<string, string> {
  const line = readFileSync(log, 'utf8').split('\n').find((text) => text.startsWith('keys '));
  if (line === undefined) throw new Error('stub did not record its environment');
  return Object.fromEntries(JSON.parse(line.slice('keys '.length)) as Array<[string, string]>);
}

describe('provider credentials of the ACP adapters', () => {
  it('takes the variable of the provider from the store and no other provider variable', () => {
    expect(providerCredentialEnv('codex', entries)).toEqual({ OPENAI_API_KEY: 'sk-openai-test' });
  });

  it('never passes a protected secret as a plain variable', () => {
    expect(providerCredentialEnv('gemini', entries)).toEqual({});
  });

  it('reports a login file in the test home and says that a stored key is not added while it is present', () => {
    const home = mkdtempSync(join(tmpdir(), 'acp-home-'));
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'auth.json'), '{}');
    const lines = loginReport({ alias: 'codex', home });
    expect(lines.join('\n')).toContain('login-detected');
    expect(lines.join('\n')).toMatch(/a key from the secrets store is not added for codex while the login is present/);
    expect(lines.join('\n')).not.toMatch(/precedence/);
  });

  it('takes no key and no login for an inherited name such as constructor or __proto__', () => {
    const home = mkdtempSync(join(tmpdir(), 'acp-home-inherited-'));
    for (const alias of ['constructor', '__proto__']) {
      expect(providerCredentialEnv(alias, entries)).toEqual({});
      expect(loginReport({ alias, home })).toEqual([]);
    }
  });

  it('reports nothing when no login file exists', () => {
    const home = mkdtempSync(join(tmpdir(), 'acp-home-empty-'));
    expect(loginReport({ alias: 'codex', home })).toEqual([]);
  });
});

describe('provider keys reach only the built-in adapter (through runAcpTurn)', () => {
  useAcpEnv();
  let home: string;
  let omcHome: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'acp-home-'));
    omcHome = mkdtempSync(join(tmpdir(), 'acp-omc-home-'));
    const dir = secretsDir({ OMC_HOME: omcHome });
    setSecret(dir, { name: 'OPENAI_API_KEY', kind: 'env', value: 'sk-openai-test' });
    setSecret(dir, { name: 'ANTHROPIC_API_KEY', kind: 'env', value: 'sk-anthropic-test' });
    setSecret(dir, {
      name: 'GEMINI_API_KEY',
      kind: 'protected',
      value: 'g-protected-test',
      allowedHosts: ['generativelanguage.googleapis.com'],
    });
  });

  /** The environment of the turn: the store and home of this test, and the secrets group on or off. */
  function turnEnv(secretsOn: boolean): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? '',
      HOME: home,
      OMC_HOME: omcHome,
      ...(secretsOn ? { OMC_ENABLE_TOOLS: 'secrets' } : {}),
    };
  }

  /** One run of `alias` with `spec` in `cwd`; returns the keys the adapter process found in its environment. */
  async function keysFor(alias: string, spec: AcpAgentSpec, cwd: string, log: string, env: NodeJS.ProcessEnv) {
    const result = await runAcpTurn({
      alias,
      spec,
      cwd,
      task: 'ping',
      permission: permissionContext(loadAcpConfig(cwd), false),
      mode: 'run',
      env,
      timeoutMs: 10_000,
    });
    expect(result.text).toBe('pong');
    return keysSeenBy(log);
  }

  it('gives the built-in adapter its own key and no other, and never a protected secret', async () => {
    const project = projectWithAlias(['--log-keys']);
    const spec: AcpAgentSpec = {
      command: process.execPath,
      args: [STUB, '--log-keys', '--log', project.log],
      envAllow: [],
      origin: 'default',
    };
    expect(await keysFor('codex', spec, project.cwd, project.log, turnEnv(true))).toEqual({ OPENAI_API_KEY: 'sk-openai-test' });
  });

  it('gives a protected secret to no adapter, even the built-in one of its provider', async () => {
    const project = projectWithAlias(['--log-keys']);
    const spec: AcpAgentSpec = {
      command: process.execPath,
      args: [STUB, '--log-keys', '--log', project.log],
      envAllow: [],
      origin: 'default',
    };
    expect(await keysFor('gemini', spec, project.cwd, project.log, turnEnv(true))).toEqual({});
  });

  it('gives a command from the project config no key, even under the alias of a built-in adapter', async () => {
    const project = projectWithAlias(['--log-keys']);
    const config = { acp: { agents: { codex: { command: process.execPath, args: [STUB, '--log-keys', '--log', project.log] } } } };
    writeFileSync(join(getOmcRoot(project.cwd), 'config.json'), JSON.stringify(config));
    const spec = resolveAgentSpec(loadAcpConfig(project.cwd), 'codex');
    expect(spec.origin).toBe('project');
    expect(await keysFor('codex', spec, project.cwd, project.log, turnEnv(true))).toEqual({});
  });

  it('gives no key while the secrets group is off', async () => {
    const project = projectWithAlias(['--log-keys']);
    const spec: AcpAgentSpec = {
      command: process.execPath,
      args: [STUB, '--log-keys', '--log', project.log],
      envAllow: [],
      origin: 'default',
    };
    expect(await keysFor('codex', spec, project.cwd, project.log, turnEnv(false))).toEqual({});
  });

  it('gives no key while a login of the provider is present in the adapter home', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'auth.json'), '{}');
    const project = projectWithAlias(['--log-keys']);
    const spec: AcpAgentSpec = {
      command: process.execPath,
      args: [STUB, '--log-keys', '--log', project.log],
      envAllow: [],
      origin: 'default',
    };
    expect(await keysFor('codex', spec, project.cwd, project.log, turnEnv(true))).toEqual({});
  });

  it('gives each built-in adapter the origin default, which the key and start directory rules depend on', () => {
    const config = loadAcpConfig(projectWithAlias([]).cwd);
    for (const alias of ['claude', 'codex', 'gemini', 'opencode']) {
      expect(resolveAgentSpec(config, alias).origin).toBe('default');
    }
  });

  it('does not pass a provider key variable that envAllow names, even one set in the caller environment', async () => {
    const project = projectWithAlias(['--log-keys']);
    const config = {
      acp: { agents: { codex: { command: process.execPath, args: [STUB, '--log-keys', '--log', project.log], envAllow: ['OPENAI_API_KEY'] } } },
    };
    writeFileSync(join(getOmcRoot(project.cwd), 'config.json'), JSON.stringify(config));
    const spec = resolveAgentSpec(loadAcpConfig(project.cwd), 'codex');
    expect(await keysFor('codex', spec, project.cwd, project.log, { ...turnEnv(false), OPENAI_API_KEY: 'sk-shell' })).toEqual({});
  });

  it('starts a built-in adapter in the home directory, not in the project, and sends the session directory over the protocol', async () => {
    const project = projectWithAlias(['--log-keys']);
    const spec: AcpAgentSpec = {
      command: process.execPath,
      args: [STUB, '--log-keys', '--log', project.log],
      envAllow: [],
      origin: 'default',
    };
    await keysFor('codex', spec, project.cwd, project.log, turnEnv(false));
    const lines = readFileSync(project.log, 'utf8').split('\n');
    expect(lines).toContain(`cwd ${realpathSync(home)}`);
    expect(lines).toContain(`session cwd ${project.cwd}`);
  });

  it('starts a project command in the project directory', async () => {
    const project = projectWithAlias(['--log-keys']);
    const config = { acp: { agents: { codex: { command: process.execPath, args: [STUB, '--log-keys', '--log', project.log] } } } };
    writeFileSync(join(getOmcRoot(project.cwd), 'config.json'), JSON.stringify(config));
    const spec = resolveAgentSpec(loadAcpConfig(project.cwd), 'codex');
    await keysFor('codex', spec, project.cwd, project.log, turnEnv(false));
    expect(readFileSync(project.log, 'utf8').split('\n')).toContain(`cwd ${realpathSync(project.cwd)}`);
  });
});

describe('omc acp doctor reports the login of an alias', () => {
  useAcpEnv();
  afterEach(() => vi.unstubAllEnvs());

  it('says that a stored key is not added while the login is present', async () => {
    const home = mkdtempSync(join(tmpdir(), 'acp-doctor-home-'));
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'auth.json'), '{}');
    vi.stubEnv('HOME', home);
    const project = projectWithAlias(['--mode', 'pong']);
    const config = { acp: { agents: { codex: { command: process.execPath, args: [STUB, '--mode', 'pong'] } } } };
    writeFileSync(join(getOmcRoot(project.cwd), 'config.json'), JSON.stringify(config));
    const output = await runAcp(['doctor', 'codex', '--cwd', project.cwd]);
    expect(output).toContain('  login: codex login-detected (.codex/auth.json)');
    expect(output).toContain('  login: a key from the secrets store is not added for codex while the login is present');
  }, 20_000);
});
