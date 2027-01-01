/**
 * Diagnostics for `omc acp doctor`: the adapter's --version, and reaping of orphaned adapters.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import type { AcpAgentSpec } from './config.js';
import { adapterEnv, adapterStartDir, resolveAdapterInvocation, type AdapterInvocation } from './client.js';
import { listSessions, removeControlSocket, saveSessionIn, touch, type SessionRecord } from './registry.js';
import { processStartedAt } from './process-identity.js';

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
    const env = adapterEnv(spec.envAllow);
    let invocation: AdapterInvocation;
    try {
      invocation = resolveAdapterInvocation(spec.command, [...spec.args, '--version'], process.platform, env);
    } catch (error) {
      resolve(`failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const child = spawn(invocation.command, invocation.args, {
      cwd: adapterStartDir(spec, undefined, homedir()),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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

export interface ReapResult {
  /** Ids of the records closed. */
  reaped: string[];
  /** Records closed whose adapter is still running, but cannot be identified (no start time was saved): the pid is kept in the record. */
  unstopped: Array<{ id: string; pid: number }>;
}

/**
 * Stops the adapters of orphaned records: status running, the turn's owner process gone, and not updated for
 * REAP_AGE_MS. The record is closed. An adapter that is still running but has no saved start time cannot be told from a reused pid,
 * so it is not signalled: its pid stays in the record and the result names it.
 */
export async function reapOrphans(cwd: string, now: number = Date.now()): Promise<ReapResult> {
  const result: ReapResult = { reaped: [], unstopped: [] };
  for (const record of listSessions(cwd)) {
    if (record.status !== 'running') continue;
    if (record.ownerPid !== undefined && isPidAlive(record.ownerPid)) continue;
    if (now - Date.parse(record.updatedAt) < REAP_AGE_MS) continue;
    const unidentified =
      record.adapterPid !== undefined && record.adapterStartedAt === undefined && isPidAlive(record.adapterPid);
    if (isRecordedAdapterAlive(record)) {
      signalGroup(record.adapterPid!, 'SIGTERM');
      await waitForExit(record.adapterPid!, REAP_ESCALATION_MS);
      if (isRecordedAdapterAlive(record)) signalGroup(record.adapterPid!, 'SIGKILL');
    }
    removeControlSocket(cwd, record);
    const next = { ...record, status: 'closed' as const };
    delete next.ownerPid;
    delete next.adapterPid;
    delete next.adapterStartedAt;
    delete next.controlEndpoint;
    if (unidentified) next.adapterPid = record.adapterPid;
    // The record goes back where it was listed from, whatever record.cwd says.
    saveSessionIn(cwd, touch(next));
    if (unidentified) result.unstopped.push({ id: record.id, pid: record.adapterPid! });
    else result.reaped.push(record.id);
  }
  return result;
}

/**
 * The record's adapter is still running, and its pid is still that adapter: the start time saved with the turn matches. A pid
 * handed to another process, or a record without a start time, is never signalled; the record is closed all the same.
 */
function isRecordedAdapterAlive(record: SessionRecord): boolean {
  if (record.adapterPid === undefined || record.adapterStartedAt === undefined) return false;
  return isPidAlive(record.adapterPid) && processStartedAt(record.adapterPid) === record.adapterStartedAt;
}

async function waitForExit(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
