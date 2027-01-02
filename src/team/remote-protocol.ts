import { createHash } from 'crypto';
import type { CliAgentType } from './model-contract.js';

/** A remote worker is stopped when its leader has not contacted the host for this long. */
export const REMOTE_CONTACT_LIMIT_MS = 24 * 3_600_000;
/** A remote task lease: how long a claim on a remote task stays valid without renewal. */
export const REMOTE_TASK_LEASE_MS = 26 * 3_600_000;
/** The largest file that worker_put or worker_get moves: 64 MiB. */
export const REMOTE_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** The largest git bundle that worker_put moves: 512 MiB. */
export const REMOTE_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
/** A remote worker id is <team>-<worker>-<16 hex digits>, at most 128 characters. It names a directory and a tmux session. */
export const REMOTE_WORKER_ID_PATTERN = /^(?=.{1,128}$)[a-z0-9][a-z0-9-]*-[0-9a-f]{16}$/;
/** The arguments of a remote worker's panel after the OMC CLI path: `team remote-attach --spec <remote.json>`. */
export const REMOTE_ATTACH_ARGS: readonly string[] = ['team', 'remote-attach', '--spec'];

/** What the host needs to start one remote worker. The spec file of the worker holds it. */
export interface RemoteWorkerSpec {
  grant: string;
  repo: string;
  team: string;
  worker: string;
  agent: CliAgentType;
  model: string | null;
  effort: string | null;
  role: string | null;
  base_commit: string;
  initial_prompt?: string;
}

/** The remote.json of one worker: what the leader's bridge needs to attach to it and keep it in sync. */
export interface RemoteLaunchSpec {
  host: string;
  host_id: string;
  repo: string;
  team: string;
  worker: string;
  worker_id: string;
  agent: CliAgentType;
  model: string | null;
  effort: string | null;
  role: string | null;
  base_commit: string;
  initial_prompt?: string;
  resume_session_id?: string;
  expect_attempt_id?: string;
}

/** The record of one start of the remote worker process. */
export interface RemoteRun {
  pid: number;
  start_identity: string;
  run: number;
  launch_attempt_id: string;
  started_at: string;
  fresh?: boolean;
  /** True once the agent has passed its startup screens and received the leader's command. */
  started?: true;
}

/** The answer to worker_state. */
export interface RemoteWorkerState {
  event: 'state';
  alive: boolean;
  drained: boolean;
  run?: number;
  launch_attempt_id?: string;
  head?: string;
  dirty?: boolean;
  missing?: true;
  reused?: true;
  started?: true;
  exit?: { code: number | null; reason: string };
}

/** The spec the leader sends in worker_prepare. The host adds the grant itself. */
export type RemoteWorkerRequestSpec = Omit<RemoteWorkerSpec, 'grant'>;

/** The leader's part of a worker start: the launch attempt it made, and the provider session to resume, when there is one. */
export interface RemoteStart {
  launch_attempt_id: string;
  resume_session_id?: string;
}

/**
 * One entry of delivered.json: the sha256 of the file version the leader has, or null for a removed file. rejected names why the host refused it.
 * host_refused marks a refusal the host made, which it announces again on a later connection when it skips the file; a leader's refusal lacks it.
 */
export interface DeliveredEntry {
  sha256: string | null;
  rejected?: string;
  host_refused?: true;
}

const HOST_STATUS_FILES = new Set([
  '.ready',
  'status.json',
  'heartbeat.json',
  'shutdown-ack.json',
  'verdict.json',
  'provider-session.json',
  'provider-failure.json',
  'provider-state.json',
]);
/** The name of a verdict file, verdict-<task>-<attempt>.json, or the plain verdict.json that a worker may write. */
export const VERDICT_FILE = /^verdict(?:-[^/]*-[^/]*)?\.json$/;
const FILES_OUT = 'files/out/';

/**
 * The id of a remote worker: the team, the worker, and 16 hex digits of the hash of the team instance and the worker.
 * The same worker of the same team instance always gets the same id.
 */
export function remoteWorkerId(team: string, worker: string, instanceId: string): string {
  const digest = createHash('sha256').update(`${instanceId}/${worker}`).digest('hex');
  return `${team}-${worker}-${digest.slice(0, 16)}`;
}

/**
 * Whether a path of the team state, relative to its root with `/` between names, is a file the host exchanges for a worker: one of
 * its status files, a verdict, or a file under its files/out. Other files of the worker are not the host's to report.
 */
export function isRemoteHostFile(worker: string, path: string): boolean {
  const prefix = `workers/${worker}/`;
  if (!path.startsWith(prefix)) return false;
  const rest = path.slice(prefix.length);
  if (rest.startsWith(FILES_OUT)) return rest.length > FILES_OUT.length;
  return HOST_STATUS_FILES.has(rest) || VERDICT_FILE.test(rest);
}

/** Why the host keeps a copy, as worker_stop names it, in words for the leader. */
const KEPT_REASONS: ReadonlyMap<string, string> = new Map([
  ['dirty', 'the copy has uncommitted changes'],
  ['not_fetched', 'the copy has commits that the leader has not fetched'],
  ['undelivered', 'a file or message is not confirmed by the leader'],
  ['files_not_sent', 'the leader or the host refused a verdict or a file under files/out'],
]);

/**
 * The line that tells the leader about a copy the host keeps. A missing path or reason is named in its place; a reason that is not
 * in KEPT_REASONS is printed as it came, with a pointer to the host.
 */
export function keptCopyNotice(host: string | undefined, path: string | undefined, reason: string | undefined): string {
  const where = path || 'path not reported';
  const why = reason ? `${reason}: ${KEPT_REASONS.get(reason) ?? 'see the host'}` : 'reason not reported';
  return `Unsaved work was kept on ${host || 'the host'}: ${where} (${why})\n`;
}
