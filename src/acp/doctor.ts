/**
 * Diagnostics for `omc acp doctor`: the adapter's --version, and reaping of orphaned adapters.
 */
import { spawn } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import type { AcpAgentSpec } from './config.js';
import { adapterEnv } from './client.js';
import { listSessions, saveSession, socketPathFor, touch } from './registry.js';

const PROBE_TIMEOUT_MS = 10_000;
/** A record not updated for this long, whose owner process is gone, is an orphan. */
export const REAP_AGE_MS = 15 * 60_000;
const REAP_ESCALATION_MS = 2000;

/**
 * First line of `<adapter> --version`, or the reason it failed. The probe gets an empty stdin, runs in its own process
 * group, and that group is stopped after PROBE_TIMEOUT_MS.
 */
export function probeAdapter(spec: AcpAgentSpec): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(spec.command, [...spec.args, '--version'], {
      env: adapterEnv(spec.envAllow),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(process.platform === 'win32' ? {} : { detached: true }),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.end();
    const timer = setTimeout(() => {
      if (child.pid !== undefined) signalGroup(child.pid, 'SIGKILL');
      resolve(`failed: no answer within ${PROBE_TIMEOUT_MS} ms`);
    }, PROBE_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve(`failed: ${error.message}`);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim().split('\n')[0] || '(no output)');
      else resolve(`failed: ${stderr.trim().split('\n')[0] || `exit code ${code}`}`);
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Signals the adapter's process group (POSIX), or the adapter alone where groups do not exist. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, signal);
  } catch {
    // The group is already gone.
  }
}

/**
 * Stops the adapters of orphaned records: status running, the turn's owner process gone, and not updated for
 * REAP_AGE_MS. The record is closed. Returns the ids reaped.
 */
export async function reapOrphans(cwd: string, now: number = Date.now()): Promise<string[]> {
  const reaped: string[] = [];
  for (const record of listSessions(cwd)) {
    if (record.status !== 'running') continue;
    if (record.ownerPid !== undefined && isPidAlive(record.ownerPid)) continue;
    if (now - Date.parse(record.updatedAt) < REAP_AGE_MS) continue;
    if (record.adapterPid !== undefined && isPidAlive(record.adapterPid)) {
      signalGroup(record.adapterPid, 'SIGTERM');
      await waitForExit(record.adapterPid, REAP_ESCALATION_MS);
      if (isPidAlive(record.adapterPid)) signalGroup(record.adapterPid, 'SIGKILL');
    }
    if (record.mode === 'session') {
      const socket = socketPathFor(cwd, record.id);
      if (existsSync(socket)) unlinkSync(socket);
    }
    const next = { ...record, status: 'closed' as const };
    delete next.ownerPid;
    delete next.adapterPid;
    saveSession(touch(next));
    reaped.push(record.id);
  }
  return reaped;
}

async function waitForExit(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
