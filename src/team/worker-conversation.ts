/**
 * The conversation a team worker runs: a Claude Code session or a Codex rollout, recorded per launch attempt in
 * `workers/<worker>/provider-session.json`. The worker's session hook writes that record (scripts/lib/worker-conversation.mjs).
 * A Codex worker without one is matched here: by the launch marker in the rollout, or, when the worker has a worktree of
 * its own, by the single rollout started since the launch.
 */
import { existsSync, readdirSync } from 'fs';
import { open, readFile, type FileHandle } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { discoverCodexSessions } from '../features/session-import/discover.js';
import { atomicWriteJson } from './fs-utils.js';
import { WORKER_NAME_SAFE_PATTERN } from './contracts.js';
import { absPath, TeamPaths } from './state-paths.js';
import { validateTeamName } from './team-name.js';
import type { TeamConfig, WorkerInfo } from './types.js';
import { codexWorkerHome } from './worker-permissions.js';

const RECORD_FILE = 'provider-session.json';
const SCHEMA_VERSION = 1;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * Ids given to a provider CLI as an argument or looked up as a file name: no leading `-` (read as an option), no path
 * separator. The same shape as SESSION_ID_PATTERN in scripts/lib/auto-memory-store.mjs.
 */
const RESUMABLE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Rollouts are matched from this long before the provider start: the start record and the rollout clock may differ. */
const START_SLACK_MS = 5_000;
const CHUNK_BYTES = 64 * 1024;
/** Bounds the marker reads kept: the least recently read rollout is forgotten first. */
const MARKER_READS_MAX = 512;

/** A marker read of one rollout: the size and modification time it had, and whether it held the marker. */
interface MarkerRead {
  size: number;
  mtimeMs: number;
  holds: boolean;
}
/** Marker reads by rollout path and marker, so a rollout that has not changed is not read again. */
const markerReads = new Map<string, MarkerRead>();

export interface WorkerConversation {
  schema_version: 1;
  provider: 'claude' | 'codex';
  session_id: string;
  transcript_path: string | null;
  cwd: string;
  launch_attempt_id: string | null;
  host_pid: number | null;
  source: 'hook' | 'rollout';
  recorded_at: string;
}

function isWorkerConversation(value: unknown): value is WorkerConversation {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.schema_version === SCHEMA_VERSION
    && (record.provider === 'claude' || record.provider === 'codex')
    && typeof record.session_id === 'string' && SESSION_ID_PATTERN.test(record.session_id)
    && (record.transcript_path === null || typeof record.transcript_path === 'string')
    && typeof record.cwd === 'string'
    && (record.launch_attempt_id === null || typeof record.launch_attempt_id === 'string')
    && (record.host_pid === null || typeof record.host_pid === 'number')
    && (record.source === 'hook' || record.source === 'rollout')
    && typeof record.recorded_at === 'string';
}

/** Team and worker names are path segments of the state root, so both are checked before any path is built. */
function hasSafeNames(teamName: string, workerName: string): boolean {
  try {
    validateTeamName(teamName);
  } catch {
    return false;
  }
  return WORKER_NAME_SAFE_PATTERN.test(workerName);
}

function recordPath(teamName: string, workerName: string, cwd: string): string {
  return absPath(cwd, `${TeamPaths.workerDir(teamName, workerName)}/${RECORD_FILE}`);
}

/** The conversation recorded for the worker; null when there is no record, it is not valid JSON, or its shape is unknown. */
export async function readWorkerConversation(
  teamName: string,
  workerName: string,
  cwd: string,
): Promise<WorkerConversation | null> {
  if (!hasSafeNames(teamName, workerName)) return null;
  try {
    const value: unknown = JSON.parse(await readFile(recordPath(teamName, workerName, cwd), 'utf8'));
    return isWorkerConversation(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The Codex home the worker reads its config from. A worker with neither a launch env nor an account home has no
 * known home; `{}` is a known launch env, which means the default home.
 */
export function codexHomeOfWorker(worker: WorkerInfo): string | null {
  if (worker.launch_env === undefined && worker.cli_home === undefined) return null;
  const home = codexWorkerHome(worker.launch_env ?? {}, worker.cli_home);
  if ('unknown' in home) return null;
  return home.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

function rememberMarkerRead(key: string, read: MarkerRead): void {
  markerReads.delete(key);
  markerReads.set(key, read);
  if (markerReads.size <= MARKER_READS_MAX) return;
  const oldest = markerReads.keys().next().value;
  if (oldest !== undefined) markerReads.delete(oldest);
}

/** Whether the open file holds `needle` as bytes, read in chunks; see fileHolds. */
async function holdsInChunks(handle: FileHandle, needle: Buffer): Promise<boolean> {
  const buffer = Buffer.alloc(needle.length - 1 + CHUNK_BYTES);
  let kept = 0;
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, kept, CHUNK_BYTES, position);
    if (bytesRead === 0) return false;
    const filled = kept + bytesRead;
    if (buffer.subarray(0, filled).includes(needle)) return true;
    kept = Math.min(needle.length - 1, filled);
    buffer.copy(buffer, 0, filled - kept, filled);
    position += bytesRead;
  }
}

/**
 * Whether the file holds `marker` as bytes. Read in chunks: the last `marker.length - 1` bytes of a chunk are kept, so a
 * match across a chunk edge is found. A file unchanged since its last read (same size and modification time) is not read
 * again. An unreadable file holds nothing.
 */
async function fileHolds(path: string, marker: string): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch {
    return false;
  }
  try {
    const { size, mtimeMs } = await handle.stat();
    const key = `${path}\0${marker}`;
    const seen = markerReads.get(key);
    if (seen && seen.size === size && seen.mtimeMs === mtimeMs) return seen.holds;
    const holds = await holdsInChunks(handle, Buffer.from(marker));
    rememberMarkerRead(key, { size, mtimeMs, holds });
    return holds;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface CodexWorkerConversationQuery {
  codexHome: string;
  workerCwd: string;
  launchAttemptId: string;
  /** Rollouts last modified before this time (ms since epoch) are not read. */
  startedAfterMs: number;
  /** The worker has a worktree of its own, so the only new rollout of its cwd can be its own. */
  exclusiveCwd: boolean;
}

export interface FoundCodexConversation {
  sessionId: string;
  transcriptPath: string;
}

/**
 * The Codex rollout of a launch attempt. The first message of a launch carries `[launch:<first 12 characters>]`: exactly one
 * rollout of the cwd holding it is the conversation. Without any such rollout, and only for an exclusive cwd, exactly one
 * rollout started since the launch is. Anything else is no conversation. Rollouts are read asynchronously, so a large one
 * does not stall the caller's event loop.
 */
export async function findCodexWorkerConversation(query: CodexWorkerConversationQuery): Promise<FoundCodexConversation | null> {
  const candidates = discoverCodexSessions(query.workerCwd, query.codexHome, { modifiedAfterMs: query.startedAfterMs });
  const marker = `[launch:${query.launchAttemptId.slice(0, 12)}]`;
  const marked: typeof candidates = [];
  for (const session of candidates) {
    if (await fileHolds(session.path, marker)) marked.push(session);
  }
  if (marked.length > 0) return marked.length === 1 ? foundOf(marked[0]!) : null;
  if (!query.exclusiveCwd) return null;
  const started = candidates.filter(
    (session) => session.startedAt !== undefined && Date.parse(session.startedAt) >= query.startedAfterMs,
  );
  return started.length === 1 ? foundOf(started[0]!) : null;
}

function foundOf(session: { sessionId: string; path: string }): FoundCodexConversation | null {
  return SESSION_ID_PATTERN.test(session.sessionId)
    ? { sessionId: session.sessionId, transcriptPath: session.path }
    : null;
}

/** When the provider of a launch attempt started, from its start record (`written_at`); undefined when unknown. */
async function providerStartedAtMs(teamName: string, workerName: string, attemptId: string, cwd: string): Promise<number | undefined> {
  try {
    const path = absPath(cwd, TeamPaths.workerLaunchStarted(teamName, workerName, attemptId));
    const record = JSON.parse(await readFile(path, 'utf8')) as { attempt_id?: unknown; written_at?: unknown };
    if (record.attempt_id !== attemptId || typeof record.written_at !== 'string') return undefined;
    const startedMs = Date.parse(record.written_at);
    return Number.isFinite(startedMs) ? startedMs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The conversation of the worker's current launch attempt. A record of that attempt and of the worker's provider is returned
 * as it is; a record of another provider is another conversation (a Codex worker that runs `claude -p` writes one) and is
 * not returned. For a Codex worker without one, the rollout is found and recorded (source "rollout", no host pid). Other
 * providers, and a Codex worker whose home, start or rollout cannot be told, have no conversation here. The record is written
 * only where the worker's state directory exists: nothing is created for a team that is gone.
 */
export async function resolveWorkerConversation(
  config: Pick<TeamConfig, 'name'>,
  worker: WorkerInfo,
  cwd: string,
): Promise<WorkerConversation | null> {
  const attemptId = worker.launch_attempt_id;
  if (attemptId === undefined || !hasSafeNames(config.name, worker.name)) return null;
  const recorded = await readWorkerConversation(config.name, worker.name, cwd);
  if (recorded?.launch_attempt_id === attemptId && recorded.provider === worker.worker_cli) return recorded;
  if (worker.worker_cli !== 'codex' || worker.working_dir === undefined) return null;
  const codexHome = codexHomeOfWorker(worker);
  const startedMs = await providerStartedAtMs(config.name, worker.name, attemptId, cwd);
  if (codexHome === null || startedMs === undefined) return null;
  const found = await findCodexWorkerConversation({
    codexHome,
    workerCwd: worker.working_dir,
    launchAttemptId: attemptId,
    startedAfterMs: startedMs - START_SLACK_MS,
    exclusiveCwd: worker.worktree_path !== undefined && worker.worktree_path === worker.working_dir,
  });
  if (!found) return null;
  const record: WorkerConversation = {
    schema_version: SCHEMA_VERSION,
    provider: 'codex',
    session_id: found.sessionId,
    transcript_path: found.transcriptPath,
    cwd: worker.working_dir,
    launch_attempt_id: attemptId,
    host_pid: null,
    source: 'rollout',
    recorded_at: new Date().toISOString(),
  };
  if (existsSync(absPath(cwd, TeamPaths.workerDir(config.name, worker.name)))) {
    atomicWriteJson(recordPath(config.name, worker.name, cwd), record);
  }
  return record;
}

/**
 * The arguments that resume a conversation, with the launch arguments. Claude takes `--resume <id>` first, so the id is never
 * read as the value of a variadic option in `args`. Codex takes `resume <id>` last, as its subcommand. Other providers have no
 * resume here, and an id outside RESUMABLE_SESSION_ID_PATTERN has none for any provider.
 */
export function withConversationResume(
  provider: WorkerInfo['worker_cli'],
  args: readonly string[],
  sessionId: string,
): string[] | null {
  if (!RESUMABLE_SESSION_ID_PATTERN.test(sessionId)) return null;
  if (provider === 'claude') return ['--resume', sessionId, ...args];
  if (provider === 'codex') return [...args, 'resume', sessionId];
  return null;
}

/** Regular files under `dir`, recursively, whose name starts with `rollout-` and ends with `suffix`. Symbolic links are skipped. */
function rolloutsEndingWith(dir: string, suffix: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...rolloutsEndingWith(path, suffix));
    else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) found.push(path);
  }
  return found;
}

/**
 * Where the transcript of a conversation is now, or null when it cannot be found. Claude keeps the path it was recorded at,
 * for as long as that file exists. Codex has the rollout `rollout-*-<session_id>.jsonl` under the sessions of
 * `codexHomeOfWorker(worker)`, which follows an account change; it counts only when exactly one such rollout exists. Links
 * are not followed, so nothing outside that tree is read, and a missing Codex home is no transcript, not an error.
 */
export function locateTranscript(
  worker: WorkerInfo,
  conversation: Pick<WorkerConversation, 'provider' | 'session_id' | 'transcript_path'>,
): string | null {
  if (!RESUMABLE_SESSION_ID_PATTERN.test(conversation.session_id)) return null;
  if (conversation.provider === 'claude') {
    const path = conversation.transcript_path;
    return path !== null && existsSync(path) ? path : null;
  }
  if (conversation.provider !== 'codex') return null;
  const codexHome = codexHomeOfWorker(worker);
  if (codexHome === null) return null;
  const found = rolloutsEndingWith(join(codexHome, 'sessions'), `-${conversation.session_id}.jsonl`);
  return found.length === 1 ? found[0]! : null;
}
