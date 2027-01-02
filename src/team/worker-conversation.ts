/**
 * The conversation a team worker runs: a Claude Code session or a Codex rollout, recorded per launch attempt in
 * `workers/<worker>/provider-session.json`. The worker's session hook writes that record (scripts/lib/worker-conversation.mjs).
 * A Codex worker without one is matched here: by the launch marker in the rollout, or, when the worker has a worktree of
 * its own, by the single rollout started since the launch.
 */
import { createReadStream, existsSync, readdirSync, realpathSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { createInterface } from 'readline';
import { eventMessage, responseMessage } from '../features/session-import/codex.js';
import { isRecord } from '../features/session-import/builder.js';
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

/**
 * Whether two worker directories are the same one. Compared through their links while both exist; a directory that no longer
 * exists is compared as text, as it always was.
 */
function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return a === b;
  }
}

function rememberMarkerRead(key: string, read: MarkerRead): void {
  markerReads.delete(key);
  markerReads.set(key, read);
  if (markerReads.size <= MARKER_READS_MAX) return;
  const oldest = markerReads.keys().next().value;
  if (oldest !== undefined) markerReads.delete(oldest);
}

/**
 * The text of a user message in a rollout line: an event_msg `user_message`, or a response item of the user. Undefined otherwise.
 */
function userMessageTextOf(line: string): string | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(record)) return undefined;
  const message = record.type === 'response_item' ? responseMessage(record)
    : record.type === 'event_msg' && isRecord(record.payload) ? eventMessage(record.payload)
      : undefined;
  return message?.role === 'user' ? message.text : undefined;
}

/**
 * Whether a user message of the rollout holds `marker`. Only user messages count: the launch puts the marker in its first
 * message, and tool output or the model's text may quote it. Lines are read as a stream, so a large rollout is not held whole,
 * and the search stops at the first match. A file unchanged since its last read (same size and modification time) is not read
 * again. An unreadable file holds nothing.
 */
async function userMessageHolds(path: string, marker: string): Promise<boolean> {
  let size: number;
  let mtimeMs: number;
  try {
    ({ size, mtimeMs } = await stat(path));
  } catch {
    return false;
  }
  const key = `${path}\0${marker}`;
  const seen = markerReads.get(key);
  if (seen && seen.size === size && seen.mtimeMs === mtimeMs) return seen.holds;
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    let holds = false;
    for await (const line of lines) {
      if (line.includes(marker) && userMessageTextOf(line)?.includes(marker)) {
        holds = true;
        break;
      }
    }
    rememberMarkerRead(key, { size, mtimeMs, holds });
    return holds;
  } catch {
    return false;
  } finally {
    lines.close();
    input.destroy();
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
    if (await userMessageHolds(session.path, marker)) marked.push(session);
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
    exclusiveCwd: worker.worktree_path !== undefined && sameDirectory(worker.worktree_path, worker.working_dir),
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
