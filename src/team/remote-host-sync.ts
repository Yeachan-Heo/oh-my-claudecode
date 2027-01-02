/**
 * The host end of worker_sync: one connection from the leader's bridge to a remote worker, for as long as it is the current one.
 * The lines are in remote-sync-wire.ts. The host writes the state of the worker, the team API requests of its outbox and the files
 * the worker writes. It takes the files the leader owns, the replies to the requests and the leader's confirmations.
 *
 * The current connection is the one whose token sync.json holds. A newer connection takes the token; the older one writes a
 * superseded line and ends. delivered.json holds the file versions the leader has confirmed, so a file the leader has not confirmed is
 * sent again by the next connection.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from 'fs';
import { basename, dirname, join } from 'path';
import { allowedOps, RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { withFileLock } from '../lib/file-lock.js';
import { autoCommitWorkerWorktree, CLAUDE_HOOK_SETTINGS_PATH } from './git-worktree.js';
import { fileVersion, readJsonObjectOrNull, resolveInside, sha256Of, writeJsonAtomic } from './remote-files.js';
import { TMUX_SOCKET, workerState } from './remote-host-run.js';
import {
  readDelivered,
  recordDelivered,
  remoteWorkerDir,
  requireGrantSpec,
  stagingPath,
  touchContact,
  withWorkerLock,
  workerStateRoot,
} from './remote-host-store.js';
import {
  isRemoteHostFile,
  REMOTE_FILE_MAX_BYTES,
  type DeliveredEntry,
  type RemoteWorkerState,
  VERDICT_FILE,
} from './remote-protocol.js';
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
  type PartJoinerOptions,
  type WireLine,
} from './remote-sync-wire.js';

/** The file that holds the token of the current connection, and the head of each rejected verdict. */
const SYNC_FILE = 'sync.json';
const PROVIDER_FAILURE = 'provider-failure.json';
/** The most files one directory under files/out holds; the rest are refused. */
const FILES_PER_DIRECTORY = 200;
const NUDGE_MAX_CHARS = 200;
/** The most characters of the last error that a state line carries, so a long hook or commit output stays within the wire line limit. */
const ERROR_MAX_CHARS = 2000;
const LOCK_TIMEOUT_MS = 30_000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const VERDICT_COMMIT_MESSAGE = 'Save remote worker changes before the verdict';
/** An outbox entry is <12 digits>-<id>.json; its reply is replies/<id>.json. */
const OUTBOX_ENTRY = /^\d{12}-(.+)\.json$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STARTUP_FILES: ReadonlySet<string> = new Set(['.ready', 'status.json', 'heartbeat.json', 'shutdown-ack.json']);
const LEADER_WORKER_FILES: ReadonlySet<string> = new Set(['inbox.md', 'AGENTS.md', 'shutdown-request.json']);
const LEADER_SHARED_FILES: ReadonlySet<string> = new Set(['config.json', 'manifest.json', 'mailbox/leader-fixed.json']);
const FILES_IN = 'files/in/';
const TASK_FILE = /^tasks\/[^/]+\.json$/;
/** Codes of refusals that a leader file gets as a stored answer with the reason, instead of ending the sync. */
const REFUSAL_CODES: ReadonlySet<string> = new Set(['bad_request', 'not_a_file', 'already_present', 'name_differs']);
/** Codes of rmdir refusals that end the cleanup of folders only: the file that left them empty is already gone. */
const CLEANUP_REFUSAL_CODES: ReadonlySet<string> = new Set(['ENOTEMPTY', 'EPERM', 'EBUSY', 'EACCES']);

/** How a sync ends: a newer connection took over, or the leader closed its input. Any other failure rejects the promise. */
export type HostSyncEnd = 'superseded' | 'input_ended';

export interface HostSyncOptions {
  grant: string;
  worker_id: string;
  /** The bytes of the leader's side of worker_sync. When they end, the sync ends with input_ended. */
  input: NodeJS.ReadableStream;
  /** Receives the lines of the host, each with its line end. */
  output: { write(chunk: string): unknown };
  /** How often the host looks at the outbox, the files of the worker and the agent. */
  tickMs: number;
  /** The longest time without a state line while the state does not change. */
  stateMs: number;
}

export interface HostSyncDeps {
  /** Types text into the agent session of the worker, then presses Enter. Throws when the session is not there. */
  sendKeys(workerId: string, text: string): void;
}

type LeaderFileKind = 'startup' | 'plain' | 'task';
type LeaderLine = Extract<WireLine, { event: 'file' }>;
type ReplyLine = Extract<WireLine, { event: 'reply' }>;
type StoredLine = Extract<WireLine, { event: 'stored' }>;

/**
 * Runs the host end of one worker_sync connection. It resolves with the way the sync ended, and rejects with the error that stopped it.
 * A spec that does not exist, or a grant without the worker permission, is refused before anything is written.
 */
export async function runHostSync(options: HostSyncOptions, deps: HostSyncDeps = { sendKeys: sendKeysToSession }): Promise<HostSyncEnd> {
  return new HostSync(options, deps).run();
}

/** Types text into the agent session of a worker with tmux, then presses Enter. */
function sendKeysToSession(workerId: string, text: string): void {
  // The pane of the session: the window part is empty, so tmux takes the active window of the exact session name.
  const target = `=${workerId}:`;
  if (text !== '') tmux(['send-keys', '-l', '-t', target, '--', text]);
  tmux(['send-keys', '-t', target, 'Enter']);
}

function tmux(args: readonly string[]): void {
  execFileSync('tmux', ['-L', TMUX_SOCKET, ...args], { stdio: 'ignore', windowsHide: true });
}

class HostSync {
  private readonly workerId: string;
  private readonly grant: string;
  private readonly home: string;
  private readonly token = randomUUID();
  private readonly input: NodeJS.ReadableStream;
  private readonly output: HostSyncOptions['output'];
  private readonly deps: HostSyncDeps;
  private readonly tickMs: number;
  private readonly stateMs: number;
  private readonly reader = new LineReader();
  private readonly joiners = new Map<string, PartJoiner>();
  /** Files the host sent and the leader has not stored yet, by wire path; null for a removed file. A verdict keeps the head it was sent at. */
  private readonly pending = new Map<string, { sha256: string | null; head?: string }>();
  /** The stat of each file the host has settled, so a file is read again only when its time or size changes. */
  private readonly memo = new Map<string, string>();
  private readonly sentApi = new Set<string>();
  /** The files whose stored refusal this connection has already announced. */
  private readonly announced = new Set<string>();
  private readonly result: Promise<HostSyncEnd>;
  private resolveResult!: (end: HostSyncEnd) => void;
  private rejectResult!: (error: unknown) => void;
  private heads: Record<string, string> = {};
  private delivered: Record<string, DeliveredEntry> = {};
  private worker = '';
  private stateRoot = '';
  private chain: Promise<void> = Promise.resolve();
  private finished = false;
  private timer: NodeJS.Timeout | undefined;
  private lastError: string | undefined;
  private lastStateKey: string | undefined;
  private lastStateAt = 0;
  /** The run and launch attempt of the last state line sent, as runKey names them, and whether that line said the agent lives. */
  private sentRun: string | undefined;
  private sentAlive = false;
  private wasAlive = false;
  /** Whether this connection has reviewed its files once. Until then no state says drained, so a refusal stored earlier is announced first. */
  private reviewed = false;
  /** The state read last. A tick reads it once; a verdict gate, a file gate or a commit reads it again, and the state line sends this value. */
  private latest!: RemoteWorkerState;

  constructor(options: HostSyncOptions, deps: HostSyncDeps) {
    this.workerId = options.worker_id;
    this.grant = options.grant;
    this.home = remoteWorkerDir(options.worker_id);
    this.input = options.input;
    this.output = options.output;
    this.deps = deps;
    this.tickMs = options.tickMs;
    this.stateMs = options.stateMs;
    this.result = new Promise<HostSyncEnd>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
  }

  run(): Promise<HostSyncEnd> {
    this.start();
    this.timer = setInterval(() => this.enqueue(() => this.tick()), this.tickMs);
    this.input.on('data', (chunk: Buffer | string) => this.onData(chunk));
    this.input.on('end', () => this.enqueue(() => this.finish('input_ended')));
    this.input.on('error', (error: unknown) => this.fail(error));
    this.enqueue(() => this.tick());
    return this.result;
  }

  private start(): void {
    if (!allowedOps(this.grant).includes('worker')) {
      throw new RemoteError('op_not_allowed', `grant ${this.grant} may not run worker operations`);
    }
    const spec = requireGrantSpec(this.workerId, this.grant);
    this.worker = spec.worker;
    this.stateRoot = workerStateRoot(this.workerId, spec.team);
    mkdirSync(this.stateRoot, { recursive: true, mode: DIR_MODE });
    this.heads = stringRecordOf(readJsonObjectOrNull(join(this.home, SYNC_FILE), 'sync_invalid')?.verdict_heads);
    this.writeMarker();
    touchContact(this.workerId);
  }

  private finish(end: HostSyncEnd): void {
    if (this.finished) return;
    this.finished = true;
    clearInterval(this.timer);
    this.resolveResult(end);
  }

  private fail(error: unknown): void {
    if (this.finished) return;
    this.finished = true;
    clearInterval(this.timer);
    this.rejectResult(error);
  }

  private onData(chunk: Buffer | string): void {
    if (this.finished) return;
    try {
      for (const text of this.reader.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)) {
        const line = parseWireLine(text);
        this.enqueue(() => this.handle(line));
      }
    } catch (error) {
      this.fail(error);
    }
  }

  /** Runs one step after the steps before it, so the lines of the leader and the ticks never interleave. */
  private enqueue(step: () => void | Promise<void>): void {
    this.chain = this.chain
      .then(async () => {
        if (!this.finished) await step();
      })
      .catch((error: unknown) => this.fail(error));
  }

  /** Whether this connection still holds the token. When it does not, it writes the superseded line and ends. */
  private current(): boolean {
    if (this.holdsToken()) return true;
    this.write({ event: 'superseded' });
    this.finish('superseded');
    return false;
  }

  private holdsToken(): boolean {
    return readJsonObjectOrNull(join(this.home, SYNC_FILE), 'sync_invalid')?.token === this.token;
  }

  private writeMarker(): void {
    writeJsonAtomic(join(this.home, SYNC_FILE), { token: this.token, verdict_heads: this.heads });
  }

  private write(line: WireLine): void {
    this.output.write(encodeLine(line));
  }

  private async handle(line: WireLine): Promise<void> {
    if (!this.current()) return;
    touchContact(this.workerId);
    switch (line.event) {
      case 'ping':
        return;
      case 'file':
        return this.onFile(line);
      case 'gone':
        return this.onGone(line.path);
      case 'reply':
        return this.onReply(line);
      case 'nudge':
        return this.onNudge(line.text);
      case 'stored':
        return this.onStored(line);
      default:
        throw new RemoteError('bad_line', `the leader sent a ${line.event} line, which the host does not take`);
    }
  }

  private async tick(): Promise<void> {
    if (!this.current()) return;
    this.delivered = readDelivered(this.workerId);
    const before = this.refresh();
    // A new connection, run or launch attempt is named to the leader before its API requests and files, so the leader knows the run of a file before it receives the file.
    if (this.sentRun !== runKey(before.run, before.launch_attempt_id)) this.emitState();
    // The agent has just ended: every file is read again, so the host does not report the worker drained over a change it skipped.
    if (this.wasAlive && !before.alive) this.memo.clear();
    this.wasAlive = before.alive;
    this.sendApi();
    this.sendGone();
    await this.scanFiles(before.head);
    this.reviewed = true;
    this.emitState();
  }

  /** Reads the state of the worker and keeps it as the latest one. */
  private refresh(): RemoteWorkerState {
    this.latest = workerState(this.workerId, this.grant);
    return this.latest;
  }

  /**
   * Called before a file is sent. The run record of a launch attempt is written before the status files of its run, so when run.json names
   * another run or attempt than the leader has, the state is read and sent before the file. Otherwise only run.json is read, so git is not read
   * for each file. Returns false when run.json cannot be read now: the file then waits for the next tick and is not sent with a stale state.
   */
  private stateBeforeFile(): boolean {
    let onDisk: string | undefined;
    try {
      onDisk = this.runOnDisk();
    } catch {
      return false;
    }
    if (onDisk !== undefined && onDisk !== this.sentRun) {
      this.refresh();
      this.emitState(true);
    }
    return true;
  }

  /** The run and launch attempt that run.json names, or undefined when the file is missing. A file that cannot be read throws. */
  private runOnDisk(): string | undefined {
    const run = readJsonObjectOrNull(join(this.home, 'run.json'), 'worker_state_invalid');
    return run === null ? undefined : runKey(run.run, run.launch_attempt_id);
  }

  /**
   * Sends the state when it changed, and at least every stateMs. The clock is the host's. A state read during the review of the files (review)
   * does not announce the end of the agent when the state line before it said the agent of the same run and attempt lives: it names the
   * new head, and the end is announced by the state at the end of the tick, after the files of the tick.
   */
  private emitState(review = false): void {
    const state = this.latest;
    // Before the first start the worker has no run, so run 0 and an empty launch attempt name no attempt of the leader.
    const run = state.run ?? 0;
    const launchAttemptId = state.launch_attempt_id ?? '';
    const held = review && this.sentAlive && this.sentRun === runKey(run, launchAttemptId);
    const body = {
      alive: held || state.alive,
      run,
      launch_attempt_id: launchAttemptId,
      head: state.head ?? '',
      dirty: state.dirty ?? false,
      drained: (held || !this.reviewed) ? false : state.drained,
      ...(state.started === undefined ? {} : { started: state.started }),
      ...(held || state.exit === undefined ? {} : { exit: state.exit }),
      ...(this.lastError === undefined ? {} : { error: this.lastError.slice(0, ERROR_MAX_CHARS) }),
    };
    const key = JSON.stringify(body);
    const now = Date.now();
    if (key === this.lastStateKey && now - this.lastStateAt < this.stateMs) return;
    this.lastStateKey = key;
    this.lastStateAt = now;
    this.sentRun = runKey(body.run, body.launch_attempt_id);
    this.sentAlive = body.alive;
    this.write({ event: 'state', ...body, now: new Date(now).toISOString() });
  }

  /** Sends each unanswered outbox entry once on this connection, in the order of its number. */
  private sendApi(): void {
    const outbox = join(this.home, 'outbox');
    for (const name of namesOf(outbox)) {
      const match = OUTBOX_ENTRY.exec(name);
      if (match === null || this.sentApi.has(name)) continue;
      const id = match[1];
      if (existsSync(join(this.home, 'replies', `${id}.json`))) continue;
      const entry = readJsonObjectOrNull(join(outbox, name), 'outbox_entry_invalid');
      if (entry === null) continue;
      this.sentApi.add(name);
      const { seq, op, input } = entry;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || typeof op !== 'string') {
        throw new RemoteError('outbox_entry_invalid', `${name} is not an outbox entry`);
      }
      const bytes = Buffer.from(JSON.stringify(input ?? {}), 'utf8');
      if (bytes.length > API_MAX_BYTES) {
        this.lastError = `${name}: the request is larger than ${API_MAX_BYTES} bytes`;
        continue;
      }
      for (const fields of encodeParts(bytes)) this.write({ event: 'api', seq, id, op, ...fields });
    }
  }

  /** Tells the leader that a file it has confirmed is gone, once: provider-failure.json, which the leader keeps until it is removed. */
  private sendGone(): void {
    const path = `workers/${this.worker}/${PROVIDER_FAILURE}`;
    const entry = this.delivered[path];
    if (entry === undefined || entry.sha256 === null || this.pending.has(path)) return;
    if (fileVersion(join(this.stateRoot, path)) !== null) return;
    this.pending.set(path, { sha256: null });
    this.write({ event: 'gone', path });
  }

  private async scanFiles(head: string | undefined): Promise<void> {
    const files = this.hostFiles();
    const positions = outPositions(files, this.outPrefix());
    for (const rel of files) await this.scanFile(rel, positions.get(rel), head);
  }

  /** The wire paths of the files the host exchanges for the worker, sorted. */
  private hostFiles(): string[] {
    const workerDir = join(this.stateRoot, 'workers', this.worker);
    const prefix = `workers/${this.worker}/`;
    const files: string[] = [];
    for (const entry of entriesOf(workerDir)) {
      const rel = `${prefix}${entry.name}`;
      if (isRemoteHostFile(this.worker, rel)) files.push(rel);
    }
    collectFiles(join(workerDir, 'files', 'out'), `${prefix}files/out`, files);
    return files.sort();
  }

  private outPrefix(): string {
    return `workers/${this.worker}/files/out/`;
  }

  private async scanFile(rel: string, position: number | undefined, head: string | undefined): Promise<void> {
    const path = join(this.stateRoot, rel);
    const stat = lstatOrNull(path);
    if (stat === null || stat.isDirectory()) return;
    const key = statKey(stat);
    const rejectedVerdict = isVerdictPath(this.worker, rel) && this.delivered[rel]?.rejected !== undefined;
    if (rejectedVerdict) {
      // A rejected verdict is sent again when its head or its bytes change: the leader rejects a verdict it cannot read, and the agent may rewrite it.
      if (this.heads[rel] === (head ?? '') && fileVersion(path) === this.delivered[rel]?.sha256) {
        this.announceStoredRefusal(rel);
        return;
      }
    } else if (this.memo.get(rel) === key) {
      return;
    }
    if (await this.decide(rel, path, stat, position, rejectedVerdict)) this.memo.set(rel, key);
  }

  /** Decides one file. Returns false when it must be looked at again on the next tick, and true when it is settled. */
  private async decide(rel: string, path: string, stat: Stats, position: number | undefined, forced: boolean): Promise<boolean> {
    const outFile = rel.startsWith(this.outPrefix());
    const reason = refusedReason(rel, stat, position, outFile);
    if (reason !== undefined) {
      const version = fileVersion(path);
      if (version === null) return false;
      if (this.delivered[rel]?.sha256 === version) {
        this.announceStoredRefusal(rel);
        return true;
      }
      await this.rejectHere(rel, version, reason);
      return true;
    }
    return outFile ? this.sendOut(rel, path, stat, forced) : this.sendSmall(rel, path, forced);
  }

  private isKnown(rel: string, sha: string, forced: boolean): boolean {
    return (!forced && this.delivered[rel]?.sha256 === sha) || this.pending.get(rel)?.sha256 === sha;
  }

  private sendOut(rel: string, path: string, stat: Stats, forced: boolean): boolean {
    const version = fileVersion(path);
    if (version === null) return false;
    if (this.isKnown(rel, version, forced)) return true;
    if (!this.stateBeforeFile()) return false;
    this.pending.set(rel, { sha256: version });
    this.clearErrorOf(rel);
    this.write({ event: 'out', path: rel, size: stat.size, sha256: version });
    return true;
  }

  private async sendSmall(rel: string, path: string, forced: boolean): Promise<boolean> {
    const bytes = readOrNull(path);
    if (bytes === null) return false;
    const version = sha256Of(bytes);
    if (this.isKnown(rel, version, forced)) return true;
    const verdict = isVerdictPath(this.worker, rel);
    if (verdict) {
      // verdictGate reads the state after the bytes above, and sends it before the verdict.
      const gate = await this.verdictGate(rel, version);
      if (gate !== 'send') return gate === 'settled';
    } else if (!this.stateBeforeFile()) {
      return false;
    }
    // The gate has just read the head that the leader gets in the state line before the verdict: a refusal is answered against it.
    this.pending.set(rel, verdict ? { sha256: version, head: this.latest.head ?? '' } : { sha256: version });
    this.clearErrorOf(rel);
    for (const fields of encodeParts(bytes)) this.write({ event: 'file', path: rel, sha256: version, ...fields });
    return true;
  }

  /**
   * Before a verdict is sent, the worktree is committed when it is dirty. A failed commit waits for the next tick while the agent lives;
   * after the agent has ended, the verdict is recorded as rejected with the reason.
   */
  private async verdictGate(rel: string, sha: string): Promise<'send' | 'retry' | 'settled'> {
    const state = this.refresh();
    if (state.dirty !== true) {
      // The agent may have committed after the head of this tick was read: the leader gets the head before the verdict.
      this.clearErrorOf(rel);
      this.emitState(true);
      return 'send';
    }
    const failure = autoCommitWorkerWorktree(this.worktree(), [CLAUDE_HOOK_SETTINGS_PATH], VERDICT_COMMIT_MESSAGE);
    if (failure === undefined) {
      // The commit moved the head and cleaned the worktree, so the state is read again before it is sent.
      this.clearErrorOf(rel);
      this.refresh();
      this.emitState(true);
      return 'send';
    }
    const reason = `the worker changes were not committed before the verdict: ${failure}`;
    if (state.alive) {
      this.lastError = `${rel}: ${reason}`;
      return 'retry';
    }
    await this.rejectHere(rel, sha, reason);
    return 'settled';
  }

  private worktree(): string {
    return join(remoteWorkerDir(this.workerId), 'worktree');
  }

  /** Clears the last error when it is the refusal of this file, once the file goes out. The errors of other files stay. */
  private clearErrorOf(rel: string): void {
    if (this.lastError?.startsWith(`${rel}: `)) this.lastError = undefined;
  }

  /**
   * Stores one entry of delivered.json under the worker lock. A rejected verdict keeps the head it was sent at in sync.json, so the
   * next tick sends it again when that head changes.
   */
  private async record(rel: string, entry: DeliveredEntry, head?: string): Promise<void> {
    const rejectedVerdict = entry.rejected !== undefined && isVerdictPath(this.worker, rel);
    if (rejectedVerdict) this.heads[rel] = head ?? '';
    await withWorkerLock(this.workerId, () => {
      recordDelivered(this.workerId, { [rel]: entry });
      // A newer connection may have taken the token during a commit; this one must not take it back.
      if (rejectedVerdict && this.holdsToken()) this.writeMarker();
    });
    this.delivered[rel] = entry;
  }

  /**
   * Records a refusal made by the host. The pending version of the file is dropped, so a late answer to it cannot overwrite the refusal.
   * The state is sent at once, so a refusal that is followed by another one in the same tick is still reported.
   */
  private async rejectHere(rel: string, sha: string, reason: string): Promise<void> {
    this.pending.delete(rel);
    await this.record(rel, { sha256: sha, rejected: reason, host_refused: true }, this.latest.head);
    this.setError(`${rel}: ${reason}`);
  }

  /**
   * Announces a refusal the host stored earlier, when this connection skips its file. The connection that stored it may have ended before
   * its state line, so each connection names it once. The stored entry keeps no launch attempt, so a refusal is named again on each later
   * connection that skips the file: this is intended, since the leader may have missed it. A refusal of the leader is not announced.
   */
  private announceStoredRefusal(rel: string): void {
    const entry = this.delivered[rel];
    if (entry === undefined || entry.host_refused !== true || entry.rejected === undefined || this.announced.has(rel)) return;
    this.announced.add(rel);
    this.setError(`${rel}: ${entry.rejected}`);
  }

  /** Sets the last error and sends the state with it. The state is sent with review, so it does not announce the end of the agent before the files of the tick. */
  private setError(error: string): void {
    this.lastError = error;
    this.emitState(true);
  }

  private async onFile(line: LeaderLine): Promise<void> {
    const bytes = this.feed(`file:${line.path}:${line.sha256}`, line, { maxBytes: REMOTE_FILE_MAX_BYTES, sha256: line.sha256 });
    if (bytes === undefined) return;
    const kind = leaderFileKind(this.worker, line.path);
    const rejected = kind === null ? 'the host does not take this path from the leader' : this.place(line.path, kind, bytes);
    if (rejected === undefined && kind === 'startup') await this.record(line.path, { sha256: line.sha256 });
    this.write({ event: 'stored', path: line.path, sha256: line.sha256, ...(rejected === undefined ? {} : { rejected }) });
  }

  private onGone(path: string): void {
    const kind = leaderFileKind(this.worker, path);
    const rejected = kind === null || kind === 'startup' ? 'the host does not take this path from the leader' : this.remove(path);
    this.write({ event: 'stored', path, ...(rejected === undefined ? {} : { rejected }) });
  }

  /** Puts bytes of the leader in place. Returns the refusal reason, or undefined when the file is stored. */
  private place(path: string, kind: LeaderFileKind, bytes: Buffer): string | undefined {
    try {
      const real = resolveInside(this.stateRoot, path);
      refuseOtherNames(this.stateRoot, path);
      if (linkOnPath(this.stateRoot, path)) throw new RemoteError('bad_request', 'a part of the path is a link, which a write does not follow');
      if (kind === 'startup' && existsSync(real)) throw new RemoteError('already_present', 'the host already has this file');
      if (existsSync(real) && statSync(real).isDirectory()) throw new RemoteError('not_a_file', 'the path is a directory');
      mkdirSync(dirname(real), { recursive: true, mode: DIR_MODE });
      const staged = stagingPath();
      writeFileSync(staged, bytes, { mode: FILE_MODE });
      renameSync(staged, real);
      return undefined;
    } catch (error) {
      return refusal(error);
    }
  }

  private remove(path: string): string | undefined {
    try {
      const real = resolveInside(this.stateRoot, path);
      refuseOtherNames(this.stateRoot, path);
      if (linkOnPath(this.stateRoot, path)) throw new RemoteError('bad_request', 'a part of the path is a link, which a removal does not follow');
      if (existsSync(real) && statSync(real).isDirectory()) throw new RemoteError('not_a_file', 'the path is a directory');
      rmSync(real, { force: true });
      this.removeEmptyFolders(path);
      return undefined;
    } catch (error) {
      return refusal(error);
    }
  }

  /**
   * Removes the folders under files/in that a gone file leaves empty, from the deepest up. The folder files/in itself stays. A folder is
   * removed only when no name from the state root down to it is a link, so the cleanup never reaches another folder through one. A folder
   * that cannot be removed now ends the cleanup: the file itself is already gone, so its gone line still gets a stored answer.
   */
  private removeEmptyFolders(path: string): void {
    const base = `workers/${this.worker}/${FILES_IN}`;
    if (!path.startsWith(base)) return;
    const names = path.slice(base.length).split('/');
    for (let depth = names.length - 1; depth >= 1; depth--) {
      const rel = `${base}${names.slice(0, depth).join('/')}`;
      if (linkOnPath(this.stateRoot, rel)) return;
      const dir = join(this.stateRoot, rel);
      const stat = lstatOrNull(dir);
      if (stat === null || !stat.isDirectory() || readdirSync(dir).length > 0) return;
      try {
        rmdirSync(dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== undefined && CLEANUP_REFUSAL_CODES.has(code)) return;
        throw error;
      }
    }
  }

  /** Adds one part of a message of the leader. Returns the whole message with its last part, or undefined while parts are missing. */
  private feed(key: string, fields: PartFields, options: PartJoinerOptions): Buffer | undefined {
    const joiner = this.joiners.get(key) ?? new PartJoiner(options);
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

  /** Stores the reply of the leader for an outbox entry, then confirms it. An entry that is gone gets the confirmation only. */
  private async onReply(line: ReplyLine): Promise<void> {
    if (!UUID.test(line.id)) throw new RemoteError('bad_request', 'a reply names a message id that is not a UUID');
    const bytes = this.feed(`reply:${line.id}`, line, { maxBytes: REMOTE_FILE_MAX_BYTES });
    if (bytes === undefined) return;
    const answer = replyOf(bytes);
    await withFileLock(join(this.home, 'outbox.lock'), () => {
      if (!namesOf(join(this.home, 'outbox')).some((name) => name.endsWith(`-${line.id}.json`))) return;
      mkdirSync(join(this.home, 'replies'), { recursive: true, mode: DIR_MODE });
      writeJsonAtomic(join(this.home, 'replies', `${line.id}.json`), answer);
    }, { timeoutMs: LOCK_TIMEOUT_MS });
    this.write({ event: 'replied', id: line.id });
  }

  /** Types the text into the agent session: control characters are dropped and the text is cut to NUDGE_MAX_CHARS characters. */
  private onNudge(text: string): void {
    const clean = Array.from(text.replace(/\p{Cc}/gu, '')).slice(0, NUDGE_MAX_CHARS).join('');
    try {
      this.deps.sendKeys(this.workerId, clean);
    } catch {
      this.lastError = 'the nudge did not reach the agent session';
    }
  }

  /** The leader's answer to a file, gone or verdict of the host. A stored answer records the version it answers; a stale one is ignored. */
  private async onStored(line: StoredLine): Promise<void> {
    const sent = this.pending.get(line.path);
    if (sent === undefined || (line.sha256 !== undefined && line.sha256 !== sent.sha256)) return;
    this.pending.delete(line.path);
    const entry: DeliveredEntry = line.rejected === undefined ? { sha256: sent.sha256 } : { sha256: sent.sha256, rejected: line.rejected };
    await this.record(line.path, entry, sent.head);
  }
}

/** The part of the path of an ordinary file of the leader, or null when the host does not take the path from the leader. */
function leaderFileKind(worker: string, path: string): LeaderFileKind | null {
  const prefix = `workers/${worker}/`;
  if (path.startsWith(prefix)) {
    const name = path.slice(prefix.length);
    if (STARTUP_FILES.has(name)) return 'startup';
    if (LEADER_WORKER_FILES.has(name)) return 'plain';
    return name.startsWith(FILES_IN) && name.length > FILES_IN.length ? 'plain' : null;
  }
  if (path === `mailbox/${worker}.json` || LEADER_SHARED_FILES.has(path)) return 'plain';
  return TASK_FILE.test(path) ? 'task' : null;
}

function isVerdictPath(worker: string, rel: string): boolean {
  const prefix = `workers/${worker}/`;
  return rel.startsWith(prefix) && VERDICT_FILE.test(rel.slice(prefix.length));
}

/** The reason a host file is not sent, or undefined when it is sent. A file that is over its limit, a link, and a file past the count of its directory are refused. */
function refusedReason(rel: string, stat: Stats, position: number | undefined, outFile: boolean): string | undefined {
  if (stat.isSymbolicLink()) return 'a link is not sent';
  if (outFile) {
    if (position !== undefined && position >= FILES_PER_DIRECTORY) return `more than ${FILES_PER_DIRECTORY} files in one directory`;
    return stat.size > REMOTE_FILE_MAX_BYTES ? `larger than ${REMOTE_FILE_MAX_BYTES} bytes` : undefined;
  }
  const limit = basename(rel) === 'provider-state.json' ? PROVIDER_STATE_MAX_BYTES : HOST_JSON_MAX_BYTES;
  return stat.size > limit ? `larger than ${limit} bytes` : undefined;
}

/** The position of each file under the output prefix within its directory, counted in the order of `files`. */
function outPositions(files: readonly string[], prefix: string): Map<string, number> {
  const counts = new Map<string, number>();
  const positions = new Map<string, number>();
  for (const rel of files) {
    if (!rel.startsWith(prefix)) continue;
    const dir = rel.slice(0, rel.lastIndexOf('/'));
    const index = counts.get(dir) ?? 0;
    positions.set(rel, index);
    counts.set(dir, index + 1);
  }
  return positions;
}

/** Adds the files under a directory, with their wire paths. Links are listed as files and never followed. */
function collectFiles(dir: string, rel: string, out: string[]): void {
  for (const entry of entriesOf(dir)) {
    if (entry.isDirectory()) collectFiles(join(dir, entry.name), `${rel}/${entry.name}`, out);
    else out.push(`${rel}/${entry.name}`);
  }
}

/** The run and launch attempt of a state, in the form the host compares them. */
function runKey(run: unknown, launchAttemptId: unknown): string {
  return `${String(run ?? 0)}:${String(launchAttemptId ?? '')}`;
}

function statKey(stat: Stats): string {
  return `${stat.mtimeMs}:${stat.size}`;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * Whether a name on the way from root down to path is a link. A name that does not exist ends the walk, since no name below it exists either.
 * A removal never follows a link, so a path with one is refused.
 */
function linkOnPath(root: string, path: string): boolean {
  let dir = root;
  for (const name of path.split('/')) {
    dir = join(dir, name);
    const stat = lstatOrNull(dir);
    if (stat === null) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function entriesOf(dir: string): Dirent[] {
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
}

function namesOf(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecordOf(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {};
  const record: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') record[key] = item;
  }
  return record;
}

/** The answer of the team API in a reply: a JSON object with a boolean ok. */
function replyOf(bytes: Buffer): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new RemoteError('bad_reply', 'a reply is not valid JSON');
  }
  if (!isPlainObject(value) || typeof value.ok !== 'boolean') {
    throw new RemoteError('bad_reply', 'a reply is not an answer of the team API');
  }
  return value;
}

/**
 * Throws when a name of the wire path is held under another letter case, which the system finds for that path. On macOS a name held under
 * another Unicode form is the same file, so it is accepted. The names are checked from the root down, so a folder held under another spelling
 * refuses the files in it. Such a file is neither written over nor removed, because it is not the leader's file.
 */
function refuseOtherNames(root: string, path: string): void {
  let dir = root;
  for (const name of path.split('/')) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
    refuseOtherName(dir, name);
    dir = join(dir, name);
  }
}

function refuseOtherName(directory: string, name: string): void {
  if (lstatOrNull(join(directory, name)) === null) return;
  const entries = readdirSync(directory);
  if (entries.includes(name)) return;
  const wanted = name.normalize('NFC');
  if (process.platform === 'darwin' && entries.some((entry) => entry.normalize('NFC') === wanted)) return;
  const folded = wanted.toLowerCase();
  const held = entries.find((entry) => entry.normalize('NFC').toLowerCase() === folded) ?? basename(realpathSync.native(join(directory, name)));
  throw new RemoteError('name_differs', `the host holds this file under another form of its name: ${held}`);
}

/** The reason of a refusal that the leader gets as a stored answer. Any other error ends the sync. */
function refusal(error: unknown): string {
  if (error instanceof RemoteError && REFUSAL_CODES.has(error.code)) return error.message;
  throw error;
}
