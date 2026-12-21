import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { readSession, saveSession, type SessionRecord } from '../registry.js';
import { processStartedAt } from '../process-identity.js';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

const MINUTE = 60_000;

/** A detached process standing for an adapter: its own process group, as the client starts adapters. */
function adapterStandIn(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid!;
}

/** A pid of a process that has exited, so nothing owns it. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function running(cwd: string, id: string, fields: Partial<SessionRecord>): SessionRecord {
  const old = new Date(Date.now() - 20 * MINUTE).toISOString();
  return {
    id,
    alias: 'stub',
    cwd,
    mode: 'session',
    status: 'running',
    createdAt: old,
    updatedAt: old,
    ...fields,
  };
}

/** Kills a stand-in's process group; a group that is already gone is fine. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

// The start time of an adapter comes from `ps -o lstart=` (process-identity.ts): without ps the reap cannot tell the stand-ins apart.
const PS_AVAILABLE = processStartedAt(process.pid) !== undefined;

describe.skipIf(!PS_AVAILABLE)('omc acp doctor --reap', () => {
  useAcpEnv();

  it('stops the adapter of a record whose owner is gone and that has not been updated for 15 minutes', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const adapter = adapterStandIn();
    try {
      saveSession(running(cwd, 'acp-orphan', { ownerPid: await deadPid(), adapterPid: adapter, adapterStartedAt: processStartedAt(adapter) }));

      const output = await runAcp(['doctor', '--reap', '--cwd', cwd]);

      expect(output).toContain('reaped: acp-orphan');
      expect(isAlive(adapter)).toBe(false);
      const after = await runAcp(['sessions', '--cwd', cwd]);
      expect(after[0]).toContain('\tclosed\t');
    } finally {
      killGroup(adapter);
    }
  }, 20_000);

  it('keeps the pid of an adapter it cannot identify, does not signal it, and says it is not stopped', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const adapter = adapterStandIn();
    try {
      saveSession(running(cwd, 'acp-unknown', { ownerPid: await deadPid(), adapterPid: adapter }));

      const output = await runAcp(['doctor', '--reap', '--cwd', cwd]);

      expect(output).toContain(`closed, adapter not stopped (pid ${adapter}): acp-unknown`);
      expect(isAlive(adapter)).toBe(true);
      expect(readSession(cwd, 'acp-unknown')?.adapterPid).toBe(adapter);
    } finally {
      killGroup(adapter);
    }
  }, 20_000);

  it('leaves a record that was updated within 15 minutes', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const adapter = adapterStandIn();
    const recent = new Date().toISOString();
    saveSession(running(cwd, 'acp-recent', { ownerPid: await deadPid(), adapterPid: adapter, updatedAt: recent }));
    try {
      const output = await runAcp(['doctor', '--reap', '--cwd', cwd]);

      expect(output).toContain('reaped: none');
      expect(isAlive(adapter)).toBe(true);
    } finally {
      process.kill(-adapter, 'SIGKILL');
    }
  }, 20_000);

  it('closes a record whose adapter pid now belongs to another process, and does not signal that process', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const other = adapterStandIn();
    // The record names a start time that the live process does not have: the pid was handed to another process.
    saveSession(running(cwd, 'acp-recycled', { ownerPid: await deadPid(), adapterPid: other, adapterStartedAt: 'Mon Jan  1 00:00:00 1990' }));
    try {
      const output = await runAcp(['doctor', '--reap', '--cwd', cwd]);

      expect(output).toContain('reaped: acp-recycled');
      expect(isAlive(other)).toBe(true);
      const after = await runAcp(['sessions', '--cwd', cwd]);
      expect(after[0]).toContain('\tclosed\t');
    } finally {
      try {
        process.kill(-other, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }, 20_000);

  it('leaves a record whose owner process is still alive', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const adapter = adapterStandIn();
    saveSession(running(cwd, 'acp-owned', { ownerPid: process.pid, adapterPid: adapter }));
    try {
      const output = await runAcp(['doctor', '--reap', '--cwd', cwd]);

      expect(output).toContain('reaped: none');
      expect(isAlive(adapter)).toBe(true);
    } finally {
      process.kill(-adapter, 'SIGKILL');
    }
  }, 20_000);
});

describe('omc acp doctor', () => {
  useAcpEnv();

  it('prints each alias command, its --version, and what the target resolves to', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const output = await runAcp(['doctor', 'stub', '--cwd', cwd]);

    expect(output[0]).toMatch(/^stub: .+stub-agent\.mjs/);
    expect(output[1]).toMatch(/^ {2}--version: /);
    expect(output[2]).toContain('Unable to resolve session target');
  }, 20_000);
});
