/**
 * The leader's bridge to one remote worker. It keeps one ssh connection to the host's worker_sync for as long as the worker runs:
 * the leader's files and the replies to the worker's team API requests go out on it, and the host's files, requests and state come
 * back. A verdict is stored only after its commits are in the leader's repository; one whose branch cannot move yet is held and tried
 * again. A lost connection is opened again after a pause
 * that grows; a connection that a newer one superseded is not opened again. The sync ends when the worker has ended and the host has
 * nothing left to send, or when the host or the worker no longer matches the spec.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { loadSshHosts, sshTargetArgs, type SshHost } from '../lib/ssh-hosts.js';
import { getGitTopLevel } from '../lib/worktree-paths.js';
import { resolveOmcCliPrefix } from '../utils/omc-cli-rendering.js';
import type { TeamApiEnvelope } from './api-interop.js';
import { getBranchName } from './git-worktree.js';
import { isUndelivered } from './mailbox-unread.js';
import {
  applyRemoteApi,
  ensureRemoteLeases,
  type RemoteApiContext,
  type RemoteApiOutcome,
  type RemoteApiRequest,
} from './remote-api-apply.js';
import { continuesHead, fetchRemoteBranch, type RemoteBranchResult, type RemoteBranchSpec } from './remote-branch.js';
import { readRemoteSpec } from './remote-launch.js';
import { acceptHostFile, leaderFileMissing, leaderFilesFor, type LeaderFileCache, type RemoteTextRewrite } from './remote-leader-files.js';
import {
  readRemoteLink,
  writeRemoteLink,
  type DroppedVerdictRecord,
  type HeldVerdictRecord,
  type RejectedVerdictRecord,
  type RemoteLinkRecord,
} from './remote-link.js';
import { isWirePath, resolveInside, sha256Of } from './remote-files.js';
import { isRemoteHostFile, REMOTE_FILE_MAX_BYTES, type RemoteLaunchSpec } from './remote-protocol.js';
import { SSH_LIFE_ARGS, transfer, type TransferReply } from './remote-transfer.js';
import {
  API_MAX_BYTES,
  encodeLine,
  encodeParts,
  HOST_JSON_MAX_BYTES,
  LineReader,
  parseWireLine,
  PartJoiner,
  PROVIDER_STATE_MAX_BYTES,
  type PartFields,
  type WireLine,
  type WireState,
} from './remote-sync-wire.js';
import { teamStateRoot } from './state-paths.js';
import { teamListMailbox, teamReadConfig, teamSendMessage } from './team-ops.js';
import type { WorkerInfo } from './types.js';
import { generateMailboxTriggerMessage, generateTriggerMessage } from './worker-bootstrap.js';

export { fetchRemoteBranch } from './remote-branch.js';
export { transfer } from './remote-transfer.js';

/** The clock the sync reads and waits on. Tests replace it; the default is the system clock. */
export interface BridgeClock {
  now(): number;
  /** Runs `callback` once after `ms` milliseconds. Returns the function that cancels it. */
  setTimer(callback: () => void, ms: number): () => void;
}

/** A lost connection: the attempt that failed, the pause before the next attempt, and the reason it was lost. */
export interface BridgeRetry {
  attempt: number;
  delayMs: number;
  message: string;
}

export interface SyncRemoteWorkerOptions {
  /** The leader's working directory. The team state and the ssh host registry are found from it. */
  cwd: string;
  /** The run drains the worker's work: the worker may not claim tasks through the leader. */
  untilDrained?: boolean;
  /** The most milliseconds without progress before the sync fails. Absent, the sync has no limit. */
  timeoutMs?: number;
  /** Called once, after the first sync: when the host has stored every start file and leader file. */
  onFirstSync?: () => void;
  /** Called each time a connection is lost, before the pause that precedes the next attempt. */
  onRetry?: (retry: BridgeRetry) => void;
  /**
   * Called with the reason each time a verdict is held: its branch could not be moved, the host reported no head, or its history was rewritten
   * since it was held. Called again on each failed retry.
   */
  onHeld?: (reason: string) => void;
  /** Stops the sync when aborted: the connection and the timers are closed, and the sync rejects with an `aborted` RemoteError. */
  signal?: AbortSignal;
  clock?: BridgeClock;
  /** The launch attempt of the panel that runs the sync. Absent, the panel's environment is read, then the team config. */
  launchAttemptId?: string;
  /** Called after the first state of each connection: the host has answered on it. */
  onConnected?: () => void;
  /**
   * The run of an agent of another launch attempt that the host reported alive when the panel started it. Undefined until the start has
   * answered, and undefined when the start found no such agent.
   */
  adoptedRun?: () => { run: number; attempt: string } | undefined;
}

const PING_MS = 15_000;
const SCAN_MS = 1_000;
const LEASE_MS = 5 * 60_000;
const KILL_AFTER_MS = 5_000;
const PROBE_TIMEOUT_MS = 60_000;
const OUT_TIMEOUT_MS = 10 * 60_000;
/** How long a connection must stay up before its lost-connection attempts start again from the first pause. */
const STABLE_MS = 60_000;
/** The host's error codes that refuse the sync for good. Any other host error is a fault that the next connection may not have. */
const FATAL_HOST_CODES: ReadonlySet<string> = new Set(['bad_request', 'host_id_invalid', 'op_not_allowed', 'unsupported_op', 'worker_not_found']);
const STDERR_MAX_CHARS = 2048;
/** The exit reason of an agent that ended on its own; any other reason is kept as the link's last error. */
const AGENT_EXITED_REASON = 'agent_exited';
const LOG_FILE = 'remote.log';
const LOG_MAX_BYTES = 1024 * 1024;
const REMOTE_CLI_PREFIX = 'omc';
const VERDICT_NAME = /^verdict(?:-[^/]*-[^/]*)?\.json$/;
/** The team member that the leader's messages come from: the mailbox of the worker gets its messages under this name. */
const LEADER_WORKER = 'leader-fixed';
/** How many refused verdicts and how many dropped verdicts the link keeps, each. The oldest is forgotten first. */
const VERDICT_RECORDS_MAX = 16;
const SYSTEM_CLOCK: BridgeClock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

type HostLine<E extends WireLine['event']> = Extract<WireLine, { event: E }>;
/** A team API request of the host that is held until it is applied. */
type HeldApi = RemoteApiRequest;
/** Host lines that name a file or a removal. They are applied only once the host state has arrived. */
type HostFileLine = HostLine<'file' | 'out' | 'gone'>;
/** The last state line of the host, with the leader's clock at the moment it arrived. */
type HostState = WireState & { received_ms: number };
/** A held verdict: the sha256 of its version and the head it was held at (empty when the host had reported none). */
interface HeldVerdict {
  /** Absent for a verdict restored from the link, until the host sends its bytes again. */
  bytes?: Buffer;
  sha256: string;
  head: string;
}
/**
 * A refused verdict: the sha256 of its version and the reason it was refused for. `head` is the head the verdict was held at, set only when the
 * refusal depends on the repository; a refusal of the bytes has none and is kept for the same bytes.
 */
interface RefusedVerdict {
  sha256: string;
  reason: string;
  head?: string;
}
/** A dropped verdict: the sha256 of its version, empty when the host refused it and the version is not known, and the reason. */
interface DroppedVerdict {
  sha256: string;
  reason: string;
}

const fatalErrors = new WeakSet<Error>();

/** A host line that ends the sync: it is read as it arrives, ahead of the steps that wait in the queue. */
function urgentHostError(text: string): RemoteError | undefined {
  if (!text.includes('"superseded"') && !text.includes('"error"')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.event === 'superseded') return fatal('superseded', 'a newer connection to the worker took over');
  if (value.event !== 'error') return undefined;
  const code = typeof value.code === 'string' ? value.code : 'host_refused';
  const message = typeof value.message === 'string' ? value.message : 'the host refused the sync';
  return FATAL_HOST_CODES.has(code) ? fatal(code, message) : new RemoteError(code, message);
}

/** An error that ends the sync for good: the connection is not opened again. */
function fatal(code: string, message: string): RemoteError {
  const error = new RemoteError(code, message);
  fatalErrors.add(error);
  return error;
}

function isFatal(error: unknown): boolean {
  return error instanceof Error && fatalErrors.has(error);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new RemoteError('bad_line', 'a line is not valid JSON');
  }
}

/** The pause before the attempt that follows `attempt` failed attempts in a row: 1, 2, 4, 8 and 16 seconds, then 30. */
function retryDelay(attempt: number): number {
  return attempt <= 5 ? 1000 * 2 ** (attempt - 1) : 30_000;
}

/** The exit code of the agent. A record without a code, such as a signal, is a failure. */
function exitCodeOf(exit: WireState['exit']): number {
  if (exit === undefined) return 0;
  return exit.code ?? 1;
}

/** A run has started when the host reports a run number and a launch attempt; run 0 with an empty attempt names no run. */
function runStarted(state: WireState): boolean {
  return state.run > 0 && state.launch_attempt_id !== '';
}

function verdictPath(worker: string, path: string): boolean {
  const prefix = `workers/${worker}/`;
  return path.startsWith(prefix) && VERDICT_NAME.test(path.slice(prefix.length));
}

function fileLimit(path: string): number {
  return path.endsWith('/provider-state.json') ? PROVIDER_STATE_MAX_BYTES : HOST_JSON_MAX_BYTES;
}

function parseArgs(bytes: Buffer): Record<string, unknown> {
  const value = parseJson(bytes.toString('utf8'));
  if (!isRecord(value)) throw fatal('bad_api', 'a team API request is not a JSON object');
  return value;
}

interface RemoteWorker {
  info: WorkerInfo;
  /** The workspace the worker works in on the host. */
  workspace: string;
  /** The leader's repository, where the worker branch and its refs live. The spec's repo is a path on the host and is not used for it. */
  repo: string;
}

/** The worker of the team that this spec describes. Any other worker, or a worker that is not remote, is a mismatch. */
async function readWorker(spec: RemoteLaunchSpec, cwd: string): Promise<RemoteWorker> {
  const config = await teamReadConfig(spec.team, cwd);
  if (config === null) throw fatal('team_missing', 'the team of this worker has no state in the leader');
  const info = config.workers.find((entry) => entry.name === spec.worker);
  const remote = info?.remote;
  if (info === undefined || remote === undefined || remote.host !== spec.host || remote.worker_id !== spec.worker_id) {
    throw fatal('worker_mismatch', 'the worker of the team is not this remote worker');
  }
  return { info, workspace: remote.workspace, repo: config.leader_cwd ?? cwd };
}

/** Resolves when the child has exited. The input is closed first, so the host ends the connection; the child is killed when it lingers. */
function closeGracefully(child: ChildProcessWithoutNullStreams, clock: BridgeClock): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const kill = clock.setTimer(() => child.kill(), KILL_AFTER_MS);
    child.once('close', () => {
      kill();
      resolve();
    });
    child.stdin.end();
  });
}

/** Puts `value` under `path` as the newest entry of `map`. Past VERDICT_RECORDS_MAX entries, the oldest entry is forgotten. */
function keepNewest<V>(map: Map<string, V>, path: string, value: V): void {
  map.delete(path);
  map.set(path, value);
  if (map.size <= VERDICT_RECORDS_MAX) return;
  const oldest = map.keys().next();
  if (!oldest.done) map.delete(oldest.value);
}

class RemoteBridge {
  readonly done: Promise<number>;
  private readonly spec: RemoteLaunchSpec;
  private readonly host: SshHost;
  private readonly cwd: string;
  private readonly untilDrained: boolean;
  private readonly timeoutMs: number | undefined;
  private readonly firstSyncCallback: (() => void) | undefined;
  private readonly connectedCallback: (() => void) | undefined;
  private readonly launchAttemptOption: string | undefined;
  private readonly retryCallback: ((retry: BridgeRetry) => void) | undefined;
  private readonly heldCallback: ((reason: string) => void) | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly clock: BridgeClock;
  private readonly teamRoot: string;
  private readonly workerDir: string;
  private resolveDone: (code: number) => void = () => undefined;
  private rejectDone: (error: unknown) => void = () => undefined;
  private link!: RemoteLinkRecord;
  /** The host's last state line on the current connection. */
  private state: HostState | undefined;
  private deferred: HostFileLine[] = [];
  /** Connection generation: a step or a callback of an older connection checks it and does nothing. */
  private gen = 0;
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly joiners = new Map<string, PartJoiner>();
  /** Leader files sent on this connection: wire path to sha256 of the version sent. */
  private readonly sent = new Map<string, string>();
  /** Leader files the host has not stored yet: wire path to sha256 of the version sent. undefined marks a pending gone. */
  private readonly awaiting = new Map<string, string | undefined>();
  /** Leader files sent on any connection of this worker, except the host's own files. A missing one is removed on the host with a gone line. */
  private readonly leaderPaths = new Set<string>();
  private readonly connectionStops: Array<() => void> = [];
  private retryStop: (() => void) | undefined;
  private progressStop: (() => void) | undefined;
  private lastProgress: number;
  private lastProblems = '';
  private sentSinceOpen = false;
  private firstSyncDone = false;
  private attempt = 0;
  private finished = false;
  private queue: Promise<void> = Promise.resolve();
  /** The writes of the link record, one after another, so that a write never overlaps the one before it. */
  private linkWrites: Promise<void> = Promise.resolve();
  /** The inbox version that the last nudge announced on this connection. */
  private nudgedInbox: string | undefined;
  /** The inbox version the agent starts from: set at the first sync, then moved to the version of each nudge the host answers. A change after it is news. */
  private inboxBaseline: string | undefined;
  /** The ids of the messages of the worker that the current connection has announced. */
  private readonly nudgedMessages = new Set<string>();
  /** The team API requests of the host that are not applied yet, in seq order. */
  private readonly heldApi: HeldApi[] = [];
  /**
   * The verdicts that wait for a branch move or a reported head, by wire path. Each is answered once it is stored. The map lives as long as the
   * sync, across connections, so a verdict that the host sends again is judged against the head it was held at.
   */
  private readonly held = new Map<string, HeldVerdict>();
  /** The verdicts the leader refused, by wire path, oldest first. They stay in the link for the attempt that refused them. */
  private readonly rejected = new Map<string, RefusedVerdict>();
  /**
   * The verdicts the leader dropped, by wire path, oldest first: a held verdict that a drained run left without bytes, or a verdict the host
   * refused. They stay in the link for the attempt that dropped them, until the bytes of the path arrive again.
   */
  private readonly dropped = new Map<string, DroppedVerdict>();
  /** The verdicts whose bytes arrived on the current connection. A dead agent's held verdict is judged from these bytes only. */
  private readonly arrivedVerdicts = new Set<string>();
  /** A scan waits in the queue; a tick that falls meanwhile does not queue another scan. */
  private scanWaiting = false;
  /** Set when the last fetch found the worker's branch on another branch on the host. The sync ends once the agent has ended; a fetch that succeeds clears it. */
  private branchSwitched: RemoteError | undefined;
  /** The launch attempt of the panel: a run has ended for the panel when the host reports this attempt. */
  private panelAttempt = '';
  /** The run of an agent of another launch attempt that the panel adopted. Its end ends the panel too. */
  private adopted: { run: number; attempt: string } | undefined;
  private readonly adoptedRunOption: SyncRemoteWorkerOptions['adoptedRun'];
  /** The sha256 of the leader files by path, so a scan reads only the files that may have changed. */
  private readonly leaderCache: LeaderFileCache = new Map();
  /** The leader's repository as the host's paths are rewritten: the top level of the worker's repository, as git reports it. */
  private localRepo = '';

  constructor(spec: RemoteLaunchSpec, host: SshHost, options: SyncRemoteWorkerOptions) {
    this.spec = spec;
    this.host = host;
    this.cwd = options.cwd;
    this.untilDrained = options.untilDrained ?? false;
    this.timeoutMs = options.timeoutMs;
    this.firstSyncCallback = options.onFirstSync;
    this.connectedCallback = options.onConnected;
    this.launchAttemptOption = options.launchAttemptId;
    this.retryCallback = options.onRetry;
    this.heldCallback = options.onHeld;
    this.adoptedRunOption = options.adoptedRun;
    this.signal = options.signal;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.teamRoot = teamStateRoot(options.cwd, spec.team);
    this.workerDir = join(this.teamRoot, 'workers', spec.worker);
    this.lastProgress = this.clock.now();
    this.done = new Promise<number>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
  }

  async start(): Promise<number> {
    const worker = await readWorker(this.spec, this.cwd);
    this.panelAttempt = this.launchAttemptOption || process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID || worker.info.launch_attempt_id || '';
    this.localRepo = getGitTopLevel(worker.repo) ?? worker.repo;
    const previous = await readRemoteLink(this.spec.team, this.spec.worker, this.cwd);
    const sameAttempt = previous?.launch_attempt_id === this.panelAttempt;
    // A verdict held by an earlier panel stays held, whatever its attempt: the host sends the same bytes under the same path, and they are
    // judged against the head each was held at.
    const inherited = previous?.held_verdicts ?? [];
    for (const entry of inherited) this.held.set(entry.path, { sha256: entry.sha256, head: entry.head });
    // A refusal belongs to the attempt that made it: another attempt judges the same bytes afresh. A spec that names the attempt it follows (a
    // reattach) keeps the refusals of the link it finds, whichever attempt wrote that link: each panel of a reattach writes its own attempt.
    const carriesRefusals = sameAttempt || this.spec.expect_attempt_id !== undefined;
    if (carriesRefusals) {
      for (const entry of previous?.rejected_verdicts ?? []) {
        this.remember(entry.path, { sha256: entry.sha256, reason: entry.reason, ...(entry.head === undefined ? {} : { head: entry.head }) });
      }
      for (const entry of previous?.dropped_verdicts ?? []) {
        keepNewest(this.dropped, entry.path, { sha256: entry.sha256, reason: entry.reason });
      }
    }
    this.link = {
      host: this.spec.host,
      state: 'reconnecting',
      since: this.nowIso(),
      launch_attempt_id: this.panelAttempt,
      fetched_head: previous?.fetched_head ?? null,
      last_error: sameAttempt ? (previous?.last_error ?? null) : null,
      // The reason a branch is held outlives a restart of the panel of the same attempt: the branch is still not brought up to date.
      ...(sameAttempt && previous?.held !== undefined ? { held: previous.held } : {}),
      ...(inherited.length > 0 ? { held_verdicts: inherited } : {}),
      ...(this.rejected.size > 0 ? { rejected_verdicts: this.refusedRecords() } : {}),
      ...(this.dropped.size > 0 ? { dropped_verdicts: this.droppedRecords() } : {}),
      // The run that ended in this attempt stays ended for it; another attempt starts without it.
      ...(sameAttempt && previous?.run_exit !== undefined ? { run_exit: previous.run_exit } : {}),
      // The removal request of this attempt waits for its reply on the link, as the other records of the attempt do.
      ...(sameAttempt && previous?.removal_requested === true ? { removal_requested: true as const } : {}),
    };
    await this.writeLink();
    this.watchProgress(this.timeoutMs ?? 0);
    if (this.signal?.aborted === true) {
      await this.abort();
    } else {
      this.signal?.addEventListener(
        'abort',
        () => {
          void this.abort();
        },
        { once: true },
      );
      this.connect();
    }
    return this.done;
  }

  private connect(): void {
    this.enqueue(undefined, async () => {
      await this.checkPeer();
      this.open();
    });
  }

  /** Opens the ssh connection to worker_sync and starts the timers of the connection. */
  private open(): void {
    // The peer check may finish after the sync has ended; then no connection is opened.
    if (this.finished) return;
    this.gen += 1;
    const gen = this.gen;
    this.state = undefined;
    this.deferred = [];
    this.joiners.clear();
    this.sent.clear();
    this.awaiting.clear();
    this.sentSinceOpen = false;
    this.scanWaiting = false;
    this.arrivedVerdicts.clear();
    // The next fetch of this connection checks the branch again, so a switch that an earlier connection found does not end this one.
    this.branchSwitched = undefined;
    this.nudgedInbox = undefined;
    this.nudgedMessages.clear();
    this.heldApi.splice(0);
    const child = spawn('ssh', [...SSH_LIFE_ARGS, ...sshTargetArgs(this.host)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    const reader = new LineReader();
    let stderr = '';
    child.stdin.on('error', (error: Error) => this.reportFrom(gen, error));
    child.stdout.on('data', (chunk: Buffer) => this.readChunk(gen, reader, chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < STDERR_MAX_CHARS) stderr += chunk.toString('utf8');
    });
    child.on('error', (error: Error) => this.reportFrom(gen, error));
    child.on('close', (code: number | null) => {
      const detail = stderr.trim();
      this.reportFrom(gen, new RemoteError('connection_lost', `ssh ended with exit code ${String(code)}${detail === '' ? '' : `: ${detail}`}`));
    });
    child.stdin.write(`${JSON.stringify({ op: 'worker_sync', worker_id: this.spec.worker_id })}\n`);
    this.log('connection opened');
    this.connectionStops.push(this.repeat(gen, PING_MS, () => this.write({ event: 'ping' })));
    this.connectionStops.push(this.repeat(gen, SCAN_MS, () => this.requestScan(gen)));
    this.connectionStops.push(this.repeat(gen, LEASE_MS, () => this.enqueue(gen, () => this.maintain())));
    this.connectionStops.push(
      this.clock.setTimer(() => {
        this.attempt = 0;
      }, STABLE_MS),
    );
    this.requestScan(gen);
    this.enqueue(gen, () => this.renewLeases());
  }

  /** Calls `step` every `ms` while the connection `gen` is the current one. Returns the function that stops it. */
  private repeat(gen: number, ms: number, step: () => void): () => void {
    let cancel: () => void = () => undefined;
    const tick = (): void => {
      if (gen !== this.gen || this.finished) return;
      step();
      cancel = this.clock.setTimer(tick, ms);
    };
    cancel = this.clock.setTimer(tick, ms);
    return () => cancel();
  }

  /** Queues a scan unless one already waits: the scan that runs then covers the ticks that fell while it waited. */
  private requestScan(gen: number): void {
    if (this.scanWaiting) return;
    this.scanWaiting = true;
    this.enqueue(gen, async () => {
      this.scanWaiting = false;
      await this.scan();
    });
  }

  /** Runs one step after the steps before it, so the host's lines and the leader's work never interleave. */
  private enqueue(gen: number | undefined, step: () => Promise<void>): void {
    this.queue = this.queue
      .then(async () => {
        if (this.finished || (gen !== undefined && gen !== this.gen)) return;
        await step();
      })
      .catch((error: unknown) => this.reportFrom(gen, error));
  }

  private readChunk(gen: number, reader: LineReader, chunk: Buffer): void {
    if (gen !== this.gen) return;
    let lines: string[];
    try {
      lines = reader.push(chunk);
    } catch (error) {
      this.reportFrom(gen, error);
      return;
    }
    for (const text of lines) {
      const urgent = urgentHostError(text);
      if (urgent !== undefined) {
        this.reportFrom(gen, urgent);
        return;
      }
      const receivedMs = this.clock.now();
      this.enqueue(gen, () => this.handleText(text, receivedMs));
    }
  }

  private reportFrom(gen: number | undefined, error: unknown): void {
    if (gen !== undefined && gen !== this.gen) return;
    this.report(error);
  }

  private report(error: unknown): void {
    if (this.finished) return;
    if (isFatal(error)) this.fail(error);
    else this.retry(error);
  }

  /** Drops the current connection and opens a new one after a pause. */
  private retry(error: unknown): void {
    if (this.retryStop !== undefined) return;
    const child = this.dropConnection();
    child?.kill();
    this.attempt += 1;
    const delay = retryDelay(this.attempt);
    const message = messageOf(error);
    this.log(`connection ended: ${message}; the next attempt is in ${delay} ms`);
    this.retryCallback?.({ attempt: this.attempt, delayMs: delay, message });
    this.link = {
      ...this.link,
      state: 'reconnecting',
      since: this.link.state === 'reconnecting' ? this.link.since : this.nowIso(),
      last_error: message,
    };
    void this.saveLinkQuietly();
    this.retryStop = this.clock.setTimer(() => {
      this.retryStop = undefined;
      this.connect();
    }, delay);
  }

  private fail(error: unknown): void {
    if (this.finished) return;
    this.finished = true;
    const child = this.dropConnection();
    this.stopWatches();
    child?.kill();
    this.log(`sync ends: ${messageOf(error)}`);
    // A newer connection took the worker over and owns the link record now: a superseded sync writes nothing to it.
    if (error instanceof RemoteError && error.code === 'superseded') {
      this.rejectDone(error);
      return;
    }
    this.link = { ...this.link, state: 'ended', since: this.nowIso(), last_error: messageOf(error) };
    void this.saveLinkQuietly(true).then(() => {
      this.rejectDone(error);
    });
  }

  /**
   * Ends the sync when the worker is on another branch on the host and its agent has ended: a retry cannot bring its head in. While the
   * agent lives, it can switch the branch back, so the sync goes on. Returns whether it ended.
   */
  private endIfBranchSwitched(): boolean {
    if (this.branchSwitched === undefined || this.state?.alive !== false) return false;
    this.fail(this.branchSwitched);
    return true;
  }

  /** Stops the sync at the request of its caller: the connection and the timers are closed, and the sync rejects. */
  private async abort(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    const child = this.dropConnection();
    this.stopWatches();
    child?.kill();
    this.log('sync stopped by its caller');
    this.link = {
      ...this.link,
      state: 'reconnecting',
      since: this.link.state === 'reconnecting' ? this.link.since : this.nowIso(),
      last_error: 'the sync was stopped',
    };
    await this.saveLinkQuietly(true);
    this.rejectDone(new RemoteError('aborted', 'the sync was stopped'));
  }

  /** Ends the sync once the host has drained a run. The input is closed, so the host ends its side. */
  private async complete(exit: WireState['exit']): Promise<void> {
    // The sync may have ended while the steps before this one waited, for a watchdog or a caller's abort: its record is final already.
    if (this.finished) return;
    this.finished = true;
    const child = this.dropConnection();
    this.stopWatches();
    const reason = exit?.reason;
    // A drop of a verdict stays the last error: the reason the run ended is in run_exit, and the dropped verdicts in dropped_verdicts.
    const keepsDrop = this.dropped.size > 0;
    this.link = {
      ...this.link,
      state: 'ended',
      since: this.nowIso(),
      run_exit: reason ?? '',
      ...(reason !== undefined && reason !== AGENT_EXITED_REASON && !keepsDrop ? { last_error: reason } : {}),
    };
    await this.saveLinkQuietly(true);
    if (child !== undefined) await closeGracefully(child, this.clock);
    this.resolveDone(exitCodeOf(exit));
  }

  /** Stops the timers of the connection and detaches its child. Steps still queued for it do nothing. */
  private dropConnection(): ChildProcessWithoutNullStreams | undefined {
    this.gen += 1;
    for (const stop of this.connectionStops.splice(0)) stop();
    const child = this.child;
    this.child = undefined;
    return child;
  }

  private stopWatches(): void {
    this.retryStop?.();
    this.retryStop = undefined;
    this.progressStop?.();
    this.progressStop = undefined;
  }

  /** Fails the sync when no progress has been made for timeoutMs. The host's state and pings are not progress. */
  private watchProgress(delay: number): void {
    const limit = this.timeoutMs;
    if (limit === undefined) return;
    this.progressStop = this.clock.setTimer(() => {
      this.progressStop = undefined;
      if (this.finished) return;
      const idle = this.clock.now() - this.lastProgress;
      if (idle >= limit) this.fail(fatal('no_progress', `the sync made no progress for ${limit} ms`));
      else this.watchProgress(limit - idle);
    }, delay);
  }

  private progress(): void {
    this.lastProgress = this.clock.now();
  }

  private async handleText(text: string, receivedMs: number): Promise<void> {
    await this.handle(parseWireLine(text), receivedMs);
  }

  private async handle(line: WireLine, receivedMs: number): Promise<void> {
    switch (line.event) {
      case 'state':
        return this.onState(line, receivedMs);
      case 'api':
        return this.onApi(line);
      case 'file':
      case 'out':
      case 'gone':
        return this.onHostFile(line);
      case 'stored':
        this.onLeaderStored(line);
        return;
      case 'replied':
        this.progress();
        return;
      case 'ping':
        return;
      default:
        throw fatal('bad_line', `the host sent a ${line.event} line, which the leader does not take`);
    }
  }

  private async onState(line: HostLine<'state'>, receivedMs: number): Promise<void> {
    const first = this.state === undefined;
    const previousError = this.state?.error;
    const state: HostState = { ...line, received_ms: receivedMs };
    this.state = state;
    if (first) this.connectedCallback?.();
    // A state line after a nudge of this connection shows that the host has the nudge, so its inbox version is the baseline from now on.
    if (this.nudgedInbox !== undefined) this.inboxBaseline = this.nudgedInbox;
    if (this.adopted === undefined) {
      this.adopted = this.adoptedRunOption?.();
      // An adopted agent has not seen this panel's inbox, so it is announced once. With an expected attempt, it is not announced.
      if (this.adopted !== undefined && this.spec.expect_attempt_id === undefined) this.inboxBaseline = undefined;
    }
    let changed = false;
    if (this.link.state !== 'connected') {
      // The link shows the reason its branch is held, or the refusal that still stands. An error that the host sent on an earlier connection is not kept.
      this.link = { ...this.link, state: 'connected', since: this.nowIso(), last_error: this.standingError() };
      changed = true;
    }
    // The host keeps its last error for the whole connection, so only an error that differs from the previous state line is new.
    if (line.error !== undefined && line.error !== previousError && line.error !== this.link.last_error) {
      this.link = { ...this.link, last_error: line.error };
      changed = true;
    }
    if (line.error !== undefined && line.error !== previousError && this.dropHostRefusal(line.error)) {
      this.link = { ...this.link, dropped_verdicts: this.droppedRecords() };
      changed = true;
    }
    // The link records the start of the panel's own run, also once it has ended; an adopted run counts only while it lives.
    const startedRun = runStarted(line) && line.started === true && this.isPanelRun(line);
    if (startedRun && (line.alive || line.launch_attempt_id === this.panelAttempt) && this.link.started !== true) {
      this.link = { ...this.link, started: true };
      changed = true;
    }
    if (changed) await this.saveLinkQuietly();
    // A dead agent takes no verdict any more, so a held one is judged now rather than at the next lease renewal. Only bytes that arrived on this
    // connection are judged: the host sends its newer version of a verdict after the state line, so older bytes would be stored before it.
    if (!line.alive) await this.judgeHeld(state, this.arrivedVerdicts);
    for (const item of this.deferred.splice(0)) await this.onHostFile(item);
    if (this.finished) return;
    if (await this.endIfDrained(state)) return;
    this.maybeFirstSync();
  }

  /**
   * Ends the sync when the host has drained the run that the sync follows. A panel follows the run of its own launch attempt, or the run it
   * adopted; an untilDrained sync follows any run. Before it ends, the held verdicts are settled (see settleHeld). While a verdict is still
   * held, the sync goes on. Returns whether the run ended the sync or holds it.
   */
  private async endIfDrained(state: HostState): Promise<boolean> {
    if (!runStarted(state) || state.alive || !state.drained || !(this.untilDrained || this.isPanelRun(state))) return false;
    await this.finalFetch(state.head);
    if (this.endIfBranchSwitched()) return true;
    await this.settleHeld(state);
    if (this.held.size > 0) return true;
    await this.complete(state.exit);
    return true;
  }

  /**
   * Judges each held verdict whose bytes are here against the host's state. A verdict restored from the link has no bytes yet: the host's next
   * send of them judges it. With `arrived`, only the verdicts whose path is in it are judged.
   */
  private async judgeHeld(state: HostState, arrived?: ReadonlySet<string>): Promise<void> {
    const gen = this.gen;
    for (const [path, verdict] of [...this.held]) {
      if (gen !== this.gen || this.finished) return;
      // A verdict whose path the host refused is not judged from its bytes: the refusal stands until the verdict of that path arrives again.
      if (verdict.bytes === undefined || this.dropped.has(path) || (arrived !== undefined && !arrived.has(path))) continue;
      await this.judgeVerdict(path, verdict.bytes, verdict.sha256, state, verdict);
    }
  }

  /**
   * Settles the held verdicts of a run that has drained. The verdicts whose bytes are here are judged against the ended agent, which refuses
   * those that stay held. A verdict restored from the link without bytes is dropped: a drained host sends nothing more.
   */
  private async settleHeld(state: HostState): Promise<void> {
    await this.judgeHeld(state);
    // A verdict whose path the host refused is no longer held, and its refusal keeps the reason it has.
    const refused = [...this.held.keys()].filter((path) => this.dropped.has(path));
    for (const path of refused) this.held.delete(path);
    const restored = [...this.held].filter(([, verdict]) => verdict.bytes === undefined);
    if (restored.length === 0) {
      if (refused.length > 0) {
        this.link = { ...this.link, held_verdicts: this.heldRecords() };
        await this.saveLinkQuietly();
      }
      return;
    }
    const reasons: string[] = [];
    for (const [path, verdict] of restored) {
      const reason = `${path} was dropped: the host drained without sending its bytes`;
      this.log(reason);
      reasons.push(reason);
      this.held.delete(path);
      keepNewest(this.dropped, path, { sha256: verdict.sha256, reason });
    }
    this.link = {
      ...this.link,
      held_verdicts: this.heldRecords(),
      dropped_verdicts: this.droppedRecords(),
      last_error: reasons.join('; '),
    };
    await this.saveLinkQuietly();
  }

  /** Whether a run that has ended is one of this panel: the run of its own launch attempt, or the adopted run under the same number and attempt. */
  private isPanelRun(line: WireState): boolean {
    if (line.launch_attempt_id === this.panelAttempt) return true;
    return this.adopted !== undefined && this.adopted.run === line.run && this.adopted.attempt === line.launch_attempt_id;
  }

  private async onHostFile(line: HostFileLine): Promise<void> {
    const state = this.state;
    if (state === undefined) {
      this.deferred.push(line);
      return;
    }
    switch (line.event) {
      case 'file':
        return this.onFile(line, state);
      case 'out':
        return this.onOut(line, state);
      case 'gone':
        return this.onGone(line.path);
    }
  }

  private async onFile(line: HostLine<'file'>, state: HostState): Promise<void> {
    const bytes = this.joinParts(`file:${line.path}:${line.sha256}`, line, fileLimit(line.path), line.sha256);
    if (bytes === undefined) return;
    if (verdictPath(this.spec.worker, line.path)) {
      await this.onVerdict(line.path, bytes, line.sha256, state);
    } else {
      this.answerFile(line.path, await this.store(line.path, bytes, state), line.sha256);
    }
    this.endIfBranchSwitched();
  }

  /**
   * A verdict the host sent. The same version as one refused for its bytes earlier in this attempt is refused again for the same reason, whatever
   * head the host reports now. A refusal that depends on the repository is judged again under the head it was held at, and a new version ends
   * a refusal and is judged like any other.
   */
  private async onVerdict(path: string, bytes: Buffer, sha256: string, state: HostState): Promise<void> {
    this.arrivedVerdicts.add(path);
    const dropped = this.dropped.get(path);
    // The same version that the drained run dropped gets the same refusal, and is not judged against the head the host reports now. A host
    // refusal has no version (an empty sha256), so its bytes are judged afresh.
    if (dropped !== undefined && dropped.sha256 === sha256) {
      this.answerFile(path, dropped.reason, sha256);
      return;
    }
    // Other bytes are judged afresh, so the host's refusal of the path ends here, whatever the judgment is.
    if (dropped !== undefined) {
      this.dropped.delete(path);
      // The link shows the host's refusal as its last error; once the refusal is gone, the error that still stands replaces it.
      const refusalShown = this.link.last_error === dropped.reason || this.link.last_error === `${path}: ${dropped.reason}`;
      this.link = {
        ...this.link,
        dropped_verdicts: this.droppedRecords(),
        ...(refusalShown ? { last_error: this.standingError() } : {}),
      };
      await this.saveLinkQuietly();
    }
    const refusal = this.rejected.get(path);
    // A refusal of the bytes stands for the same version. A refusal that depends on the repository is judged again, as a held verdict is.
    if (refusal?.sha256 === sha256 && refusal.head === undefined) {
      this.answerFile(path, refusal.reason, sha256);
      return;
    }
    if (refusal !== undefined) {
      this.rejected.delete(path);
      // A refusal that depends on the repository becomes a held verdict of the same version, so that a lost connection keeps its head.
      if (refusal.head !== undefined && refusal.sha256 === sha256) this.held.set(path, { sha256, head: refusal.head });
      const lastError = this.link.last_error === refusal.reason ? this.standingError() : this.link.last_error;
      this.link = { ...this.link, rejected_verdicts: this.refusedRecords(), held_verdicts: this.heldRecords(), last_error: lastError };
      await this.saveLinkQuietly();
    }
    // A held verdict of the same version is judged against the head it was held at. A new version is judged afresh.
    const held = this.held.get(path);
    await this.judgeVerdict(path, bytes, sha256, state, held?.sha256 === sha256 ? held : undefined);
  }

  /**
   * Stores a verdict once its commits are in the leader's repository, and answers the host. A verdict whose branch cannot be fetched is not
   * stored yet. While the agent runs, a verdict is held, and retryHeld tries it again, when its branch cannot move, when the host has reported
   * no head, or when it was held at a head that the current head does not continue. Once the agent has ended, or the run only drains, such a
   * verdict is refused with its reason instead (see holdOrRefuse). A refusal of the bytes stands for the same version; every other refusal is
   * judged again when the host sends the verdict again, under the head it was held at.
   */
  private async judgeVerdict(path: string, bytes: Buffer, sha256: string, state: HostState, previous?: HeldVerdict): Promise<void> {
    const gen = this.gen;
    // The head the verdict is about: the one it was held at, or the host's head when it first arrives.
    const at = previous?.head || state.head;
    if (state.head === '') {
      await this.holdOrRefuse(
        path,
        { bytes, sha256, head: at },
        'The host did not report the head of the worker, so the verdict is not stored.',
        state,
        false,
      );
      return;
    }
    let result = await this.fetchHead(state.head);
    // The connection ended during the fetch: the host sends the verdict again on the next connection.
    if (gen !== this.gen) return;
    // A merge that fails may be a lock that another process holds: where no retry follows, it is tried once more.
    if (result.error?.code === 'remote_merge_failed' && !this.holds(state)) {
      result = await this.fetchHead(state.head);
      if (gen !== this.gen) return;
    }
    if (result.error?.code === 'remote_result_not_fetched') throw new RemoteError(result.error.code, result.error.message);
    if (result.error?.code === 'remote_merge_failed') {
      await this.holdOrRefuse(path, { bytes, sha256, head: at }, result.error.message, state, true);
      return;
    }
    // Any other failed fetch refuses the verdict for this head, and the same bytes are judged again under the head the branch has then.
    if (result.error !== undefined) {
      await this.refuse(path, { sha256, reason: result.error.message, head: at }, true);
      return;
    }
    if (previous?.head && previous.head !== state.head) {
      const worker = await readWorker(this.spec, this.cwd);
      if (!(await continuesHead(worker.repo, previous.head, state.head))) {
        await this.holdOrRefuse(
          path,
          { bytes, sha256, head: previous.head },
          `The worker's history was rewritten after the verdict was held at ${previous.head}: head ${state.head} does not continue it, so the verdict is not stored. The agent must send its verdict again.`,
          state,
          false,
        );
        return;
      }
    }
    const refusal = await this.store(path, bytes, state);
    if (refusal !== undefined) {
      // A refused content is refused again for the same bytes, so the worker is told once about the change it needs.
      const reason = `${refusal.replace(/\.$/, '')}. The verdict must be sent again with changed content.`;
      await this.refuse(path, { sha256, reason }, false);
      await this.tellWorker(`The leader did not store your verdict ${path}: ${reason}`);
      return;
    }
    // Answered now, so it is no longer held. A connection that ends before this point keeps a held verdict, for the next connection.
    this.held.delete(path);
    this.link = { ...this.link, held_verdicts: this.heldRecords(), dropped_verdicts: this.droppedRecords() };
    await this.saveLinkQuietly();
    this.answerFile(path, undefined, sha256);
  }

  /** The held verdicts as the link records them: by wire path, with the sha256 of the version and the head it was held at. */
  private heldRecords(): HeldVerdictRecord[] {
    return [...this.held].map(([path, verdict]) => ({ path, sha256: verdict.sha256, head: verdict.head }));
  }

  /**
   * Holds a verdict until retryHeld stores it, while the agent runs and the run does not only drain. Otherwise no retry can follow, so the
   * verdict is refused with its reason and answered now. `branchFailed` marks a reason from a failed fetch (see refuse).
   */
  private async holdOrRefuse(path: string, verdict: HeldVerdict, reason: string, state: HostState, branchFailed: boolean): Promise<void> {
    if (this.holds(state)) {
      await this.holdVerdict(path, verdict, reason);
      return;
    }
    await this.refuse(path, { sha256: verdict.sha256, reason, head: verdict.head }, branchFailed);
  }

  /** Whether a verdict that cannot be stored yet is held: the run does not only drain, and the agent lives. */
  private holds(state: HostState): boolean {
    return !this.untilDrained && state.alive;
  }

  /**
   * Refuses a verdict for good: it is no longer held, its refusal is kept, and the host is answered with the reason. The reason is the link's
   * last error. A hold that the verdict set with the same reason is over with the refusal, so it is dropped. A hold of a failed branch fetch
   * (`branchFailed`) stays until a fetch succeeds: the branch still does not take the worker's commits.
   */
  private async refuse(path: string, refusal: RefusedVerdict, branchFailed: boolean): Promise<void> {
    this.held.delete(path);
    this.remember(path, refusal);
    const { held, ...link } = this.link;
    this.link = {
      ...link,
      ...(held !== undefined && (branchFailed || held !== refusal.reason) ? { held } : {}),
      last_error: refusal.reason,
      held_verdicts: this.heldRecords(),
      rejected_verdicts: this.refusedRecords(),
    };
    await this.saveLinkQuietly();
    this.answerFile(path, refusal.reason, refusal.sha256);
  }

  /** Tells the worker, through its mailbox from the leader, why a verdict was not stored. Failing to send is logged, and does not end the sync. */
  private async tellWorker(body: string): Promise<void> {
    try {
      await teamSendMessage(this.spec.team, LEADER_WORKER, this.spec.worker, body, this.cwd);
    } catch (error) {
      this.log(`the worker was not told why its verdict was not stored: ${messageOf(error)}`);
    }
  }

  /** Keeps a refusal as the newest one. Past VERDICT_RECORDS_MAX, the oldest refusal is forgotten. */
  private remember(path: string, refusal: RefusedVerdict): void {
    keepNewest(this.rejected, path, refusal);
  }

  /**
   * Reads a host error that names a verdict path, as `<path>: <reason>`, and drops that verdict with the reason. The host refuses a verdict
   * with such an error, and its version is not known to the leader. Returns whether the dropped verdicts changed.
   */
  private dropHostRefusal(error: string): boolean {
    const separator = error.indexOf(': ');
    if (separator === -1) return false;
    const path = error.slice(0, separator);
    if (!verdictPath(this.spec.worker, path)) return false;
    keepNewest(this.dropped, path, { sha256: '', reason: error.slice(separator + 2) });
    return true;
  }

  private droppedRecords(): DroppedVerdictRecord[] {
    return [...this.dropped].map(([path, verdict]) => ({ path, sha256: verdict.sha256, reason: verdict.reason }));
  }

  private refusedRecords(): RejectedVerdictRecord[] {
    return [...this.rejected].map(([path, refusal]) => ({
      path,
      sha256: refusal.sha256,
      reason: refusal.reason,
      ...(refusal.head === undefined ? {} : { head: refusal.head }),
    }));
  }

  /** The error the link shows while nothing new happens: the reason the branch is held, else the newest refusal that still stands. */
  private standingError(): string | null {
    const newest = [...this.rejected.values()].pop();
    const newestDropped = [...this.dropped.values()].pop();
    return this.link.held ?? newest?.reason ?? newestDropped?.reason ?? null;
  }

  /** Holds a verdict until retryHeld stores it. The reason is the link's held reason, and onHeld gets it too. */
  private async holdVerdict(path: string, verdict: HeldVerdict, reason: string): Promise<void> {
    this.held.set(path, verdict);
    this.link = { ...this.link, held: reason, last_error: reason, held_verdicts: this.heldRecords() };
    await this.saveLinkQuietly();
    // Only a held verdict is tried again by the sync on its own, on each lease renewal: the promise is made here and nowhere else.
    this.heldCallback?.(`${reason} While the verdict is held, the sync tries again by itself.`);
  }

  private async onOut(line: HostLine<'out'>, state: HostState): Promise<void> {
    const rejected = await this.receiveOut(line, state);
    this.answerFile(line.path, rejected, line.sha256);
  }

  private async receiveOut(line: HostLine<'out'>, state: HostState): Promise<string | undefined> {
    if (!isWirePath(line.path)) return 'the file name cannot be sent: it has a backslash, a colon or a NUL, or an empty, . or .. part';
    if (!isRemoteHostFile(this.spec.worker, line.path)) return 'the host may not send this path for the worker';
    if (line.size > REMOTE_FILE_MAX_BYTES) return 'the file is larger than 64 MiB';
    const fetched = await this.fetchOut(line.path, line.sha256);
    if ('rejected' in fetched) return fetched.rejected;
    return this.store(line.path, fetched.bytes, state);
  }

  /** Downloads a file of the host's files/out through the host, checked against the sha256 of its out line. */
  private async fetchOut(path: string, sha256: string): Promise<{ bytes: Buffer } | { rejected: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'omc-remote-out-'));
    try {
      const sink = join(dir, 'file');
      const reply: TransferReply = await transfer(
        this.host,
        { op: 'worker_get', worker_id: this.spec.worker_id, kind: 'file', path },
        { sink, maxBytes: REMOTE_FILE_MAX_BYTES, timeoutMs: OUT_TIMEOUT_MS },
      );
      if (reply.event === 'error') {
        if (reply.code === 'file_too_large') return { rejected: 'the file is larger than the host allows' };
        throw new RemoteError('transfer_failed', `the host refused the file: ${String(reply.code)}`);
      }
      if (reply.event !== 'file') throw new RemoteError('transfer_failed', 'the host did not send the file');
      if (reply.missing === true) return { rejected: 'the file is no longer on the host' };
      // A file that changed after its out line is sent again under its new version: the connection is opened again.
      if (reply.sha256 !== sha256) throw new RemoteError('out_changed', 'the file changed after the host announced it');
      return { bytes: readFileSync(sink) };
    } catch (error) {
      if (error instanceof RemoteError && error.code === 'too_large') return { rejected: error.message };
      throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private async onGone(path: string): Promise<void> {
    let rejected: string | undefined;
    try {
      if (!isRemoteHostFile(this.spec.worker, path)) throw new RemoteError('bad_request', 'the host may not remove this path');
      rmSync(resolveInside(this.teamRoot, path), { force: true });
    } catch (error) {
      rejected = messageOf(error);
    }
    this.answerFile(path, rejected);
  }

  /** Answers a host file: a refusal is logged once, and the answer goes back with the version the file had, when the host sent one. */
  private answerFile(path: string, rejected: string | undefined, sha256?: string): void {
    if (rejected !== undefined) this.log(`${path} was not stored: ${rejected}`);
    this.write({ event: 'stored', path, ...(sha256 === undefined ? {} : { sha256 }), ...(rejected === undefined ? {} : { rejected }) });
    if (rejected === undefined) this.progress();
  }

  /** Stores a file of the host in the leader state. The answer is the reason it was refused, or undefined when it was stored. */
  private async store(path: string, bytes: Buffer, state: HostState): Promise<string | undefined> {
    await readWorker(this.spec, this.cwd);
    const answer = acceptHostFile({
      teamRoot: this.teamRoot,
      worker: this.spec.worker,
      path,
      bytes,
      hostState: { now: state.now, launch_attempt_id: state.launch_attempt_id, received_ms: state.received_ms },
      panelLaunchAttemptId: this.panelAttempt,
      nowMs: this.clock.now(),
    });
    return answer.rejected;
  }

  private onLeaderStored(line: HostLine<'stored'>): void {
    if (!this.awaiting.has(line.path) || this.awaiting.get(line.path) !== line.sha256) return;
    this.awaiting.delete(line.path);
    // A gone is answered without a version. Once the host has answered it, the file is not asked for again.
    if (line.sha256 === undefined) this.leaderPaths.delete(line.path);
    if (line.rejected !== undefined) {
      const action = line.sha256 === undefined ? 'removed' : 'stored';
      this.log(`${line.path} was not ${action} by the host: ${line.rejected}`);
    }
    this.progress();
    this.maybeFirstSync();
  }

  private maybeFirstSync(): void {
    if (this.firstSyncDone || !this.sentSinceOpen || this.awaiting.size > 0 || this.state === undefined) return;
    this.firstSyncDone = true;
    this.inboxBaseline = this.inboxVersion();
    this.firstSyncCallback?.();
  }

  private async onApi(line: HostLine<'api'>): Promise<void> {
    const bytes = this.joinParts(`api:${line.seq}:${line.id}`, line, API_MAX_BYTES);
    if (bytes === undefined) return;
    this.holdApi({ seq: line.seq, id: line.id, op: line.op, args: parseArgs(bytes) });
    await this.drainApi();
    this.progress();
  }

  /** Keeps a request in seq order until it is applied. A request the queue already holds is the host's resend, and is not added again. */
  private holdApi(request: HeldApi): void {
    if (this.heldApi.some((held) => held.seq === request.seq)) return;
    const at = this.heldApi.findIndex((held) => held.seq > request.seq);
    if (at === -1) this.heldApi.push(request);
    else this.heldApi.splice(at, 0, request);
  }

  /** Applies the held requests from the front, in seq order, and stops at the first one that is deferred: later requests wait behind it. */
  private async drainApi(): Promise<void> {
    while (!this.finished && this.heldApi.length > 0) {
      const request = this.heldApi[0];
      if (request === undefined) return;
      await readWorker(this.spec, this.cwd);
      const context: RemoteApiContext = {
        teamName: this.spec.team,
        workerName: this.spec.worker,
        cwd: this.cwd,
        launchAttemptId: this.panelAttempt,
        untilDrained: this.untilDrained,
        checkBranch: () => this.checkBranch(),
      };
      const outcome: RemoteApiOutcome = await applyRemoteApi(request, context);
      if (outcome.kind === 'deferred') return;
      this.heldApi.shift();
      if (outcome.kind === 'reply') this.sendReply(request.id, outcome.reply);
      if (this.endIfBranchSwitched()) return;
    }
  }

  private sendReply(id: string, reply: TeamApiEnvelope): void {
    for (const fields of encodeParts(Buffer.from(JSON.stringify(reply), 'utf8'))) this.write({ event: 'reply', id, ...fields });
  }

  /** Makes the commits of the worker's head present in the leader before a task is completed. Any failure is refused. */
  private async checkBranch(): Promise<void> {
    const reply = await transfer(
      this.host,
      { op: 'worker_state', worker_id: this.spec.worker_id },
      { maxBytes: HOST_JSON_MAX_BYTES, timeoutMs: PROBE_TIMEOUT_MS },
    );
    if (reply.event !== 'state') throw new RemoteError('remote_result_not_fetched', 'the host did not report the head of the worker');
    if (reply.dirty === true) throw new RemoteError('worktree_dirty', 'the worker has changes that are not committed on the host');
    const head = typeof reply.head === 'string' ? reply.head : '';
    if (head === '') return;
    const result = await this.fetchHead(head);
    if (result.error !== undefined) throw new RemoteError(result.error.code, result.error.message);
  }

  /** The branch of the worker brought up to `head`. Every call checks the head, even one that was fetched before: the leader's branch may have moved since. */
  private async fetchHead(head: string): Promise<RemoteBranchResult> {
    if (head === '') return { fetched_head: this.link.fetched_head };
    const worker = await readWorker(this.spec, this.cwd);
    const result = await fetchRemoteBranch(this.branchSpec(worker), head);
    this.branchSwitched = undefined;
    if (result.error !== undefined) {
      const { code, message } = result.error;
      // A head that could not be fetched is a broken transfer, which opens the connection again: nothing is held for it.
      this.link = { ...this.link, last_error: message, ...(code === 'remote_result_not_fetched' ? {} : { held: message }) };
      if (code === 'remote_branch_switched') this.branchSwitched = fatal(code, message);
      await this.saveLinkQuietly();
    } else if (this.link.held !== undefined) {
      // The leader's branch holds the worker's commits now, so the reason is over. The link drops it unless it records something else since.
      const { held, ...link } = this.link;
      this.link = { ...link, last_error: link.last_error === held ? null : link.last_error };
      await this.saveLinkQuietly();
    }
    return result;
  }

  /** The branch of the worker brought up to the host's final head, before the sync ends. */
  private async finalFetch(head: string): Promise<void> {
    const result = await this.fetchHead(head);
    if (result.error?.code === 'remote_result_not_fetched') throw new RemoteError(result.error.code, result.error.message);
  }

  private branchSpec(worker: RemoteWorker): RemoteBranchSpec {
    const worktree = worker.info.worktree_path;
    if (worktree === undefined) throw new RemoteError('worktree_missing', 'the worker has no worktree in the leader');
    return {
      host: this.host,
      workerId: this.spec.worker_id,
      repo: worker.repo,
      worktree,
      branch: getBranchName(this.spec.team, this.spec.worker),
      fetchedHead: this.link.fetched_head,
      saveFetchedHead: async (head: string) => {
        this.link = { ...this.link, fetched_head: head };
        await this.writeLink();
      },
    };
  }

  /** Checks the peer: the host of the connection must still be the host of the spec. */
  private async checkPeer(): Promise<void> {
    const worker = await readWorker(this.spec, this.cwd);
    const reply = await transfer(
      this.host,
      {
        op: 'worker_probe',
        workspace: worker.workspace,
        commits: [this.spec.base_commit],
        check: { agent: this.spec.agent, model: this.spec.model, effort: this.spec.effort, role: this.spec.role },
      },
      { maxBytes: HOST_JSON_MAX_BYTES, timeoutMs: PROBE_TIMEOUT_MS },
    );
    if (reply.event === 'error') throw new RemoteError('probe_failed', `the host refused the probe: ${String(reply.code)}`);
    if (reply.event !== 'worker_probe') throw new RemoteError('probe_failed', 'the host did not answer the probe');
    if (reply.host_id !== this.spec.host_id) throw fatal('peer_changed', 'the host of this worker has changed');
  }

  /** Renews the leases of the worker's tasks, checks the peer, and tries the held verdicts and the held branch again. Runs every LEASE_MS while the connection is open. */
  private async maintain(): Promise<void> {
    await this.checkPeer();
    await this.renewLeases();
    await this.retryHeld();
  }

  /**
   * Tries each held verdict again, against the host's current state. A verdict whose branch moves now, and whose head the current one
   * continues, is stored and answered; the others stay held. With no verdict waiting for its bytes, a held branch is fetched again, so that
   * its cause goes once the leader's copy is fixed. A verdict whose path the host refused does not wait: its bytes are not judged until they
   * arrive again. Once none is held, a run that has ended ends the sync.
   */
  private async retryHeld(): Promise<void> {
    const gen = this.gen;
    const state = this.state;
    if (state === undefined) return;
    await this.judgeHeld(state);
    const waiting = [...this.held.keys()].some((path) => !this.dropped.has(path));
    if (gen !== this.gen || this.finished || waiting) return;
    if (this.link.held !== undefined) {
      await this.fetchHead(state.head);
      if (gen !== this.gen || this.finished) return;
    }
    await this.endIfDrained(state);
  }

  private async renewLeases(): Promise<void> {
    await ensureRemoteLeases(this.spec.team, this.spec.worker, this.cwd);
  }

  /** Sends the leader files that differ from the version sent on this connection. */
  private async scan(): Promise<void> {
    await this.drainApi();
    const worker = await readWorker(this.spec, this.cwd);
    const files = leaderFilesFor({
      teamRoot: this.teamRoot,
      worker: this.spec.worker,
      assignedTasks: worker.info.assigned_tasks,
      firstSync: !this.firstSyncDone,
      rewrite: this.rewrite(worker),
      cache: this.leaderCache,
    });
    const problems = files.problems.join('; ');
    if (problems !== this.lastProblems) {
      this.lastProblems = problems;
      if (problems !== '') this.log(`not sent: ${problems}`);
    }
    // A file this scan sends under its name is not gone, even where the disk reports that name missing (names that differ in case).
    const sendNow = new Set(files.files.map((file) => file.path));
    for (const path of this.leaderPaths) {
      // A gone that waits for its answer on this connection is not sent again.
      if (this.awaiting.has(path) && this.awaiting.get(path) === undefined) continue;
      if (!leaderFileMissing(this.teamRoot, path) || sendNow.has(path)) continue;
      this.sent.delete(path);
      this.awaiting.set(path, undefined);
      this.write({ event: 'gone', path });
    }
    for (const file of files.files) {
      if (this.sent.get(file.path) === file.sha256) continue;
      this.sent.set(file.path, file.sha256);
      if (!isRemoteHostFile(this.spec.worker, file.path)) this.leaderPaths.add(file.path);
      const bytes = file.read();
      // The version named in the line is the one of the bytes sent, which may differ from the scan's if the file changed since it was hashed.
      const sha256 = sha256Of(bytes);
      this.awaiting.set(file.path, sha256);
      for (const fields of encodeParts(bytes)) this.write({ event: 'file', path: file.path, sha256, ...fields });
    }
    this.sentSinceOpen = true;
    this.maybeFirstSync();
    await this.nudge();
  }

  /**
   * Sends a nudge line, which types a short text into the agent, when the agent has started, the leader's files are stored and either a
   * message of the worker waits that the connection has not announced, or the inbox has changed since the baseline. Each inbox version is
   * announced once per connection. A new connection announces it again, since a line sent on a lost connection may never arrive.
   */
  private async nudge(): Promise<void> {
    if (!this.firstSyncDone || this.state?.alive !== true || this.state?.started !== true || this.awaiting.size > 0) return;
    const inbox = this.inboxVersion();
    const messages = await teamListMailbox(this.spec.team, this.spec.worker, this.cwd);
    const waiting = messages.filter((message) => message.to_worker === this.spec.worker && isUndelivered(message));
    const unannounced = waiting.filter((message) => !this.nudgedMessages.has(message.message_id ?? ''));
    const newInbox = inbox !== '' && inbox !== this.inboxBaseline && inbox !== this.nudgedInbox;
    if (unannounced.length === 0 && !newInbox) return;
    if (newInbox) this.nudgedInbox = inbox;
    for (const message of waiting) this.nudgedMessages.add(message.message_id ?? '');
    const root = '$OMC_TEAM_STATE_ROOT';
    // Each text is a line of its own, the inbox first.
    if (newInbox) this.write({ event: 'nudge', text: generateTriggerMessage(this.spec.team, this.spec.worker, root) });
    if (unannounced.length > 0) {
      this.write({ event: 'nudge', text: generateMailboxTriggerMessage(this.spec.team, this.spec.worker, unannounced.length, root) });
    }
  }

  /** The sha256 of the worker's inbox.md as this connection sent it, or the empty string while the file is not sent. */
  private inboxVersion(): string {
    return this.sent.get(`workers/${this.spec.worker}/inbox.md`) ?? '';
  }

  private rewrite(worker: RemoteWorker): RemoteTextRewrite {
    return {
      localStateRoot: this.teamRoot,
      localRepo: this.localRepo,
      remoteRepo: worker.workspace,
      localCliPrefix: resolveOmcCliPrefix({ env: process.env }),
      remoteCliPrefix: REMOTE_CLI_PREFIX,
    };
  }

  private write(line: WireLine): void {
    this.child?.stdin.write(encodeLine(line));
  }

  /** Joins the parts of one message. Returns the whole message with its last part, or undefined while parts are missing. */
  private joinParts(key: string, fields: PartFields, maxBytes: number, sha256?: string): Buffer | undefined {
    const joiner = this.joiners.get(key) ?? new PartJoiner({ maxBytes, ...(sha256 === undefined ? {} : { sha256 }) });
    this.joiners.set(key, joiner);
    let bytes: Buffer | undefined;
    try {
      bytes = joiner.add(fields);
    } catch (error) {
      this.joiners.delete(key);
      throw error;
    }
    if (bytes !== undefined) this.joiners.delete(key);
    return bytes;
  }

  /**
   * Writes the link record after the writes queued before it. The record is read when its turn comes. A failed write rejects. Once the sync has
   * ended, only its final record is written (`terminal`): a step that was still running writes nothing after it.
   */
  private writeLink(terminal = false): Promise<void> {
    if (this.finished && !terminal) return Promise.resolve();
    const write = this.linkWrites.then(() => writeRemoteLink(this.spec.team, this.spec.worker, this.cwd, this.link));
    this.linkWrites = write.catch(() => undefined);
    return write;
  }

  /** Writes the link record in order with the others. A failed write is logged, and the sync goes on. */
  private async saveLinkQuietly(terminal = false): Promise<void> {
    try {
      await this.writeLink(terminal);
    } catch (error) {
      this.log(`remote-link.json was not written: ${messageOf(error)}`);
    }
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  /** Appends a line to remote.log in the worker's directory. The log keeps its last half once it passes 1 MiB. */
  private log(message: string): void {
    try {
      mkdirSync(this.workerDir, { recursive: true });
      const path = join(this.workerDir, LOG_FILE);
      const entry = `${this.nowIso()} ${message}\n`;
      const size = existsSync(path) ? statSync(path).size : 0;
      if (size + Buffer.byteLength(entry) > LOG_MAX_BYTES) {
        writeFileSync(path, readFileSync(path).subarray(-(LOG_MAX_BYTES / 2)));
      }
      appendFileSync(path, entry);
    } catch {
      // A failed log write does not end the sync.
    }
  }
}

/**
 * Runs the sync of one remote worker, given the path of its remote.json. Resolves with the exit code of the agent once the worker has
 * ended and the host has drained; rejects with a RemoteError for a superseded connection, a changed peer, a spec that does not match,
 * or a run without progress. While the worker runs, a lost connection is opened again.
 *
 * `untilDrained` refuses the worker's claims, since the run only finishes the work it has. Both modes end by themselves when drained.
 */
export async function syncRemoteWorker(specPath: string, options: SyncRemoteWorkerOptions): Promise<number> {
  delete process.env.OMC_TEAM_REMOTE_HOME;
  const spec = readRemoteSpec(specPath);
  const host = loadSshHosts(options.cwd).find((entry) => entry.name === spec.host);
  if (host === undefined) throw fatal('host_unknown', `no ssh host named ${spec.host} is in the registry`);
  return new RemoteBridge(spec, host, options).start();
}
