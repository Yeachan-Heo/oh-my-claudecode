import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOmcSession, type OmcSession, type PluginConfig } from '../index.js';

const contextPrefix = 'OMC SDK cwd fixture';
const contextA = `${contextPrefix} A`;
const contextB = `${contextPrefix} B`;
const contextParent = `${contextPrefix} parent`;
const configB: PluginConfig = {
  agents: { executor: { model: 'sonnet' } },
  permissions: { allowBash: false, maxBackgroundTasks: 3 },
};

function writeProjectConfig(projectDir: string, config: PluginConfig): void {
  const configDir = join(projectDir, '.claude');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'omc.jsonc'), JSON.stringify(config));
}

function expectExecutorModel(session: OmcSession, model: string): void {
  expect(session.config.agents?.executor?.model).toBe(model);
  expect(session.queryOptions.options.agents.executor.model).toBe(model);
}

describe('createOmcSession workingDirectory', () => {
  const originalCwd = process.cwd();
  let workspace: string;
  let projectA: string;
  let projectB: string;
  let userConfigDir: string;

  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sdk-cwd-')));
    projectA = join(workspace, 'A');
    projectB = join(workspace, 'B');
    userConfigDir = join(workspace, 'config');
    vi.stubEnv('XDG_CONFIG_HOME', userConfigDir);
    vi.stubEnv('APPDATA', userConfigDir);
    vi.stubEnv('OMC_ROUTING_FORCE_INHERIT', 'false');
    writeProjectConfig(projectA, { agents: { executor: { model: 'haiku' } } });
    writeProjectConfig(projectB, configB);
    writeFileSync(join(projectA, 'CLAUDE.md'), contextA);
    writeFileSync(join(projectB, 'CLAUDE.md'), contextB);
    writeFileSync(join(workspace, 'AGENTS.md'), contextParent);
    process.chdir(projectA);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  function expectLocation(session: OmcSession, projectDir: string): void {
    expect(session.queryOptions.options.cwd).toBe(projectDir);
    expect(session.state.contextFiles).toContain(join(projectDir, 'CLAUDE.md'));
    expect(process.cwd()).toBe(projectA);
  }

  it('keeps an absolute-path session and a default session tied to their own projects', () => {
    const sessionB = createOmcSession({ workingDirectory: projectB });
    const sessionA = createOmcSession();

    expectExecutorModel(sessionB, 'sonnet');
    expectLocation(sessionB, projectB);
    expect(sessionB.queryOptions.options.systemPrompt).toContain(contextB);
    expect(sessionB.queryOptions.options.systemPrompt).not.toContain(contextA);

    expectExecutorModel(sessionA, 'haiku');
    expectLocation(sessionA, projectA);
    expect(sessionA.queryOptions.options.systemPrompt).toContain(contextA);
    expect(sessionA.queryOptions.options.systemPrompt).not.toContain(contextB);
  });

  it('resolves a relative path from the caller and discovers its parent context', () => {
    const session = createOmcSession({ workingDirectory: join('..', 'B') });

    expectExecutorModel(session, 'sonnet');
    expectLocation(session, projectB);
    expect(session.state.contextFiles).toContain(join(workspace, 'AGENTS.md'));
    expect(session.queryOptions.options.systemPrompt).toContain(contextB);
    expect(session.queryOptions.options.systemPrompt).toContain(contextParent);
    expect(session.queryOptions.options.systemPrompt).not.toContain(contextA);
  });

  it('skips config files while still discovering and injecting target context', () => {
    writeFileSync(join(projectB, '.claude', 'omc.jsonc'), '{"autopilot":{"execution":"invalid"}}');
    expect(() => createOmcSession({ workingDirectory: projectB })).toThrow('autopilot.execution');

    const session = createOmcSession({ workingDirectory: projectB, skipConfigLoad: true });

    expect(session.config).toEqual({});
    expect(session.queryOptions.options.allowedTools).toContain('Bash');
    expectLocation(session, projectB);
    expect(session.queryOptions.options.systemPrompt).toContain(contextB);
  });

  it('preserves config precedence when options override the target project', () => {
    const userDir = join(userConfigDir, 'claude-omc');
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, 'config.jsonc'), JSON.stringify({
      permissions: { allowBash: true, allowEdit: false, maxBackgroundTasks: 2 },
    }));
    vi.stubEnv('OMC_MAX_BACKGROUND_TASKS', '4');
    const session = createOmcSession({
      workingDirectory: projectB,
      config: { agents: { executor: { model: 'opus' } } },
    });

    expectExecutorModel(session, 'opus');
    expect(session.config.permissions).toMatchObject({
      allowBash: false,
      allowEdit: false,
      allowWrite: true,
      maxBackgroundTasks: 4,
    });
    expectLocation(session, projectB);
    expect(session.queryOptions.options.systemPrompt).toContain(contextB);
  });

  it('keeps target context in session state when skipContextInjection is set', () => {
    const session = createOmcSession({ workingDirectory: projectB, skipContextInjection: true });

    expectExecutorModel(session, 'sonnet');
    expectLocation(session, projectB);
    expect(session.queryOptions.options.systemPrompt).not.toContain(contextPrefix);
  });

  it('honors the target config when it disables auto context injection', () => {
    writeProjectConfig(projectB, { ...configB, features: { autoContextInjection: false } });
    const session = createOmcSession({ workingDirectory: projectB });

    expectExecutorModel(session, 'sonnet');
    expectLocation(session, projectB);
    expect(session.queryOptions.options.systemPrompt).not.toContain(contextPrefix);
  });

  it.skipIf(process.platform === 'win32')('runs CodeGraph against the session project instead of the host cwd', async () => {
    const logFile = join(workspace, 'codegraph-calls.jsonl');
    const fakeCli = join(workspace, 'codegraph-fake');
    writeFileSync(
      fakeCli,
      `#!/usr/bin/env node\nconst fs = require('fs');\nfs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }) + '\\n');\nprocess.stdout.write(JSON.stringify({ initialized: true, projectPath: process.cwd(), fileCount: 0, nodeCount: 0, edgeCount: 0 }));\n`,
    );
    chmodSync(fakeCli, 0o755);
    vi.stubEnv('OMC_ENABLE_TOOLS', 'codegraph');
    vi.stubEnv('OMC_CODEGRAPH_BIN', fakeCli);
    vi.resetModules();

    const fresh = await import('../index.js');
    const sessionB = fresh.createOmcSession({ workingDirectory: projectB });
    const sessionA = fresh.createOmcSession();
    type SessionServer = {
      instance: {
        _registeredTools: Record<
          string,
          { handler: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }
        >;
      };
    };
    const callCodegraph = (session: { queryOptions: { options: { mcpServers: Record<string, unknown> } } }) => {
      const server = session.queryOptions.options.mcpServers['t'] as unknown as SessionServer;
      return server.instance._registeredTools.codegraph.handler({ op: 'status' });
    };

    expect((await callCodegraph(sessionB)).isError).toBeFalsy();
    expect((await callCodegraph(sessionA)).isError).toBeFalsy();

    const repo = join(workspace, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
    const subdir = join(repo, 'packages', 'sub');
    mkdirSync(subdir, { recursive: true });
    const sessionSubdir = fresh.createOmcSession({ workingDirectory: subdir });
    expect((await callCodegraph(sessionSubdir)).isError).toBeFalsy();

    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(calls).toEqual([
      { cwd: projectB, argv: ['status', projectB, '--json'] },
      { cwd: projectA, argv: ['status', projectA, '--json'] },
      { cwd: repo, argv: ['status', repo, '--json'] },
    ]);

    const invalidResult = await callCodegraph(
      fresh.createOmcSession({ workingDirectory: join(workspace, 'missing-dir') }),
    );
    expect(invalidResult.isError).toBe(true);
    expect(invalidResult.content[0].text).toContain("does not exist or is not accessible");
    expect(readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(3);
  });
});
