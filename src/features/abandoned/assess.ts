// Read-only judgement of teams and owned processes that may have been left behind. Nothing here stops a process or
// changes a team: every function returns an assessment, and only `idle` (team) or `stoppable` (process) allows a caller
// to act later. `unknown` never allows it.
import type { OwnedProcess } from '../../../scripts/lib/owned-processes.mjs';
import { assignTrees, readProcessTable, type ProcessRow } from '../../platform/process-table.js';
import type { LocalTeam } from '../../team/local-teams.js';
import { readWorkerStatus } from '../../team/monitor.js';
import { configuredPaneOwnership } from '../../team/runtime-v2.js';
import { resolveRuntimeCliPath } from '../../team/runtime-owner-client.js';
import { classifyPane, observePane, paneAcceptsReply } from '../../team/pane-readiness.js';
import { describeTeamLeader, type TeamLeaderReaders } from '../../team/team-leader.js';
import { observeProcessIdentity, type ProcessIdentityObservation } from '../../team/team-owner-epoch.js';
import { teamListTasks } from '../../team/team-ops.js';
import { captureOwnedTeamPane } from '../../team/tmux-session.js';
import { loadWorkerLaunchAttempt, observeWorkerLaunchProvider, readWorkerLaunchProviderProcess } from '../../team/worker-launch-ack.js';
import type { TeamConfig, TeamTask, WorkerInfo, WorkerStatus } from '../../team/types.js';
import { listClaudeSessions, type CommandRunner } from './collect.js';

export type LeaderAssessment = { state: 'alive' | 'dead' | 'resumable' | 'ended' | 'unknown'; reason: string };
export type WorkerAssessment = 'idle' | 'busy' | 'unknown' | 'stopped';
export type TeamAssessment = 'idle' | 'busy' | 'unknown' | 'ended';
export type OwnedAssessment = 'stoppable' | 'busy' | 'unknown' | 'never';

/** The provider of a worker's launch and the process that is its root, whose tree is the one whose CPU time is read. */
export interface WorkerLaunch {
  state: 'alive' | 'dead' | 'unknown';
  root: number | null;
}

/** Every read the assessment makes. The defaults read the live host; tests substitute each one. */
export interface AssessDeps {
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** Waits for the given number of milliseconds. */
  wait?: (ms: number) => Promise<void>;
  /** Reads the process table; null when it cannot be read (always on Windows). */
  readTable?: () => Promise<Map<number, ProcessRow> | null>;
  /** Runs `claude agents`; see listClaudeSessions. */
  runner?: CommandRunner;
  /** The reads describeTeamLeader makes. */
  leaderReaders?: TeamLeaderReaders;
  /** The tasks of a team; null when they cannot be read. */
  listTasks?: (teamName: string, cwd: string) => Promise<TeamTask[] | null>;
  /** The state a worker writes for itself. */
  readStatus?: (teamName: string, workerName: string, cwd: string) => Promise<WorkerStatus['state']>;
  /** The text of a worker's pane; empty when it cannot be read. */
  readScreen?: (config: TeamConfig, worker: WorkerInfo) => Promise<string>;
  /** The provider state of a worker's launch. */
  readLaunch?: (config: TeamConfig, cwd: string, worker: WorkerInfo) => Promise<WorkerLaunch>;
  /** Whether the process `pid` still has the start identity `identity`. */
  observeIdentity?: (pid: number, identity: string) => ProcessIdentityObservation;
}

/** The window of two samples and the CPU time a team may use in it and still count as idle. */
const IDLE_WINDOW_MS = 60_000;
const IDLE_CPU_SECONDS = 1;

const OWNED_KINDS = new Set<string>(['lsp', 'council', 'ask', 'infer']);
const UNKNOWN_LAUNCH: WorkerLaunch = { state: 'unknown', root: null };
const TREE_KEY = 'tree';

/** What one probe of a worker found. `quiet` means nothing shows work yet: only two quiet samples can make it idle. */
type Verdict = 'stopped' | 'busy' | 'unknown' | 'quiet';

interface Sample {
  verdict: Verdict;
  /** The provider process of the launch; set only for a quiet sample. */
  root: number | null;
}

/** One process table read and the time right after it. */
interface Table {
  rows: Map<number, ProcessRow> | null;
  at: number;
}

interface Round {
  table: Table | null;
  samples: Map<string, Sample[]>;
}

interface Deps {
  now: () => number;
  wait: (ms: number) => Promise<void>;
  readTable: () => Promise<Map<number, ProcessRow> | null>;
  runner: CommandRunner | undefined;
  leaderReaders: TeamLeaderReaders | undefined;
  listTasks: (teamName: string, cwd: string) => Promise<TeamTask[] | null>;
  readStatus: (teamName: string, workerName: string, cwd: string) => Promise<WorkerStatus['state']>;
  readScreen: (config: TeamConfig, worker: WorkerInfo) => Promise<string>;
  readLaunch: (config: TeamConfig, cwd: string, worker: WorkerInfo) => Promise<WorkerLaunch>;
  observeIdentity: (pid: number, identity: string) => ProcessIdentityObservation;
}

function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listTasksOf(teamName: string, cwd: string): Promise<TeamTask[] | null> {
  try {
    return await teamListTasks(teamName, cwd);
  } catch {
    return null;
  }
}

async function readStatusOf(teamName: string, workerName: string, cwd: string): Promise<WorkerStatus['state']> {
  try {
    return (await readWorkerStatus(teamName, workerName, cwd)).state;
  } catch {
    return 'unknown';
  }
}

async function readScreenOf(config: TeamConfig, worker: WorkerInfo): Promise<string> {
  const ownership = configuredPaneOwnership(config, worker);
  return ownership === null ? '' : captureOwnedTeamPane(ownership);
}

async function readLaunchOf(config: TeamConfig, cwd: string, worker: WorkerInfo): Promise<WorkerLaunch> {
  const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
  if (!worker.pane_id || !provider || !worker.launch_attempt_id || !config.instance_id) return UNKNOWN_LAUNCH;
  const attempt = await loadWorkerLaunchAttempt({
    cwd,
    teamName: config.name,
    workerName: worker.name,
    instanceId: config.instance_id,
    paneId: worker.pane_id,
    provider,
    attemptId: worker.launch_attempt_id,
    runtimeCliPath: resolveRuntimeCliPath(),
  });
  if (!attempt) return UNKNOWN_LAUNCH;
  const state = await observeWorkerLaunchProvider(attempt);
  if (state !== 'alive') return { state, root: null };
  const providerProcess = await readWorkerLaunchProviderProcess(attempt);
  return { state, root: providerProcess?.pid ?? null };
}

function depsOf(deps: AssessDeps): Deps {
  return {
    now: deps.now ?? Date.now,
    wait: deps.wait ?? sleepFor,
    readTable: deps.readTable ?? (() => readProcessTable()),
    runner: deps.runner,
    leaderReaders: deps.leaderReaders,
    listTasks: deps.listTasks ?? listTasksOf,
    readStatus: deps.readStatus ?? readStatusOf,
    readScreen: deps.readScreen ?? readScreenOf,
    readLaunch: deps.readLaunch ?? readLaunchOf,
    observeIdentity: deps.observeIdentity
      ?? ((pid, identity) => observeProcessIdentity({ pid, process_started_at: identity })),
  };
}

function teamKey(team: LocalTeam): string {
  return team.instance_id ?? `${team.cwd}\0${team.team_name}`;
}

async function readTableAt(d: Deps): Promise<Table> {
  const rows = await d.readTable();
  return { rows, at: d.now() };
}

/**
 * CPU seconds the tree of `root` used between two reads. A root that the second read does not list, a process of the first read that
 * is gone from the tree, and a process new to the second read that is older than the window cannot be measured; each gives null. A
 * process that started in the window counts its whole CPU time. Null too when a CPU time is missing or went backwards.
 * A child that started and ended inside the window is not in either read; its CPU time reaches the tree through the childCpuSeconds
 * of the member that reaped it, so that gain is counted too. Where the host reports no child time it counts as 0.
 */
function treeCpuSeconds(
  before: ReadonlyMap<number, ProcessRow>,
  after: ReadonlyMap<number, ProcessRow>,
  root: number,
  elapsedMs: number,
): number | null {
  if (!(elapsedMs > 0)) return null;
  const firstTree = assignTrees(before, [{ key: TREE_KEY, pid: root }]).get(TREE_KEY) ?? [];
  const secondTree = assignTrees(after, [{ key: TREE_KEY, pid: root }]).get(TREE_KEY) ?? [];
  const inFirst = new Set(firstTree);
  const inSecond = new Set(secondTree);
  // An empty tree is no measurement: a root gone from both reads must not count as an idle tree.
  if (!inSecond.has(root)) return null;
  if (firstTree.some((pid) => !inSecond.has(pid))) return null;
  const elapsedSeconds = elapsedMs / 1000;
  let seconds = 0;
  for (const pid of secondTree) {
    const second = after.get(pid);
    if (second === undefined || second.cpuSeconds === null) return null;
    if (!inFirst.has(pid)) {
      if (second.ageSeconds > elapsedSeconds) return null;
      seconds += second.cpuSeconds + (second.childCpuSeconds ?? 0);
      continue;
    }
    const first = before.get(pid);
    if (first === undefined || first.cpuSeconds === null) return null;
    const gain = second.cpuSeconds - first.cpuSeconds;
    const childGain = (second.childCpuSeconds ?? 0) - (first.childCpuSeconds ?? 0);
    if (gain < 0 || childGain < 0) return null;
    seconds += gain + childGain;
  }
  return seconds;
}

/**
 * One probe of a worker, in order: the launch, the tasks and the status, the pane. The launch and the tasks decide first; a
 * pane that shows a busy or a trust screen is busy, a screen that cannot be read is unknown, and a screen that takes a reply is
 * quiet. Whether the quiet worker is idle is decided by the caller from two samples. Never throws.
 */
async function probeWorker(
  config: TeamConfig,
  teamName: string,
  cwd: string,
  worker: WorkerInfo,
  tasks: TeamTask[] | null,
  d: Deps,
): Promise<Sample> {
  try {
    // A parked worker without its pane runs nothing, unless its cleanup is still pending. A worker never launched runs nothing too.
    if (!worker.pane_id) {
      const stopped = worker.parked !== undefined ? worker.parked.cleanup_pending !== true : worker.launch_attempt_id === undefined;
      return { verdict: stopped ? 'stopped' : 'unknown', root: null };
    }
    const launch = await d.readLaunch(config, cwd, worker);
    if (launch.state === 'dead') return { verdict: 'stopped', root: null };
    if (launch.state !== 'alive') return { verdict: 'unknown', root: null };
    if (tasks === null) return { verdict: 'unknown', root: null };
    if (tasks.some((task) => task.owner === worker.name && task.status === 'in_progress')) return { verdict: 'busy', root: null };
    if ((await d.readStatus(teamName, worker.name, cwd)) === 'working') return { verdict: 'busy', root: null };

    const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
    const screen = await d.readScreen(config, worker);
    const kind = classifyPane(observePane(screen, provider)).kind;
    if (kind === 'trust' || kind === 'busy') return { verdict: 'busy', root: null };
    if (kind !== 'idle') return { verdict: 'unknown', root: null };
    // A choice dialog or an open question takes the reply as its answer, so the worker is not idle.
    if (!paneAcceptsReply(screen, false, provider)) return { verdict: 'busy', root: null };
    return { verdict: 'quiet', root: launch.root };
  } catch {
    return { verdict: 'unknown', root: null };
  }
}

/** One sample of every team: the process table is read once for all of them, then each team's tasks and workers. */
async function sampleRound(teams: readonly LocalTeam[], d: Deps): Promise<Round> {
  const table = await readTableAt(d);
  const tasks = await Promise.all(teams.map((team) => d.listTasks(team.team_name, team.cwd)));
  const samples = await Promise.all(
    teams.map((team, index) => Promise.all(
      team.config.workers.map((worker) => probeWorker(team.config, team.team_name, team.cwd, worker, tasks[index] ?? null, d)),
    )),
  );
  return { table, samples: new Map(teams.map((team, index): [string, Sample[]] => [teamKey(team), samples[index]])) };
}

/** The verdict of one worker from its two samples and the two process table reads around them. */
function combineWorker(first: Sample, second: Sample, before: Table | null, after: Table | null): WorkerAssessment {
  if (first.verdict === 'stopped' && second.verdict === 'stopped') return 'stopped';
  if (first.verdict === 'busy' || second.verdict === 'busy') return 'busy';
  if (first.verdict === 'unknown' || second.verdict === 'unknown') return 'unknown';
  // A worker that stopped between the two samples is not judged idle.
  if (first.verdict !== 'quiet' || second.verdict !== 'quiet') return 'unknown';
  const root = second.root;
  if (root === null || first.root !== root || !before || !after || !before.rows || !after.rows) return 'unknown';
  const seconds = treeCpuSeconds(before.rows, after.rows, root, after.at - before.at);
  if (seconds === null) return 'unknown';
  return seconds < IDLE_CPU_SECONDS ? 'idle' : 'busy';
}

function teamVerdict(workers: readonly WorkerAssessment[]): TeamAssessment {
  if (workers.every((worker) => worker === 'stopped')) return 'ended';
  if (workers.includes('busy')) return 'busy';
  if (workers.includes('unknown')) return 'unknown';
  return 'idle';
}

/**
 * The leader of a team. A leader dead of a restart has ended. A leader that died otherwise is alive when its session is listed with a
 * process, and resumable when it is a background session without one; an unreadable list is unknown.
 */
export async function assessLeader(config: TeamConfig, deps: AssessDeps = {}): Promise<LeaderAssessment> {
  const d = depsOf(deps);
  const described = describeTeamLeader(config, d.leaderReaders);
  if (described.state !== 'dead') return { state: described.state, reason: described.reason };
  if (described.reason === 'previous_boot') return { state: 'ended', reason: described.reason };
  const sessions = await listClaudeSessions(d.runner);
  if (sessions === null) return { state: 'unknown', reason: 'sessions_unreadable' };
  const sessionId = config.leader_session_id;
  if (sessionId !== undefined && sessions.running.has(sessionId)) return { state: 'alive', reason: 'running_session' };
  if (sessionId !== undefined && sessions.resumable.has(sessionId)) return { state: 'resumable', reason: 'background_session' };
  return { state: 'dead', reason: described.reason };
}

/**
 * The idle state of the teams whose leader is dead. Each team is read twice, IDLE_WINDOW_MS apart, with one shared wait for all of
 * them. The caller passes only teams whose leader is dead. The map is keyed by instance_id, or by cwd and name for a team that has none.
 */
export async function assessTeams(teams: LocalTeam[], deps: AssessDeps = {}): Promise<Map<string, TeamAssessment>> {
  const d = depsOf(deps);
  if (teams.length === 0) return new Map();
  const first = await sampleRound(teams, d);
  await d.wait(IDLE_WINDOW_MS);
  const second = await sampleRound(teams, d);
  const result = new Map<string, TeamAssessment>();
  for (const team of teams) {
    const key = teamKey(team);
    const before = first.samples.get(key) ?? [];
    const after = second.samples.get(key) ?? [];
    const workers = team.config.workers.map((_worker, index) =>
      combineWorker(before[index], after[index], first.table, second.table));
    result.set(key, teamVerdict(workers));
  }
  return result;
}

/**
 * Whether a team that is not awake is idle right now, read once without a wait and without any lock. Only the workers' tasks,
 * status and panes are read. True when every worker is stopped or quiet, false otherwise and on any error. `cwd` is the folder
 * the team belongs to; a TeamConfig does not name it.
 */
export async function confirmTeamIdle(config: TeamConfig, cwd: string, deps: AssessDeps = {}): Promise<boolean> {
  const d = depsOf(deps);
  try {
    const tasks = await d.listTasks(config.name, cwd);
    const samples = await Promise.all(
      config.workers.map((worker) => probeWorker(config, config.name, cwd, worker, tasks, d)),
    );
    return samples.every((sample) => sample.verdict === 'stopped' || sample.verdict === 'quiet');
  } catch {
    return false;
  }
}

async function languageServerVerdict(pid: number, d: Deps): Promise<OwnedAssessment> {
  const before = await readTableAt(d);
  if (before.rows === null) return 'unknown';
  await d.wait(IDLE_WINDOW_MS);
  const after = await readTableAt(d);
  if (after.rows === null) return 'unknown';
  const seconds = treeCpuSeconds(before.rows, after.rows, pid, after.at - before.at);
  if (seconds === null) return 'unknown';
  return seconds < IDLE_CPU_SECONDS ? 'stoppable' : 'busy';
}

/**
 * Whether a registered process may be stopped. Only an orphan whose identity still matches and whose registering process is proven dead
 * can be stoppable, and only by its kind: a language server with little CPU use, or a council seat, ask or infer after its deadline.
 * Every other kind is never, and a process whose registering process is alive is busy.
 */
export async function assessOwned(record: OwnedProcess, deps: AssessDeps = {}): Promise<OwnedAssessment> {
  const d = depsOf(deps);
  if (!OWNED_KINDS.has(record.kind)) return 'never';
  if (record.state === 'running') return 'busy';
  // listOwned reads a record of another PID namespace as unknown, so an orphan here belongs to this namespace.
  if (record.state !== 'orphan' || record.strictStart === null || record.parentStrictStart === null) return 'unknown';
  if (d.observeIdentity(record.pid, record.strictStart) !== 'matching') return 'unknown';
  if (d.observeIdentity(record.parentPid, record.parentStrictStart) !== 'dead') return 'unknown';
  if (record.kind === 'lsp') return languageServerVerdict(record.pid, d);
  if (record.deadlineAt === null) return 'unknown';
  const deadline = Date.parse(record.deadlineAt);
  if (!Number.isFinite(deadline)) return 'unknown';
  return d.now() < deadline ? 'busy' : 'stoppable';
}
