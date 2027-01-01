// The sweep of abandoned leftovers: teams whose leader session is gone, and owned processes left behind as orphans. Each cycle
// judges every candidate from fresh reads and records the verdict in the abandoned state. Only `stop` mode acts, and only after
// the grace period: a team is put to sleep when it is proven idle, a process is stopped when it is proven stoppable. `unknown`,
// a busy verdict, and a state file that cannot be read never allow an action.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listOwned, type OwnedProcess } from '../../../scripts/lib/owned-processes.mjs';
import { stopOwnedRecord, type StopResult } from '../../cli/commands/doctor-processes.js';
import { acquireFileLock, releaseFileLock } from '../../lib/file-lock.js';
import { listLocalTeams, type LocalTeam } from '../../team/local-teams.js';
import { sleepTeam, type SleepTeamOptions, type SleepTeamResult } from '../../team/team-sleep.js';
import type { TeamConfig, TeamLeaderProcess } from '../../team/types.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import {
  assessLeader,
  assessOwned,
  assessTeams,
  confirmTeamIdle,
  type LeaderAssessment,
  type OwnedAssessment,
  type TeamAssessment,
} from './assess.js';
import {
  abandonedStateFile,
  readAbandonedState,
  updateAbandonedState,
  type AbandonedItem,
  type AbandonedState,
} from './state.js';

const CLEANUP_ENV = 'OMC_ABANDONED_CLEANUP';
const GRACE_ENV = 'OMC_ABANDONED_GRACE_MINUTES';
const MODE_FILE = 'cleanup-mode';
const DEFAULT_GRACE_MINUTES = 30;
const MIN_GRACE_MINUTES = 5;
const MAX_GRACE_MINUTES = 1440;
const MINUTE_MS = 60_000;
/** The longest wait between two cycles; a shorter one ends at the grace deadline of a waiting entry. */
const CYCLE_MS = 5 * MINUTE_MS;
/** A sweep ends this long after it started, whatever is still pending. */
const LIFETIME_MS = 24 * 60 * MINUTE_MS;
/** Retries of a team sleep that stopped only some of its workers. The attempt after the last retry is refused. */
const PARTIAL_RETRIES = 3;
/** Refusals after which the leader or the team has moved on, so the entry is dropped without a message. */
const DROPPING_REFUSALS = new Set([
  'leader_changed', 'leader_alive', 'already_asleep', 'team_not_active', 'instance_mismatch', 'earlier_boot',
]);
/** Refusals that leave the entry waiting for the next cycle. */
const WAITING_REFUSALS = new Set(['leader_unknown', 'team_mutation_busy']);
/** The kinds of owned process that assessOwned judges. Any other kind is never a candidate. */
const PROCESS_KINDS = new Set(['lsp', 'council', 'ask', 'infer']);

export interface SweepSettings {
  mode: 'report' | 'stop';
  /** How long a leftover is watched after it is first seen before it may be acted on. */
  graceMs: number;
}

/** Every read and action the sweep makes. The defaults use the live host; tests substitute each one. */
export interface SweepDeps {
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** Waits between two cycles. */
  wait?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** The file the session start writes the setting to; the global one by default. */
  modeFile?: string;
  /** The abandoned state file; the global one by default. */
  stateFile?: string;
  /** The lock that allows one sweep per computer; the global one by default. */
  lockFile?: string;
  /** Whether the module that runs the sweep is still installed. */
  moduleExists?: () => boolean;
  listTeams?: () => Promise<LocalTeam[]>;
  listProcesses?: () => OwnedProcess[];
  assessLeader?: (config: TeamConfig) => Promise<LeaderAssessment>;
  assessTeams?: (teams: LocalTeam[]) => Promise<Map<string, TeamAssessment>>;
  assessProcess?: (record: OwnedProcess) => Promise<OwnedAssessment>;
  confirmIdle?: (config: TeamConfig, cwd: string) => Promise<boolean>;
  sleep?: (teamName: string, cwd: string, options: SleepTeamOptions) => Promise<SleepTeamResult>;
  stopProcess?: (pid: string, options: { strict: boolean }) => Promise<StopResult>;
}

interface BaseCandidate {
  key: string;
  name: string;
  cwd: string;
  cause: string;
  evidence: string;
  firstSeen: string;
}

interface TeamCandidate extends BaseCandidate {
  kind: 'team';
  team: LocalTeam;
  instanceId: string;
  leaderSession: string;
  leaderProcess: TeamLeaderProcess;
}

interface ProcessCandidate extends BaseCandidate {
  kind: 'process';
  record: OwnedProcess;
}

type Candidate = TeamCandidate | ProcessCandidate;

/** What one cycle found: the entries to keep as they are, and the leftovers to judge. Everything else is dropped. */
interface Collected {
  kept: AbandonedItem[];
  candidates: Candidate[];
}

/** The file the session start writes the setting to: `report`, `stop` or `off`. Its state directory is the one of the sweep. */
export function abandonedModeFile(): string {
  return getGlobalOmcStatePath('abandoned', MODE_FILE);
}

/**
 * The settings the file mode, the environment and the platform give; null when the sweep is off. A file mode (read by the sweep from the
 * mode file) wins over the environment, so a detached sweep follows the setting of the session that started it. Windows is `report` only.
 */
export function sweepSettings(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fileMode: 'report' | 'stop' | 'off' | null = null,
): SweepSettings | null {
  const cleanup = fileMode ?? cleanupMode(env[CLEANUP_ENV]);
  if (cleanup === null || cleanup === 'off') return null;
  return { mode: platform === 'win32' ? 'report' : cleanup, graceMs: graceMinutes(env[GRACE_ENV]) * MINUTE_MS };
}

function cleanupMode(value: string | undefined): 'report' | 'stop' | null {
  return value === 'report' || value === 'stop' ? value : null;
}

/** The mode the mode file holds, or null when the file is missing, cannot be read, or holds another word. */
function readModeFile(file: string): 'report' | 'stop' | 'off' | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
  return text === 'report' || text === 'stop' || text === 'off' ? text : null;
}

function graceMinutes(value: string | undefined): number {
  const text = value ?? '';
  if (!/^\d+$/.test(text)) return DEFAULT_GRACE_MINUTES;
  const minutes = Number(text);
  return minutes >= MIN_GRACE_MINUTES && minutes <= MAX_GRACE_MINUTES ? minutes : DEFAULT_GRACE_MINUTES;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function moduleFileExists(): boolean {
  return existsSync(fileURLToPath(import.meta.url));
}

function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The settings read now: the mode file first, then the environment the sweep was started with. */
function currentSettings(d: Required<SweepDeps>): SweepSettings | null {
  return sweepSettings(d.env, d.platform, readModeFile(d.modeFile));
}

function resolveDeps(deps: SweepDeps): Required<SweepDeps> {
  return {
    now: deps.now ?? Date.now,
    wait: deps.wait ?? sleepFor,
    env: deps.env ?? process.env,
    platform: deps.platform ?? process.platform,
    modeFile: deps.modeFile ?? abandonedModeFile(),
    stateFile: deps.stateFile ?? abandonedStateFile(),
    lockFile: deps.lockFile ?? getGlobalOmcStatePath('abandoned', 'sweep.lock'),
    moduleExists: deps.moduleExists ?? moduleFileExists,
    listTeams: deps.listTeams ?? (() => listLocalTeams()),
    listProcesses: deps.listProcesses ?? (() => listOwned().processes),
    assessLeader: deps.assessLeader ?? ((config) => assessLeader(config)),
    assessTeams: deps.assessTeams ?? ((teams) => assessTeams(teams)),
    assessProcess: deps.assessProcess ?? ((record) => assessOwned(record)),
    confirmIdle: deps.confirmIdle ?? ((config, cwd) => confirmTeamIdle(config, cwd)),
    sleep: deps.sleep ?? sleepTeam,
    stopProcess: deps.stopProcess ?? stopOwnedRecord,
  };
}

/** The cause of a team entry: a dead leader, or a leader that cannot be read. No other reason makes an entry. */
function leaderCause(leader: LeaderAssessment): 'leader_dead' | 'leader_unknown' | null {
  if (leader.state === 'dead') return 'leader_dead';
  if (leader.state === 'unknown' && (leader.reason === 'unreadable' || leader.reason === 'sessions_unreadable')) return 'leader_unknown';
  return null;
}

/** The time the entry was first seen: kept while its cause holds, restarted when the cause changes or the stored time is in the future. */
function firstSeenOf(old: AbandonedItem | undefined, cause: string, now: number): string {
  if (old === undefined || old.cause !== cause || Date.parse(old.first_seen_at) > now) return iso(now);
  return old.first_seen_at;
}

/** How many sleeps of this team stopped only part of it so far, read from the waiting entry the last one left. */
function partialCount(old: AbandonedItem | undefined, cause: string): number {
  if (old === undefined || old.cause !== cause || old.state !== 'waiting') return 0;
  const match = /^partial:(\d+)$/.exec(old.evidence);
  return match ? Number(match[1]) : 0;
}

async function addTeam(team: LocalTeam, stored: ReadonlyMap<string, AbandonedItem>, now: number, d: Required<SweepDeps>, out: Collected): Promise<void> {
  const leaderProcess = team.config.leader_process;
  const leaderSession = team.config.leader_session_id;
  // A team without an instance id cannot be named to sleepTeam, and one without its leader record cannot be proven dead.
  if (team.instance_id === null || leaderProcess === undefined || leaderSession === undefined) return;
  const leader = await d.assessLeader(team.config);
  const cause = leaderCause(leader);
  // A live, resumable, ended or unjudgeable leader is no candidate: an entry for it is dropped without a message.
  if (cause === null) return;
  const key = `team:${team.instance_id}:${leaderProcess.pid}:${leaderProcess.start_identity}`;
  const old = stored.get(key);
  // A leader that cannot be read again leaves a dead leader's entry as it was, with its first_seen_at and its verdict.
  if (old?.cause === 'leader_dead' && cause === 'leader_unknown') {
    out.kept.push(old);
    return;
  }
  if (old !== undefined && old.cause === cause && (old.state === 'stopped' || old.state === 'refused')) {
    // A refused entry stays until it is reported and expires. A stopped team that is no longer asleep was woken, so its entry goes.
    if (old.state === 'refused' || team.config.sleep?.phase === 'asleep') out.kept.push(old);
    return;
  }
  out.candidates.push({
    kind: 'team',
    key,
    name: team.team_name,
    cwd: team.cwd,
    cause,
    evidence: `leader ${leader.reason}`,
    firstSeen: firstSeenOf(old, cause, now),
    team,
    instanceId: team.instance_id,
    leaderSession,
    leaderProcess,
  });
}

function isFinished(item: AbandonedItem): boolean {
  return item.state === 'stopped' || item.state === 'refused';
}

function addProcess(record: OwnedProcess, stored: ReadonlyMap<string, AbandonedItem>, now: number, out: Collected): void {
  if (record.state !== 'orphan' || !PROCESS_KINDS.has(record.kind)) return;
  const key = `process:${record.id}`;
  const old = stored.get(key);
  // A stopped or refused entry is kept by runAbandonedCycle and is never judged again.
  if (old !== undefined && isFinished(old)) return;
  out.candidates.push({
    kind: 'process',
    key,
    name: `${record.kind} process (pid ${record.pid})`,
    cwd: '',
    cause: 'orphan',
    evidence: `pid ${record.pid}`,
    firstSeen: firstSeenOf(old, 'orphan', now),
    record,
  });
}

function entry(c: Candidate, now: number, state: AbandonedState, evidence: string): AbandonedItem {
  return {
    key: c.key,
    kind: c.kind,
    name: c.name,
    cwd: c.cwd,
    first_seen_at: c.firstSeen,
    checked_at: iso(now),
    state,
    cause: c.cause,
    evidence,
    notified_state: null,
    notified_at: null,
  };
}

/**
 * The result of one sleep attempt, or null when the entry is dropped. The leader is read again right before the sleep: a leader that is
 * no longer dead keeps its team awake, and its waiting entry goes. A leader that cannot be read now keeps the entry as it was, waiting.
 */
async function sleepEntry(c: TeamCandidate, old: AbandonedItem | undefined, now: number, d: Required<SweepDeps>): Promise<AbandonedItem | null> {
  let result: SleepTeamResult;
  try {
    const leader = await d.assessLeader(c.team.config);
    if (leader.state === 'unknown') return old ?? entry(c, now, 'waiting', 'leader_unknown');
    if (leader.state !== 'dead') return null;
    result = await d.sleep(c.team.team_name, c.cwd, {
      instanceId: c.instanceId,
      reason: 'leader_gone',
      expectedLeader: { session_id: c.leaderSession, process: c.leaderProcess },
      confirmIdle: (config) => d.confirmIdle(config, c.cwd),
    });
  } catch {
    return entry(c, now, 'refused', 'error');
  }
  if (result.outcome === 'asleep') return entry(c, now, 'stopped', 'asleep');
  if (result.outcome === 'partial') {
    const count = partialCount(old, c.cause) + 1;
    return count > PARTIAL_RETRIES ? entry(c, now, 'refused', 'partial') : entry(c, now, 'waiting', `partial:${count}`);
  }
  const reason = result.reason ?? 'refused';
  if (DROPPING_REFUSALS.has(reason)) return null;
  if (reason === 'not_idle') return entry(c, now, 'busy', 'not_idle');
  if (WAITING_REFUSALS.has(reason)) return entry(c, now, 'waiting', reason);
  return entry(c, now, 'refused', reason);
}

async function decideTeam(
  c: TeamCandidate,
  old: AbandonedItem | undefined,
  settings: SweepSettings,
  verdicts: ReadonlyMap<string, TeamAssessment>,
  now: number,
  d: Required<SweepDeps>,
): Promise<AbandonedItem | null> {
  if (c.cause === 'leader_unknown') return entry(c, now, 'unknown', c.evidence);
  const verdict = verdicts.get(c.instanceId) ?? 'unknown';
  // Every worker has ended, so the team is over: no entry and no message, in either mode.
  if (verdict === 'ended') return null;
  if (verdict === 'busy') return entry(c, now, 'busy', 'workers busy');
  if (verdict !== 'idle') return entry(c, now, 'unknown', 'workers unknown');
  if (settings.mode === 'report') return entry(c, now, 'waiting', 'workers idle; report mode stops nothing');
  return sleepEntry(c, old, now, d);
}

async function decideProcess(c: ProcessCandidate, settings: SweepSettings, now: number, d: Required<SweepDeps>): Promise<AbandonedItem | null> {
  const verdict = await d.assessProcess(c.record);
  if (verdict === 'never') return null;
  if (verdict === 'busy') return entry(c, now, 'busy', `${c.evidence} is busy`);
  if (verdict === 'unknown') return entry(c, now, 'unknown', `${c.evidence} is unknown`);
  if (settings.mode === 'report') return entry(c, now, 'waiting', `${c.evidence} is stoppable; report mode stops nothing`);
  let result: StopResult;
  try {
    result = await d.stopProcess(String(c.record.pid), { strict: true });
  } catch {
    return entry(c, now, 'refused', 'error');
  }
  if (result.outcome === 'already-ended') return null;
  // Only a signal that ended the process counts as stopped; any other result is a refusal with its reason.
  return entry(c, now, result.outcome === 'signalled' && result.ended ? 'stopped' : 'refused', result.reason);
}

/** Runs one cycle: judges every candidate, acts on the due ones in `stop` mode, and writes the state. Returns the written entries. */
export async function runAbandonedCycle(settings: SweepSettings, deps: SweepDeps = {}): Promise<AbandonedItem[]> {
  const d = resolveDeps(deps);
  const now = d.now();
  // A state that cannot be read is empty, so every leftover starts its grace again and none is acted on at once.
  const stored = new Map(readAbandonedState(d.stateFile).items.map((item) => [item.key, item]));
  const out: Collected = { kept: [], candidates: [] };
  // A stopped or refused process entry stays as it is until state.ts drops it, whether or not its record is still listed.
  for (const item of stored.values()) {
    if (item.kind === 'process' && isFinished(item)) out.kept.push(item);
  }
  for (const team of await d.listTeams()) await addTeam(team, stored, now, d, out);
  for (const record of d.listProcesses()) addProcess(record, stored, now, out);

  const isDue = (c: Candidate): boolean => now - Date.parse(c.firstSeen) >= settings.graceMs;
  // One idle read for all due teams whose leader is dead, so they share one wait.
  const dueTeams = out.candidates.flatMap((c) => (c.kind === 'team' && c.cause === 'leader_dead' && isDue(c) ? [c.team] : []));
  const verdicts = dueTeams.length === 0 ? new Map<string, TeamAssessment>() : await d.assessTeams(dueTeams);

  const items = new Map<string, AbandonedItem>();
  for (const item of out.kept) items.set(item.key, item);
  // Each decision is written as soon as it is made, so a sleep or a stop is kept even when a later step of the cycle fails. The
  // candidates not judged yet keep their stored entries in that write. A write that cannot take the lock is retried by the final one.
  const save = (undecided: readonly Candidate[]): void => {
    const snapshot = new Map(items);
    for (const c of undecided) {
      const old = stored.get(c.key);
      if (old !== undefined) snapshot.set(c.key, old);
    }
    updateAbandonedState(() => [...snapshot.values()], now, { file: d.stateFile });
  };
  for (const [index, c] of out.candidates.entries()) {
    const old = stored.get(c.key);
    let item: AbandonedItem | null;
    if (!isDue(c)) item = entry(c, now, 'waiting', c.evidence);
    else if (c.kind === 'process') item = await decideProcess(c, settings, now, d);
    else item = await decideTeam(c, old, settings, verdicts, now, d);
    if (item !== null) items.set(item.key, item);
    save(out.candidates.slice(index + 1));
  }
  const written = updateAbandonedState(() => [...items.values()], now, { file: d.stateFile });
  if (!written.acquired) throw new Error('the abandoned state is locked by another process');
  return written.items;
}

const isPending = (item: AbandonedItem): boolean => item.state === 'waiting' || item.state === 'busy' || item.state === 'unknown';

/** The wait to the next cycle: CYCLE_MS, or sooner when a waiting entry reaches its grace deadline first. */
function nextDelayMs(items: readonly AbandonedItem[], now: number, graceMs: number): number {
  let delay = CYCLE_MS;
  for (const item of items) {
    if (item.state !== 'waiting') continue;
    const left = Date.parse(item.first_seen_at) + graceMs - now;
    if (left > 0 && left < delay) delay = left;
  }
  return delay;
}

/**
 * Runs the sweep until nothing is pending, the module is gone, or LIFETIME_MS has passed. One sweep runs per computer: a second one
 * finds the lock taken and returns. Does nothing unless the mode file, or without one OMC_ABANDONED_CLEANUP, is `report` or `stop`.
 */
export async function runAbandonedSweep(deps: SweepDeps = {}): Promise<void> {
  const d = resolveDeps(deps);
  if (currentSettings(d) === null) return;
  mkdirSync(dirname(d.lockFile), { recursive: true, mode: 0o700 });
  const lock = await acquireFileLock(d.lockFile);
  if (lock === null) return;
  try {
    const started = d.now();
    for (;;) {
      // The setting is read from the mode file before every cycle, so a change of it takes effect at the next one.
      const settings = currentSettings(d);
      if (settings === null || !d.moduleExists() || d.now() - started >= LIFETIME_MS) return;
      const items = await runAbandonedCycle(settings, d);
      if (!items.some(isPending)) return;
      await d.wait(nextDelayMs(items, d.now(), settings.graceMs));
    }
  } finally {
    releaseFileLock(lock);
  }
}
