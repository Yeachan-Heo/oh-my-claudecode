/**
 * The leader's side of a remote worker's files: what the leader sends the host for one worker, and how it accepts the files the host
 * sends back. Paths are relative to the team state root, with `/` between names. A refused host file leaves the leader's copy as it
 * was, and the answer names why.
 */
import { randomUUID } from 'crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from 'fs';
import { basename, dirname, join } from 'path';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { parseCliWorkerVerdict } from './cli-worker-contract.js';
import { isWirePath, resolveInside, sha256Of, sha256OfFile, writeJsonAtomic } from './remote-files.js';
import { isRemoteHostFile, REMOTE_FILE_MAX_BYTES } from './remote-protocol.js';
import { HOST_JSON_MAX_BYTES, PROVIDER_STATE_MAX_BYTES } from './remote-sync-wire.js';

/** The most entries one directory under files/in or files/out holds. */
export const REMOTE_DIR_MAX_ENTRIES = 200;

const LEADER_FIXED_MAILBOX = 'mailbox/leader-fixed.json';
const FIRST_SYNC_FILES = ['.ready', 'status.json', 'heartbeat.json', 'shutdown-ack.json'] as const;
const TIME_FIELDS = ['updated_at', 'at', 'recorded_at', 'last_turn_at'] as const;
const PROVIDER_STATE_MAX_FUTURE_MS = 60_000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PROVIDER_ERROR_CODE = /^[a-z_]{1,64}$/;
const STATUS_STATES: ReadonlySet<unknown> = new Set(['idle', 'working', 'blocked', 'done', 'failed', 'draining', 'unknown']);
const PROVIDER_STATE_KINDS: ReadonlySet<unknown> = new Set(['working', 'waiting', 'idle', 'failed']);
const PROVIDER_STATE_SOURCES: ReadonlySet<unknown> = new Set(['hook', 'rollout', 'acp']);
const SHUTDOWN_STATUSES: ReadonlySet<unknown> = new Set(['accept', 'reject']);

type HostFileKind =
  | 'ready'
  | 'status'
  | 'heartbeat'
  | 'shutdown-ack'
  | 'verdict'
  | 'provider-session'
  | 'provider-failure'
  | 'provider-state'
  | 'out';

/** The kinds whose file must name the host's launch attempt, and the kinds that name it only when the file has the field. */
const LAUNCH_REQUIRED: ReadonlySet<HostFileKind> = new Set<HostFileKind>(['provider-session', 'provider-failure', 'provider-state']);
const LAUNCH_OPTIONAL: ReadonlySet<HostFileKind> = new Set<HostFileKind>(['status', 'verdict']);

const HOST_JSON_KINDS: ReadonlyMap<string, HostFileKind> = new Map<string, HostFileKind>([
  ['status.json', 'status'],
  ['heartbeat.json', 'heartbeat'],
  ['shutdown-ack.json', 'shutdown-ack'],
  ['provider-session.json', 'provider-session'],
  ['provider-failure.json', 'provider-failure'],
  ['provider-state.json', 'provider-state'],
]);

/**
 * The hash of a file the leader has read, with the size and mtime it had then. The hash is reused while both are unchanged. One cache
 * belongs to one worker: a scan drops the entries of the files it does not send.
 */
export type LeaderFileCache = Map<string, { size: number; mtimeMs: number; sha256: string }>;

/** One file the leader sends: its wire path, the sha256 of its bytes, and read() for the bytes, which are read only when they are sent. */
export interface LeaderFile {
  path: string;
  sha256: string;
  read(): Buffer;
}

/** The leader's paths in instruction files, and the host's paths for the same places. */
export interface RemoteTextRewrite {
  /** The leader's team state root, written as $OMC_TEAM_STATE_ROOT on the host. */
  localStateRoot: string;
  /** The leader's copy of the repository, and its path on the host. */
  localRepo: string;
  remoteRepo: string;
  /** The omc command prefix the leader's instructions use, and the one the host runs. */
  localCliPrefix: string;
  remoteCliPrefix: string;
}

export interface LeaderFilesInput {
  /** The team state root on the leader. */
  teamRoot: string;
  worker: string;
  /** WorkerInfo.assigned_tasks of the worker. */
  assignedTasks: readonly string[];
  /** True only for the first sync of a worker start, which also sends the start files. */
  firstSync: boolean;
  rewrite: RemoteTextRewrite;
  /** The hashes kept from the last scan of this worker. Created with new Map(); without it every file is hashed on each scan. */
  cache?: LeaderFileCache;
}

export interface LeaderFiles {
  files: LeaderFile[];
  /** Why some files are not sent, for the worker's remote.log and remote-link.json. */
  problems: string[];
}

export interface HostFileInput {
  /** The team state root on the leader. */
  teamRoot: string;
  worker: string;
  /** The wire path of the file, relative to the team state root. */
  path: string;
  bytes: Buffer;
  /** The last state line of the host: its clock, the launch attempt it reports, and the leader's clock when the line arrived. */
  hostState: { now: string; launch_attempt_id?: string; received_ms: number };
  /** The launch attempt of the current panel. It replaces the host's launch attempt in the files that carry one. */
  panelLaunchAttemptId: string;
  /** The leader's clock, in milliseconds since the epoch. */
  nowMs: number;
}

/** The answer to a file from the host. `rejected` names why it was refused; without it the file is stored. */
export interface HostFileAnswer {
  rejected?: string;
}

/**
 * The files the leader sends the host for one worker, read from the leader's state now. The start files go out only on the first
 * sync. A task goes out when the worker owns it or is assigned to it, and a claim held by another worker loses its token. The
 * worker's own messages go out as a copy of leader-fixed.json. inbox.md and AGENTS.md get the host's paths.
 */
export function leaderFilesFor(input: LeaderFilesInput): LeaderFiles {
  const { teamRoot, worker, rewrite, cache } = input;
  const workerDir = `workers/${worker}`;
  const files: LeaderFile[] = [];
  const problems: string[] = [];

  addRegular(files, teamRoot, 'config.json', cache);
  addRegular(files, teamRoot, 'manifest.json', cache);
  addRegular(files, teamRoot, `mailbox/${worker}.json`, cache);
  addLeaderFixed(files, problems, teamRoot, worker);
  addTasks(files, problems, teamRoot, worker, input.assignedTasks);

  const inbox = readRegular(join(teamRoot, workerDir, 'inbox.md'));
  if (inbox !== null) {
    const rewritten = rewriteText(inbox.toString('utf8'), rewrite);
    files.push(derivedFile(`${workerDir}/inbox.md`, Buffer.from(`Read $OMC_TEAM_STATE_ROOT/${workerDir}/AGENTS.md first.\n${rewritten}`)));
  }
  addText(files, teamRoot, `${workerDir}/AGENTS.md`, rewrite);
  addRegular(files, teamRoot, `${workerDir}/shutdown-request.json`, cache);
  collectFilesIn(join(teamRoot, workerDir, 'files', 'in'), `${workerDir}/files/in`, files, problems, cache);

  if (input.firstSync) {
    for (const name of FIRST_SYNC_FILES) addRegular(files, teamRoot, `${workerDir}/${name}`, cache);
  }
  if (cache !== undefined) pruneCache(cache, files);
  return { files, problems };
}

/**
 * Stores one file the host sent. Only the paths the host may send for this worker are accepted, and JSON is checked against the
 * shape its reader accepts. Launch attempts are checked and replaced by the panel's, and clock fields move by the difference between
 * the two clocks. Nothing is written unless the file passes every check.
 */
export function acceptHostFile(input: HostFileInput): HostFileAnswer {
  try {
    storeHostFile(input);
    return {};
  } catch (error) {
    if (error instanceof RemoteError) return { rejected: error.message };
    const code = pathRefusalCode(error);
    if (code !== undefined) return { rejected: `the leader cannot store this path (${code})` };
    throw error;
  }
}

function storeHostFile(input: HostFileInput): void {
  const { teamRoot, worker, path, bytes } = input;
  if (!isRemoteHostFile(worker, path)) refuse('the host may not send this path for the worker');
  const kind = hostFileKind(worker, path);
  const target = resolveInside(teamRoot, path);
  if (lstatOrNull(target)?.isDirectory()) refuse('the leader holds a directory at this path');

  if (kind === 'out') {
    if (bytes.length > REMOTE_FILE_MAX_BYTES) refuse('the file is larger than 64 MiB');
    refuseIfOutFull(join(teamRoot, `workers/${worker}/files/out`), path.slice(`workers/${worker}/files/out/`.length).split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeBytesAtomic(target, bytes);
    return;
  }
  if (kind === 'ready') {
    if (bytes.length > HOST_JSON_MAX_BYTES) refuse('the file is larger than 64 KiB');
    mkdirSync(dirname(target), { recursive: true });
    writeBytesAtomic(target, bytes);
    return;
  }

  const record = parseHostJson(bytes, kind);
  const hostMs = Date.parse(input.hostState.now);
  if (!Number.isFinite(hostMs)) refuse('the host state has no readable clock');
  checkLaunchAttempt(kind, record, input.hostState.launch_attempt_id, input.panelLaunchAttemptId);
  moveClock(record, input.hostState.received_ms - hostMs);
  if (kind === 'provider-session') record.transcript_path = null;
  if (kind === 'provider-state') delete record.transcript_path;

  checkShape(kind, record, jsonText(record), input.nowMs);
  mkdirSync(dirname(target), { recursive: true });
  writeJsonAtomic(target, record);
}

/**
 * Refuses a file under files/out that would add an entry to a directory which already holds the limit. A new file counts only the entries
 * that are not directories, as the host counts them; a new directory counts every entry. A directory that the file needs and that does not
 * exist yet is an entry of the directory above it, and everything below it is new and empty, so the walk stops there. A name that lstat
 * finds only under another letter case is refused, since the file would be stored over the one that is there.
 */
function refuseIfOutFull(directory: string, names: readonly string[]): void {
  const [name, ...rest] = names;
  if (name === undefined) return;
  const child = join(directory, name);
  const stat = lstatOrNull(child);
  if (stat === null) {
    if (entryCount(directory, rest.length === 0) >= REMOTE_DIR_MAX_ENTRIES) {
      refuse(`the directory already holds ${REMOTE_DIR_MAX_ENTRIES} entries`);
    }
    return;
  }
  refuseIfNameDiffers(directory, child, name);
  // The last name is a file that replaces the one there; a file in the way of a directory is refused when the directory is made.
  if (rest.length === 0 || !stat.isDirectory()) return;
  refuseIfOutFull(child, rest);
}

/**
 * Refuses a name that lstat found only because the system ignores letter case. The directory must hold the name itself. Only macOS treats
 * two Unicode forms of one name as the same file, so only there is a name in another form accepted. The refusal names the entry the
 * leader holds.
 */
function refuseIfNameDiffers(directory: string, child: string, name: string): void {
  const entries = readdirSync(directory);
  if (entries.includes(name)) return;
  const wanted = name.normalize('NFC');
  if (process.platform === 'darwin' && entries.some((entry) => entry.normalize('NFC') === wanted)) return;
  const folded = wanted.toLowerCase();
  const held = entries.find((entry) => entry.normalize('NFC').toLowerCase() === folded) ?? basename(realpathSync.native(child));
  refuse(`the leader holds this file under another form of its name: ${held}`);
}

function hostFileKind(worker: string, path: string): HostFileKind {
  const rest = path.slice(`workers/${worker}/`.length);
  if (rest.startsWith('files/out/')) return 'out';
  if (rest === '.ready') return 'ready';
  // isRemoteHostFile admits nothing else, so what is left is a verdict file.
  return HOST_JSON_KINDS.get(rest) ?? 'verdict';
}

function parseHostJson(bytes: Buffer, kind: HostFileKind): Record<string, unknown> {
  const max = kind === 'provider-state' ? PROVIDER_STATE_MAX_BYTES : HOST_JSON_MAX_BYTES;
  if (bytes.length > max) refuse(`the file is larger than ${max} bytes`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    refuse('the file is not valid JSON');
  }
  if (!isRecord(parsed)) refuse('the file is not a JSON object');
  return parsed;
}

/**
 * A file of a kind that carries a launch attempt must name the host's launch, and is written with the panel's. A status file or a
 * verdict carries one only sometimes, so it is checked only when the field is there. A missing field is never added.
 */
function checkLaunchAttempt(
  kind: HostFileKind,
  record: Record<string, unknown>,
  hostLaunchAttemptId: string | undefined,
  panelLaunchAttemptId: string,
): void {
  if (!LAUNCH_REQUIRED.has(kind) && !(LAUNCH_OPTIONAL.has(kind) && 'launch_attempt_id' in record)) return;
  const value = record.launch_attempt_id;
  if (typeof value !== 'string' || value !== hostLaunchAttemptId) {
    refuse('launch_attempt_id is not the launch attempt the host reports');
  }
  record.launch_attempt_id = panelLaunchAttemptId;
}

/** Moves the clock fields by the difference between the leader's clock and the host's. Missing and empty fields stay as they are. */
function moveClock(record: Record<string, unknown>, offsetMs: number): void {
  if (offsetMs === 0) return;
  for (const key of TIME_FIELDS) {
    const value = record[key];
    if (typeof value !== 'string' || value === '') continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) record[key] = new Date(ms + offsetMs).toISOString();
  }
}

/**
 * The shape each reader accepts. The readers of provider-state, provider-session, shutdown-ack and provider-failure are private or
 * read a path, so their rules are kept here. The verdict is checked by parseCliWorkerVerdict.
 */
function checkShape(kind: HostFileKind, record: Record<string, unknown>, text: string, nowMs: number): void {
  switch (kind) {
    case 'status':
      if (!STATUS_STATES.has(record.state)) refuse('status.json has no known state');
      if (record.updated_at !== undefined && typeof record.updated_at !== 'string') refuse('status.json has a bad updated_at');
      return;
    case 'heartbeat':
      if (typeof record.last_turn_at !== 'string') refuse('heartbeat.json has no last_turn_at');
      return;
    case 'shutdown-ack':
      if (!SHUTDOWN_STATUSES.has(record.status)) refuse('shutdown-ack.json has no accept or reject status');
      if (record.reason !== undefined && typeof record.reason !== 'string') refuse('shutdown-ack.json has a bad reason');
      if (record.updated_at !== undefined && !isTimestamp(record.updated_at)) refuse('shutdown-ack.json has a bad updated_at');
      return;
    case 'verdict':
      try {
        parseCliWorkerVerdict(text);
      } catch (error) {
        refuse(error instanceof Error ? error.message : 'the verdict is not valid');
      }
      return;
    case 'provider-session':
      if (!isProviderSession(record)) refuse('provider-session.json has the wrong shape');
      return;
    case 'provider-failure':
      if (!isProviderFailure(record)) refuse('provider-failure.json has the wrong shape');
      return;
    case 'provider-state':
      if (!isProviderState(record, nowMs)) refuse('provider-state.json has the wrong shape');
      return;
    case 'ready':
    case 'out':
      return;
  }
}

function isProviderSession(record: Record<string, unknown>): boolean {
  return record.schema_version === 1
    && (record.provider === 'claude' || record.provider === 'codex')
    && typeof record.session_id === 'string' && SESSION_ID_PATTERN.test(record.session_id)
    && (record.transcript_path === null || typeof record.transcript_path === 'string')
    && typeof record.cwd === 'string'
    && (record.launch_attempt_id === null || typeof record.launch_attempt_id === 'string')
    && (record.host_pid === null || typeof record.host_pid === 'number')
    && (record.source === 'hook' || record.source === 'rollout')
    && typeof record.recorded_at === 'string';
}

function isProviderFailure(record: Record<string, unknown>): boolean {
  return record.schema_version === 1
    && typeof record.error === 'string' && PROVIDER_ERROR_CODE.test(record.error)
    && isTimestamp(record.at)
    && (record.launch_attempt_id === null || typeof record.launch_attempt_id === 'string');
}

function isProviderState(record: Record<string, unknown>, nowMs: number): boolean {
  if (record.schema_version !== 1 || typeof record.provider !== 'string') return false;
  if (!PROVIDER_STATE_SOURCES.has(record.source) || !PROVIDER_STATE_KINDS.has(record.state)) return false;
  if (typeof record.updated_at !== 'string') return false;
  const updatedMs = Date.parse(record.updated_at);
  return Number.isFinite(updatedMs) && updatedMs <= nowMs + PROVIDER_STATE_MAX_FUTURE_MS;
}

function isTimestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/**
 * Writes bytes through a temporary file in the same directory, so a reader sees the old file or the new one, never half. The temporary
 * name has the same length whatever the target name is, so a long target name does not make the staging write fail.
 */
function writeBytesAtomic(path: string, bytes: Buffer): void {
  const staging = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(staging, bytes, { mode: 0o600 });
    renameSync(staging, path);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}

/** The entries of a directory, or only those that are not directories. A directory that does not exist holds none. */
function entryCount(directory: string, filesOnly: boolean): number {
  if (!existsSync(directory)) return 0;
  const entries = readdirSync(directory, { withFileTypes: true });
  return filesOnly ? entries.filter((entry) => !entry.isDirectory()).length : entries.length;
}

/**
 * The errno codes that mean the leader cannot store a host file under its path: a name too long, a file or a directory in the way, or a
 * name this system does not accept. Such a file is refused; every other failure of the disk is still raised.
 */
const PATH_REFUSAL_CODES: ReadonlySet<string> = new Set(['EEXIST', 'EINVAL', 'EISDIR', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR']);

function pathRefusalCode(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && PATH_REFUSAL_CODES.has(code) ? code : undefined;
}

function refuse(message: string): never {
  throw new RemoteError('rejected', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Whether a file the leader sent is no longer in its state. A link counts as present. A directory in its place counts as missing: the host's
 * file under the path is removed first, so the files the directory holds are sent under it. Each name of the path must be held exactly as
 * it is written, so a file or a folder that the leader renamed only in letter case is missing under its old name.
 */
export function leaderFileMissing(teamRoot: string, path: string): boolean {
  let dir = teamRoot;
  for (const name of path.split('/')) {
    if (!holdsName(dir, name)) return true;
    dir = join(dir, name);
  }
  const stat = lstatOrNull(dir);
  return stat === null || stat.isDirectory();
}

/** Whether a directory holds the name itself. Only macOS takes another Unicode form of a name as the same name. */
function holdsName(directory: string, name: string): boolean {
  const stat = lstatOrNull(directory);
  if (stat === null || !stat.isDirectory()) return false;
  const entries = readdirSync(directory);
  if (entries.includes(name)) return true;
  const wanted = name.normalize('NFC');
  return process.platform === 'darwin' && entries.some((entry) => entry.normalize('NFC') === wanted);
}

/** The stat of a path without following a link, or null when nothing is there. */
function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** The bytes of a regular file, or null when it is missing or is not a regular file. A link is never followed. */
function readRegular(path: string): Buffer | null {
  const stat = lstatOrNull(path);
  return stat !== null && stat.isFile() ? readFileSync(path) : null;
}

/** A file made from the leader's state. Its bytes are kept until they are sent. */
function derivedFile(path: string, bytes: Buffer): LeaderFile {
  return { path, sha256: sha256Of(bytes), read: () => bytes };
}

/**
 * A file of the leader's state. Its hash comes from the cache while its size and mtime are unchanged, and its bytes are read only when it
 * is sent. The stat is taken before the hash, so a change during the hash is seen by the next scan.
 */
function diskFile(path: string, absolute: string, stat: Stats, cache: LeaderFileCache | undefined): LeaderFile {
  const read = (): Buffer => readFileSync(absolute);
  const cached = cache?.get(path);
  if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return { path, sha256: cached.sha256, read };
  const sha256 = sha256OfFile(absolute);
  cache?.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, sha256 });
  return { path, sha256, read };
}

/** Drops the hashes of the files this scan does not send, so the cache keeps only the files the worker still has. */
function pruneCache(cache: LeaderFileCache, files: readonly LeaderFile[]): void {
  const sent = new Set(files.map((file) => file.path));
  for (const path of Array.from(cache.keys())) {
    if (!sent.has(path)) cache.delete(path);
  }
}

function addRegular(files: LeaderFile[], teamRoot: string, path: string, cache: LeaderFileCache | undefined): void {
  const absolute = join(teamRoot, path);
  const stat = lstatOrNull(absolute);
  if (stat !== null && stat.isFile()) files.push(diskFile(path, absolute, stat, cache));
}

function addText(files: LeaderFile[], teamRoot: string, path: string, rewrite: RemoteTextRewrite): void {
  const bytes = readRegular(join(teamRoot, path));
  if (bytes !== null) files.push(derivedFile(path, Buffer.from(rewriteText(bytes.toString('utf8'), rewrite))));
}

/** The leader's copy of the mailbox with only the messages the worker sent. The rest of the file is kept. */
function addLeaderFixed(files: LeaderFile[], problems: string[], teamRoot: string, worker: string): void {
  const bytes = readRegular(join(teamRoot, LEADER_FIXED_MAILBOX));
  if (bytes === null) return;
  const parsed = parseJsonOrNull(bytes);
  if (!isRecord(parsed) || !Array.isArray(parsed.messages)) {
    problems.push(`${LEADER_FIXED_MAILBOX}: not a mailbox, not sent`);
    return;
  }
  const messages = parsed.messages.filter((message) => isRecord(message) && message.from_worker === worker);
  files.push(derivedFile(LEADER_FIXED_MAILBOX, Buffer.from(jsonText({ ...parsed, messages }))));
}

/**
 * The tasks of the worker: those it owns and those it is assigned to. A claim held by another worker loses its token, which the
 * worker must not see.
 */
function addTasks(files: LeaderFile[], problems: string[], teamRoot: string, worker: string, assignedTasks: readonly string[]): void {
  const directory = join(teamRoot, 'tasks');
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith('.json')) continue;
    const bytes = readRegular(join(directory, name));
    if (bytes === null) continue;
    const task = parseJsonOrNull(bytes);
    if (!isRecord(task)) {
      problems.push(`tasks/${name}: not a task, not sent`);
      continue;
    }
    const assigned = typeof task.id === 'string' && assignedTasks.includes(task.id);
    if (task.owner !== worker && !assigned) continue;
    const claim = task.claim;
    if (isRecord(claim) && claim.owner !== worker) delete claim.token;
    files.push(derivedFile(`tasks/${name}`, Buffer.from(jsonText(task))));
  }
}

/** The regular files under a directory. A directory holds at most REMOTE_DIR_MAX_ENTRIES entries, and a file at most 64 MiB. */
function collectFilesIn(directory: string, prefix: string, files: LeaderFile[], problems: string[], cache: LeaderFileCache | undefined): void {
  const stat = lstatOrNull(directory);
  if (stat === null || !stat.isDirectory()) return;
  const names = readdirSync(directory).sort();
  if (names.length > REMOTE_DIR_MAX_ENTRIES) {
    problems.push(`${prefix}: ${names.length - REMOTE_DIR_MAX_ENTRIES} entries over the ${REMOTE_DIR_MAX_ENTRIES} limit, not sent`);
  }
  const firstByForm = new Map<string, string>();
  for (const name of names.slice(0, REMOTE_DIR_MAX_ENTRIES)) {
    const path = `${prefix}/${name}`;
    if (!isWirePath(path)) {
      problems.push(`${path}: the name cannot be sent, not sent`);
      continue;
    }
    // Names equal under Unicode normalization would be stored over each other on a host such as macOS, so only the first one sent in sorted order is kept.
    const form = name.normalize('NFC');
    const first = firstByForm.get(form);
    if (first !== undefined) {
      problems.push(`${path}: the same name as ${prefix}/${first} in another Unicode form, not sent`);
      continue;
    }
    const entry = join(directory, name);
    const entryStat = lstatSync(entry);
    if (entryStat.isDirectory()) {
      const sentBefore = files.length;
      collectFilesIn(entry, path, files, problems, cache);
      if (files.length > sentBefore) firstByForm.set(form, name);
    } else if (entryStat.isFile()) {
      if (entryStat.size > REMOTE_FILE_MAX_BYTES) {
        problems.push(`${path}: larger than 64 MiB, not sent`);
      } else {
        files.push(diskFile(path, entry, entryStat, cache));
        firstByForm.set(form, name);
      }
    }
  }
}

function parseJsonOrNull(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * The leader's paths in a text file, replaced by the host's. The state root and the repository are plain paths. The omc prefix is
 * matched as a whole word, so it does not change `.omc` or a longer name that contains it.
 */
function rewriteText(text: string, rewrite: RemoteTextRewrite): string {
  const withState = replaceLiteral(text, rewrite.localStateRoot, '$OMC_TEAM_STATE_ROOT');
  const withRepo = replaceLiteral(withState, rewrite.localRepo, rewrite.remoteRepo);
  return replaceWord(withRepo, rewrite.localCliPrefix, rewrite.remoteCliPrefix);
}

/**
 * Replaces a path only where it ends at a name boundary, so `/x/repo` does not change `/x/repo-old`. A path that ends with a separator is
 * complete. After any other path a dot ends the name when no name character follows it, as at the end of a sentence.
 */
function replaceLiteral(text: string, from: string, to: string): string {
  if (from === '') return text;
  let out = '';
  let start = 0;
  for (;;) {
    const at = text.indexOf(from, start);
    if (at === -1) return out + text.slice(start);
    out += text.slice(start, at) + (isNameBoundary(text, from, at) ? to : from);
    start = at + from.length;
  }
}

/**
 * Whether the text before a match is a prefix that does not make the match part of a name: the `://` of a URL, or a short option such as
 * `-I` that is set apart from what comes before it.
 */
function isAfterPrefix(text: string, start: number): boolean {
  if (start >= 3 && text.slice(start - 3, start) === '://') return true;
  if (start < 2 || !/^-[A-Za-z]$/.test(text.slice(start - 2, start))) return false;
  const beforeOption: string | undefined = text[start - 3];
  return beforeOption === undefined || !/[\w./\\-]/.test(beforeOption);
}

/** Whether the match of `from` at `start` is a whole name: no name character before it, and none after it that continues the name. */
function isNameBoundary(text: string, from: string, start: number): boolean {
  const before: string | undefined = text[start - 1];
  if (before !== undefined && /[\w./\\-]/.test(before) && !isAfterPrefix(text, start)) return false;
  if (/[\\/]$/.test(from)) return true;
  const end = start + from.length;
  const after: string | undefined = text[end];
  if (after === undefined) return true;
  if (after === '.') {
    const next: string | undefined = text[end + 1];
    return next === undefined || !/[\w-]/.test(next);
  }
  return !/[\w-]/.test(after);
}

function replaceWord(text: string, word: string, to: string): string {
  if (word === '') return text;
  const isPartOfName = (char: string | undefined): boolean => char !== undefined && /[\w./\\-]/.test(char);
  let out = '';
  let from = 0;
  for (;;) {
    const at = text.indexOf(word, from);
    if (at === -1) return out + text.slice(from);
    const end = at + word.length;
    out += text.slice(from, at);
    out += isPartOfName(text[at - 1]) || isPartOfName(text[end]) ? word : to;
    from = end;
  }
}
