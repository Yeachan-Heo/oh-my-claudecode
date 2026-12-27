import { execFileSync, spawn } from 'node:child_process';
import { afterEach, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpCommand } from '../../cli/commands/acp.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export const STUB = join(import.meta.dirname, 'fixtures', 'stub-agent.mjs');

export interface StubProject {
  cwd: string;
  log: string;
}

/**
 * A project whose acp.agents.stub runs the stub agent with `args`. `acp` holds extra keys of the acp
 * config (permissions, nonInteractivePermissions).
 */
export function projectWithAlias(args: string[], acp: Record<string, unknown> = {}): StubProject {
  return writeAliasProject(mkdtempSync(join(tmpdir(), 'omc-acp-')), args, acp);
}

/**
 * projectWithAlias in a fresh git repository, with OMC_STATE_DIR removed: the state root is the repository's own .omc, as for a user
 * without a centralized state directory. Restored by useAcpEnv.
 */
export function gitProjectWithAlias(args: string[], acp: Record<string, unknown> = {}): StubProject {
  delete process.env.OMC_STATE_DIR;
  const cwd = mkdtempSync(join(tmpdir(), 'omc-acp-git-'));
  execFileSync('git', ['init', '-q'], { cwd, stdio: 'ignore' });
  return writeAliasProject(cwd, args, acp);
}

function writeAliasProject(cwd: string, args: string[], acp: Record<string, unknown>): StubProject {
  const root = getOmcRoot(cwd);
  mkdirSync(root, { recursive: true });
  const log = join(cwd, 'stub.log');
  const config = { acp: { ...acp, agents: { stub: { command: process.execPath, args: [STUB, ...args, '--log', log] } } } };
  writeFileSync(join(root, 'config.json'), JSON.stringify(config));
  return { cwd, log };
}

/** A path inside a fresh temporary directory, for files the stub writes when a permission is granted. */
export function freshPath(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'omc-acp-out-')), name);
}

export function jsonlEvents(cwd: string): Array<Record<string, unknown>> {
  const dir = join(getOmcRoot(cwd), 'state', 'acp');
  const file = readdirSync(dir).find((name) => name.endsWith('.jsonl'));
  if (!file) return [];
  return readFileSync(join(dir, file), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function adapterPid(log: string): number {
  const match = /^pid (\d+)/m.exec(readFileSync(log, 'utf8'));
  if (!match) throw new Error('stub did not record its pid');
  return Number(match[1]);
}

/** A pid of a process that has exited, so nothing owns it. */
export async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Runs `omc acp <args>` in-process and returns what it printed with console.log. */
export async function runAcp(args: string[]): Promise<string[]> {
  const logged: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    logged.push(parts.map(String).join(' '));
  });
  try {
    await acpCommand().parseAsync(args, { from: 'user' });
  } finally {
    spy.mockRestore();
  }
  return logged;
}

/** Sets OMC_ACP=1 and an isolated state root for each test, and restores them afterwards. */
export function useAcpEnv(): void {
  let previousSwitch: string | undefined;
  let previousStateDir: string | undefined;
  let previousTrust: string | undefined;
  beforeEach(() => {
    previousSwitch = process.env.OMC_ACP;
    previousStateDir = process.env.OMC_STATE_DIR;
    previousTrust = process.env.OMC_TRUST_PROJECT_TOOLS;
    process.env.OMC_ACP = '1';
    // The user's consent to the aliases that projectWithAlias writes into the project.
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
    process.exitCode = undefined;
  });
}
