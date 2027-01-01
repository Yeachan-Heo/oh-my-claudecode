/**
 * The resources the agents on this computer use: each team worker and each Claude Code session, with the resident memory
 * and CPU of its process tree. Read-only; nothing is signalled. Every source is passed in, so the live readers are wired by
 * the caller and tests pass fakes.
 */

import { assignTrees, cpuPercent, type ProcessRow } from '../../platform/process-table.js';
import type { LocalTeam } from '../../team/local-teams.js';
import type { TeamTask, WorkerInfo } from '../../team/types.js';
import type { loadWorkerLaunchAttempt, WorkerLaunchAttempt } from '../../team/worker-launch-ack.js';
import type { ListedSession } from '../session-diagnosis/collect.js';

/** Gap between the two process-table readings that give the CPU percent. */
export const RESOURCE_SAMPLE_MS = 500;

export interface WorkerProviderProcess {
  pid: number;
  process_start_identity: string;
}

/** The lookup of loadWorkerLaunchAttempt. The live wiring adds the runtime CLI path it needs. */
export type WorkerAttemptLookup = Omit<Parameters<typeof loadWorkerLaunchAttempt>[0], 'runtimeCliPath'>;

type ProcessTable = ReadonlyMap<number, ProcessRow>;

export interface ResourceSources {
  /** The teams started on this computer (listLocalTeams). */
  listTeams: () => Promise<LocalTeam[]>;
  /** The tasks of a team (teamListTasks). */
  listTasks: (teamName: string, cwd: string) => Promise<TeamTask[]>;
  /** The launch attempt of a worker (loadWorkerLaunchAttempt). Null when it cannot be loaded. */
  loadAttempt: (lookup: WorkerAttemptLookup) => Promise<WorkerLaunchAttempt | null>;
  /** The provider process a launch attempt recorded. Null when none is recorded. */
  readProviderProcess: (attempt: WorkerLaunchAttempt) => Promise<WorkerProviderProcess | null>;
  /** The Claude Code sessions, or why they cannot be listed (listSessions). */
  listSessions: () => { sessions: ListedSession[] } | { error: string };
  /** The process table now (readProcessTable). Null when it cannot be read. */
  readTable: () => Promise<ProcessTable | null>;
  /** The start identity of a live process, or null (getProcessStartIdentitySync). */
  startIdentityOf: (pid: number) => string | null;
  sleep: (ms: number) => Promise<void>;
}

export type ResourceAgent =
  | { kind: 'session'; name: string | null; sessionId: string | null }
  | { kind: 'worker'; team: string; worker: string; provider: string | null };

export interface ResourceRow {
  /** Null when the process is not confirmed. */
  pid: number | null;
  agent: ResourceAgent;
  /** Subject of the in-progress task the worker owns; null for a session or when there is none. */
  task: string | null;
  /** Worktree, working directory or team directory; null for a session without a directory. */
  directory: string | null;
  /** Processes in the tree; null when not confirmed. */
  processes: number | null;
  /** Resident memory of the tree, in kB; null when not confirmed. */
  rssKb: number | null;
  /** CPU percent of one core over the sample interval; null when it cannot be measured. */
  cpuPercent: number | null;
  reason?: 'process not confirmed';
}

export interface ResourceReport {
  /** Largest resident memory first, then largest CPU. Rows that are not confirmed come last. */
  rows: ResourceRow[];
  /** Why the Claude sessions are not listed; null when they are. */
  sessionsError: string | null;
  /** False when the process table cannot be read; no row is listed then. */
  processTableAvailable: boolean;
}

type Provider = NonNullable<WorkerInfo['worker_cli']>;

interface Helper {
  team: LocalTeam;
  worker: WorkerInfo;
  provider: Provider | undefined;
  task: string | null;
  /** The process the launch attempt recorded; null when there is none. */
  proc: WorkerProviderProcess | null;
}

interface ConfirmedHelper {
  key: string;
  helper: Helper;
  pid: number;
}

interface Measure {
  processes: number;
  rssKb: number;
  cpuPercent: number | null;
}

/** Workers of every team, parked workers without a pane excepted (they are stopped). */
async function gatherHelpers(sources: ResourceSources): Promise<Helper[]> {
  const helpers: Helper[] = [];
  for (const team of await sources.listTeams()) {
    const tasks = await sources.listTasks(team.team_name, team.cwd).catch((): TeamTask[] => []);
    for (const worker of team.config.workers) {
      if (worker.parked && !worker.pane_id) continue;
      const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
      const task = tasks.find((t) => t.status === 'in_progress' && t.owner === worker.name)?.subject ?? null;
      const attempt = await loadAttemptFor(sources, team, worker, provider);
      const proc = attempt ? await sources.readProviderProcess(attempt).catch(() => null) : null;
      helpers.push({ team, worker, provider, task, proc });
    }
  }
  return helpers;
}

async function loadAttemptFor(
  sources: ResourceSources,
  team: LocalTeam,
  worker: WorkerInfo,
  provider: Provider | undefined,
): Promise<WorkerLaunchAttempt | null> {
  if (!team.instance_id || !worker.pane_id || !worker.launch_attempt_id || !provider) return null;
  return sources.loadAttempt({
    cwd: team.cwd,
    teamName: team.team_name,
    workerName: worker.name,
    instanceId: team.instance_id,
    paneId: worker.pane_id,
    provider,
    attemptId: worker.launch_attempt_id,
  }).catch(() => null);
}

function workerAgent(helper: Helper): ResourceAgent {
  return { kind: 'worker', team: helper.team.team_name, worker: helper.worker.name, provider: helper.provider ?? null };
}

function workerDirectory(helper: Helper): string {
  return helper.worker.worktree_path ?? helper.worker.working_dir ?? helper.team.cwd;
}

function measure(pids: number[], first: ProcessTable, second: ProcessTable, elapsedMs: number): Measure {
  let rssKb = 0;
  for (const pid of pids) rssKb += second.get(pid)?.rssKb ?? 0;
  return { processes: pids.length, rssKb, cpuPercent: cpuPercent(first, second, pids, elapsedMs) };
}

function byUsage(a: ResourceRow, b: ResourceRow): number {
  return (b.rssKb ?? -1) - (a.rssKb ?? -1) || (b.cpuPercent ?? -1) - (a.cpuPercent ?? -1);
}

/**
 * Two process-table readings one interval apart, the Claude sessions, and the team workers. A worker's PID counts only when
 * its start identity matches the one the launch recorded. A session that is the worker's process, or runs under it, is not a
 * row of its own: the worker's tree holds its processes.
 */
export async function collectResources(sources: ResourceSources): Promise<ResourceReport> {
  const helpers = await gatherHelpers(sources);
  const listing = sources.listSessions();
  const sessionsError = 'error' in listing ? listing.error : null;
  const listed = 'sessions' in listing ? listing.sessions : [];

  const first = await sources.readTable();
  if (first === null) return { rows: [], sessionsError, processTableAvailable: false };
  const sampledFrom = performance.now();
  await sources.sleep(RESOURCE_SAMPLE_MS);
  const second = await sources.readTable();
  if (second === null) return { rows: [], sessionsError, processTableAvailable: false };
  const elapsedMs = performance.now() - sampledFrom;

  const rows: ResourceRow[] = [];
  const confirmed: ConfirmedHelper[] = [];
  helpers.forEach((helper, index) => {
    const proc = helper.proc;
    if (proc === null || sources.startIdentityOf(proc.pid) !== proc.process_start_identity) {
      rows.push({
        pid: null,
        agent: workerAgent(helper),
        task: helper.task,
        directory: workerDirectory(helper),
        processes: null,
        rssKb: null,
        cpuPercent: null,
        reason: 'process not confirmed',
      });
      return;
    }
    if (second.has(proc.pid)) confirmed.push({ key: `worker-${index}`, helper, pid: proc.pid });
  });

  const workerRoots = confirmed.map(({ key, pid }) => ({ key, pid }));
  const claimedByWorkers = new Set([...assignTrees(second, workerRoots).values()].flat());
  const sessions = new Map<number, ListedSession>();
  for (const session of listed) {
    if (sessions.has(session.pid) || !second.has(session.pid) || claimedByWorkers.has(session.pid)) continue;
    sessions.set(session.pid, session);
  }
  const sessionRoots = [...sessions.keys()].map((pid) => ({ key: `session-${pid}`, pid }));
  const trees = assignTrees(second, [...workerRoots, ...sessionRoots]);

  for (const { key, helper, pid } of confirmed) {
    const m = measure(trees.get(key) ?? [], first, second, elapsedMs);
    rows.push({
      pid,
      agent: workerAgent(helper),
      task: helper.task,
      directory: workerDirectory(helper),
      processes: m.processes,
      rssKb: m.rssKb,
      cpuPercent: m.cpuPercent,
    });
  }
  for (const session of sessions.values()) {
    const m = measure(trees.get(`session-${session.pid}`) ?? [], first, second, elapsedMs);
    rows.push({
      pid: session.pid,
      agent: { kind: 'session', name: session.name ?? null, sessionId: session.sessionId ?? null },
      task: null,
      directory: session.cwd ?? null,
      processes: m.processes,
      rssKb: m.rssKb,
      cpuPercent: m.cpuPercent,
    });
  }

  rows.sort(byUsage);
  return { rows, sessionsError, processTableAvailable: true };
}
