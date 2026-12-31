import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpCommand } from '../../cli/commands/acp.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { adapterStartDir } from '../client.js';
import type { AcpAgentSpec } from '../config.js';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-agent.mjs');

function projectWithAlias(args: string[]): { cwd: string; log: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'omc-acp-'));
  const root = getOmcRoot(cwd);
  mkdirSync(root, { recursive: true });
  const log = join(cwd, 'stub.log');
  const config = { acp: { agents: { stub: { command: process.execPath, args: [STUB, ...args, '--log', log] } } } };
  writeFileSync(join(root, 'config.json'), JSON.stringify(config));
  return { cwd, log };
}

function jsonlEvents(cwd: string): Array<Record<string, unknown>> {
  const dir = join(getOmcRoot(cwd), 'state', 'acp');
  const file = readdirSync(dir).find((name) => name.endsWith('.jsonl'));
  if (!file) return [];
  return readFileSync(join(dir, file), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function adapterPid(log: string): number {
  const match = /^pid (\d+)/m.exec(readFileSync(log, 'utf8'));
  if (!match) throw new Error('stub did not record its pid');
  return Number(match[1]);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runAlias(cwd: string, extra: string[] = []): Promise<string[]> {
  const logged: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    logged.push(parts.map(String).join(' '));
  });
  try {
    await acpCommand().parseAsync(['run', 'stub', '--cwd', cwd, '--task', 'ping', ...extra], { from: 'user' });
  } finally {
    spy.mockRestore();
  }
  return logged;
}

describe('adapterStartDir', () => {
  const home = '/home/user';
  const projectCwd = '/work/repo';
  const spec = (origin: AcpAgentSpec['origin']): AcpAgentSpec => ({ command: 'npx', args: ['-y', 'some-adapter'], envAllow: [], origin });

  it('starts an adapter from the user config in the home directory, not in the project', () => {
    expect(adapterStartDir(spec('user'), projectCwd, home)).toBe(home);
  });

  it('starts a built-in adapter in the home directory', () => {
    expect(adapterStartDir(spec('default'), projectCwd, home)).toBe(home);
  });

  it('starts a project command in the project directory', () => {
    expect(adapterStartDir(spec('project'), projectCwd, home)).toBe(projectCwd);
  });
});

describe('omc acp run (end to end through the stub agent)', () => {
  let previousSwitch: string | undefined;
  let previousStateDir: string | undefined;
  let previousTrust: string | undefined;
  beforeEach(() => {
    previousSwitch = process.env.OMC_ACP;
    previousStateDir = process.env.OMC_STATE_DIR;
    previousTrust = process.env.OMC_TRUST_PROJECT_TOOLS;
    process.env.OMC_ACP = '1';
    // The user's consent to the project alias that projectWithAlias writes.
    process.env.OMC_TRUST_PROJECT_TOOLS = '1';
    // Isolates the state root: never the real ~/.omc.
    process.env.OMC_STATE_DIR = mkdtempSync(join(tmpdir(), 'omc-acp-state-'));
    process.exitCode = undefined;
  });
  afterEach(() => {
    if (previousSwitch === undefined) delete process.env.OMC_ACP;
    else process.env.OMC_ACP = previousSwitch;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    if (previousTrust === undefined) delete process.env.OMC_TRUST_PROJECT_TOOLS;
    else process.env.OMC_TRUST_PROJECT_TOOLS = previousTrust;
  });

  it('prints the agent reply, exits 0, stops the adapter and records session/update events in order', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    const output = await runAlias(cwd);

    expect(output).toEqual(['pong']);
    expect(process.exitCode ?? 0).toBe(0);
    const methods = jsonlEvents(cwd).map((event) => event.method);
    expect(methods).toEqual(['session/update']);
    expect(isAlive(adapterPid(log))).toBe(false);
  });

  it('fails with ACP_MESSAGE_TOO_LARGE when an incoming message exceeds 64 MiB and stops the adapter', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'large']);
    await expect(runAlias(cwd)).rejects.toThrow('ACP_MESSAGE_TOO_LARGE');
    expect(isAlive(adapterPid(log))).toBe(false);
  }, 60_000);

  it('accepts the same 70 MiB message when OMC_ACP_MAX_MESSAGE_BYTES=0 (no limit)', async () => {
    process.env.OMC_ACP_MAX_MESSAGE_BYTES = '0';
    try {
      const { cwd } = projectWithAlias(['--mode', 'large']);
      const output = await runAlias(cwd);
      expect(output).toHaveLength(1);
      expect(output[0]?.length).toBe(70 * 1024 * 1024);
    } finally {
      delete process.env.OMC_ACP_MAX_MESSAGE_BYTES;
    }
  }, 60_000);

  it('fails with the adapter stderr when the adapter exits during a prompt', async () => {
    const { cwd } = projectWithAlias(['--mode', 'crash']);
    await expect(runAlias(cwd)).rejects.toThrow('stub-boom');
  }, 20_000);

  it('rejects with ACP_CONFIG_INVALID before the adapter starts when OMC_ACP_MAX_MESSAGE_BYTES is invalid', async () => {
    process.env.OMC_ACP_MAX_MESSAGE_BYTES = 'many';
    try {
      const { cwd, log } = projectWithAlias(['--mode', 'pong']);
      await expect(runAlias(cwd)).rejects.toMatchObject({ code: 'ACP_CONFIG_INVALID' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(existsSync(log)).toBe(false);
    } finally {
      delete process.env.OMC_ACP_MAX_MESSAGE_BYTES;
    }
  }, 20_000);

  it.each(['abc', '0', '-1'])('rejects --timeout %s with ACP_CONFIG_INVALID and starts no adapter', async (timeout) => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    await expect(runAlias(cwd, ['--timeout', timeout])).rejects.toMatchObject({ code: 'ACP_CONFIG_INVALID' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(existsSync(log)).toBe(false);
  }, 20_000);

  it('fails with ACP_TURN_TIMEOUT when the adapter does not answer initialize within --timeout', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'silent']);
    await expect(runAlias(cwd, ['--timeout', '1'])).rejects.toMatchObject({ code: 'ACP_TURN_TIMEOUT' });
    expect(isAlive(adapterPid(log))).toBe(false);
  }, 20_000);

  it('rejects with ACP_ADAPTER_FAILED, and the process keeps running, when the adapter command does not exist', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-acp-missing-'));
    const root = getOmcRoot(cwd);
    mkdirSync(root, { recursive: true });
    const config = { acp: { agents: { stub: { command: 'omc-acp-no-such-command' } } } };
    writeFileSync(join(root, 'config.json'), JSON.stringify(config));

    const failure = await runAlias(cwd).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'ACP_ADAPTER_FAILED' });
    expect(String((failure as Error).message)).toContain('omc-acp-no-such-command');
  }, 30_000);
});
