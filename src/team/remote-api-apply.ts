/**
 * Runs the team API requests that a remote worker's host sends to the leader. Requests come in the order the host numbered them.
 * The leader keeps the last replies of the worker in remote-applied.json: a request it has answered gets the same reply again
 * without running, and a request cut off while it ran is run again. A request is allowed only for this team, this worker, and
 * tasks this worker owns.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { executeTeamApiOperation, TEAM_API_OPERATIONS, type TeamApiEnvelope, type TeamApiInternalOptions, type TeamApiOperation } from './api-interop.js';
import { readJsonObjectOrNull, writeJsonAtomic } from './remote-files.js';
import { REMOTE_TASK_LEASE_MS } from './remote-protocol.js';
import { absPath, TeamPaths } from './state-paths.js';
import { teamListTasks, teamReadConfig, teamReadTask, teamRenewTaskClaim } from './team-ops.js';

const JOURNAL_FILE = 'remote-applied.json';
/** The most replies the journal keeps. An older request that is not in the journal gets reply_expired. */
const JOURNAL_REPLY_LIMIT = 200;
/** A claim with less lease left than this is renewed to the full REMOTE_TASK_LEASE_MS. */
const LEASE_RENEW_BELOW_MS = 25 * 3_600_000;

/** The operations a remote worker may run through the leader. Every other operation is refused. */
const OPERATIONS: ReadonlySet<TeamApiOperation> = new Set<TeamApiOperation>([
  'send-message',
  'broadcast',
  'mailbox-list',
  'mailbox-mark-delivered',
  'mailbox-mark-notified',
  'read-task',
  'list-tasks',
  'claim-task',
  'transition-task-status',
  'release-task-claim',
  'renew-task-claim',
  'read-config',
  'read-manifest',
  'read-worker-status',
  'read-worker-heartbeat',
  'update-worker-heartbeat',
  'get-summary',
  'read-task-approval',
  'write-task-checkpoint',
]);

/** Operations whose `worker` field names the caller. */
const WORKER_FIELD_OPERATIONS: ReadonlySet<TeamApiOperation> = new Set<TeamApiOperation>([
  'mailbox-list',
  'mailbox-mark-delivered',
  'mailbox-mark-notified',
  'claim-task',
  'release-task-claim',
  'renew-task-claim',
  'read-worker-status',
  'read-worker-heartbeat',
  'update-worker-heartbeat',
  'write-task-checkpoint',
]);

export interface RemoteApiRequest {
  /** The number the host gave the request. Requests are applied in this order. */
  seq: number;
  /** The id the host chose for the request. Repeating the id repeats the reply. */
  id: string;
  op: string;
  /** The arguments of the operation, as the host sent them. */
  args: Record<string, unknown>;
}

export interface RemoteApiContext {
  teamName: string;
  workerName: string;
  cwd: string;
  /** The launch attempt of the worker's current panel. */
  launchAttemptId: string;
  /** Set for a run that ends when the host has drained its work: claims are refused. */
  untilDrained: boolean;
  /** Checks the worker's branch before a task is completed. A throw keeps the task in progress. */
  checkBranch: () => Promise<void>;
}

/** `deferred` means a recovery of this worker is running: the request stays with the host and is not answered yet. */
export type RemoteApiOutcome =
  | { kind: 'reply'; reply: TeamApiEnvelope }
  | { kind: 'deferred' };

interface AppliedRequest {
  seq: number;
  id: string;
  op: string;
}

interface AppliedReply {
  seq: number;
  id: string;
  reply: TeamApiEnvelope;
}

interface AppliedJournal {
  /** The highest seq the leader has started. */
  last_seq: number;
  /** The request being run, cleared when its reply is kept. */
  applying: AppliedRequest | null;
  replies: AppliedReply[];
}

/**
 * Applies one request from the host and returns its reply. Requests run one at a time, in the order the host sent them.
 * The reply is kept in the journal before the leases are renewed, so a repeat of the request gets the same answer.
 */
export async function applyRemoteApi(request: RemoteApiRequest, context: RemoteApiContext): Promise<RemoteApiOutcome> {
  if (!Number.isSafeInteger(request.seq) || request.seq < 1) {
    throw new RemoteError('bad_api', 'the request has no valid sequence number');
  }
  const path = journalPath(context);
  const journal = readJournal(path);
  const known = journal.replies.find((entry) => entry.id === request.id);
  if (known) return { kind: 'reply', reply: known.reply };
  if (await recoveryPending(context)) return { kind: 'deferred' };

  // A request still marked as applying was cut off by a stop of the leader: it runs again, since its effects may be incomplete.
  const resumes = journal.applying?.id === request.id;
  const executes = resumes || request.seq > journal.last_seq;
  let reply: TeamApiEnvelope;
  if (executes) {
    if (!resumes) {
      journal.last_seq = request.seq;
      journal.applying = { seq: request.seq, id: request.id, op: request.op };
      writeJournal(path, journal);
    }
    reply = await execute(request, context, resumes);
    journal.applying = null;
  } else {
    reply = {
      ok: false,
      operation: operationName(request.op),
      error: { code: 'reply_expired', message: 'the request is older than the last one the leader started, and its reply is not kept' },
    };
  }
  journal.replies = [...journal.replies, { seq: request.seq, id: request.id, reply }].slice(-JOURNAL_REPLY_LIMIT);
  writeJournal(path, journal);
  if (executes) await ensureRemoteLeases(context.teamName, context.workerName, context.cwd);
  return { kind: 'reply', reply };
}

/**
 * Renews the claims this worker holds in progress whose lease has less than 25 h left, to the full REMOTE_TASK_LEASE_MS.
 * Returns how many were renewed. A claim that already expired is refused by the renewal and is left as it is.
 */
export async function ensureRemoteLeases(
  teamName: string,
  workerName: string,
  cwd: string,
  now: number = Date.now(),
): Promise<number> {
  let renewed = 0;
  for (const task of await teamListTasks(teamName, cwd)) {
    const claim = task.claim;
    if (!claim || task.status !== 'in_progress' || task.owner !== workerName || claim.owner !== workerName) continue;
    if (Date.parse(claim.leased_until) - now >= LEASE_RENEW_BELOW_MS) continue;
    const result = await teamRenewTaskClaim(teamName, task.id, claim.token, workerName, cwd, REMOTE_TASK_LEASE_MS);
    if (result.ok) renewed += 1;
  }
  return renewed;
}

async function execute(request: RemoteApiRequest, context: RemoteApiContext, resumed: boolean): Promise<TeamApiEnvelope> {
  const { teamName, workerName, cwd } = context;
  const op = request.op;
  if (!isTeamApiOperation(op) || !OPERATIONS.has(op)) return refusal(op);
  const args: Record<string, unknown> = { ...request.args };
  delete args.workingDirectory;
  if (text(args.team_name) !== teamName) return refusal(op);
  if ((op === 'send-message' || op === 'broadcast') && text(args.from_worker) !== workerName) return refusal(op);
  if (WORKER_FIELD_OPERATIONS.has(op) && text(args.worker) !== workerName) return refusal(op);
  if (op === 'claim-task' && context.untilDrained) return refusal(op);
  try {
    return await run(op, request, args, context, resumed);
  } catch (error) {
    return { ok: false, operation: op, error: { code: 'operation_failed', message: errorMessage(error) } };
  }
}

async function run(
  op: TeamApiOperation,
  request: RemoteApiRequest,
  args: Record<string, unknown>,
  context: RemoteApiContext,
  resumed: boolean,
): Promise<TeamApiEnvelope> {
  const { teamName, workerName, cwd } = context;
  switch (op) {
    case 'send-message':
    case 'broadcast':
      return executeTeamApiOperation(op, args, cwd, { messageId: request.id });
    case 'claim-task':
      return claimTask(args, context);
    case 'transition-task-status':
      return transitionTask(args, context);
    case 'renew-task-claim': {
      const taskId = text(args.task_id);
      const claimToken = text(args.claim_token);
      if (!taskId || !claimToken) return invalid(op, 'task_id and claim_token are required');
      if (!await ownsTask(context, taskId)) return refusal(op);
      const result = await teamRenewTaskClaim(teamName, taskId, claimToken, workerName, cwd, REMOTE_TASK_LEASE_MS);
      return { ok: true, operation: op, data: result as unknown as Record<string, unknown> };
    }
    case 'release-task-claim': {
      const taskId = text(args.task_id);
      if (!taskId) return invalid(op, 'task_id is required');
      // A release cut off by a stop of the leader may have run: the task is then pending with no claim, so the repeat succeeds.
      if (resumed) {
        const task = await teamReadTask(teamName, taskId, cwd);
        if (task && task.status === 'pending' && !task.claim && (task.owner === undefined || task.owner === workerName)) {
          return { ok: true, operation: op, data: { ok: true, task } };
        }
      }
      if (!await ownsTask(context, taskId)) return refusal(op);
      return executeTeamApiOperation(op, args, cwd);
    }
    case 'write-task-checkpoint': {
      const taskId = text(args.task_id);
      if (!taskId) return invalid(op, 'task_id is required');
      if (!await ownsTask(context, taskId)) return refusal(op);
      // The checks above have named this worker, and the leader has no worker environment: the checkpoint is written as it.
      const internal: TeamApiInternalOptions = { workerContext: { teamName, workerName } };
      return executeTeamApiOperation(op, args, cwd, internal);
    }
    case 'read-task':
    case 'list-tasks':
      return withoutForeignTokens(await executeTeamApiOperation(op, args, cwd), workerName);
    default:
      return executeTeamApiOperation(op, args, cwd);
  }
}

/**
 * Claims the task again for the same worker and the same launch attempt: the claim the worker already holds is returned with its
 * token. Any other claim goes to the team API.
 */
async function claimTask(args: Record<string, unknown>, context: RemoteApiContext): Promise<TeamApiEnvelope> {
  const op = 'claim-task';
  const taskId = text(args.task_id);
  if (!taskId) return invalid(op, 'task_id is required');
  const task = await teamReadTask(context.teamName, taskId, context.cwd);
  const claim = task?.claim;
  if (task && claim && task.status === 'in_progress' && task.owner === context.workerName
    && claim.owner === context.workerName && claim.launch_attempt_id === context.launchAttemptId) {
    return { ok: true, operation: op, data: { ok: true, task, claimToken: claim.token } };
  }
  return executeTeamApiOperation(op, args, context.cwd);
}

/**
 * Moves a task the worker owns. A task that already has the target status is a success, so a repeated request is not refused.
 * Completion first runs the branch check; its failure leaves the task in progress.
 */
async function transitionTask(args: Record<string, unknown>, context: RemoteApiContext): Promise<TeamApiEnvelope> {
  const op = 'transition-task-status';
  const taskId = text(args.task_id);
  const to = text(args.to);
  if (!taskId) return invalid(op, 'task_id is required');
  const task = await teamReadTask(context.teamName, taskId, context.cwd);
  if (!task || task.owner !== context.workerName) return refusal(op);
  if (task.status === to) return { ok: true, operation: op, data: { ok: true, task } };
  if (task.claim?.owner !== context.workerName) return refusal(op);
  if (to === 'completed') {
    try {
      await context.checkBranch();
    } catch (error) {
      return branchRefusal(op, error);
    }
  }
  return executeTeamApiOperation(op, args, context.cwd);
}

async function ownsTask(context: RemoteApiContext, taskId: string): Promise<boolean> {
  const task = await teamReadTask(context.teamName, taskId, context.cwd);
  return task !== null && task.owner === context.workerName && task.claim?.owner === context.workerName;
}

/** Removes the claim token of tasks that another worker holds, from a read of one task or of all tasks. */
function withoutForeignTokens(envelope: TeamApiEnvelope, workerName: string): TeamApiEnvelope {
  if (!envelope.ok) return envelope;
  const data = { ...envelope.data };
  if ('task' in data) data.task = withoutForeignToken(data.task, workerName);
  if (Array.isArray(data.tasks)) data.tasks = data.tasks.map((task: unknown) => withoutForeignToken(task, workerName));
  return { ...envelope, data };
}

function withoutForeignToken(task: unknown, workerName: string): unknown {
  if (!isRecord(task)) return task;
  const claim = task.claim;
  if (!isRecord(claim) || claim.owner === workerName) return task;
  const hidden = { ...claim };
  delete hidden.token;
  return { ...task, claim: hidden };
}

async function recoveryPending(context: RemoteApiContext): Promise<boolean> {
  const config = await teamReadConfig(context.teamName, context.cwd);
  return config?.active_recovery?.worker_name === context.workerName;
}

function journalPath(context: RemoteApiContext): string {
  return join(absPath(context.cwd, TeamPaths.workerDir(context.teamName, context.workerName)), JOURNAL_FILE);
}

function readJournal(path: string): AppliedJournal {
  const raw = readJsonObjectOrNull(path, 'remote_applied_invalid');
  if (raw === null) return { last_seq: 0, applying: null, replies: [] };
  const { last_seq: lastSeq, applying, replies } = raw;
  if (!isCount(lastSeq) || (applying !== null && !isAppliedRequest(applying))
    || !Array.isArray(replies) || !replies.every(isAppliedReply)) {
    throw new RemoteError('remote_applied_invalid', 'remote-applied.json does not hold the journal of applied requests');
  }
  return { last_seq: lastSeq, applying: applying as AppliedRequest | null, replies: replies as AppliedReply[] };
}

function writeJournal(path: string, journal: AppliedJournal): void {
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, journal);
}

function isAppliedRequest(value: unknown): value is AppliedRequest {
  return isRecord(value) && isCount(value.seq) && typeof value.id === 'string' && typeof value.op === 'string';
}

function isAppliedReply(value: unknown): value is AppliedReply {
  if (!isRecord(value) || !isCount(value.seq) || typeof value.id !== 'string') return false;
  const reply = value.reply;
  return isRecord(reply) && typeof reply.ok === 'boolean';
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTeamApiOperation(value: string): value is TeamApiOperation {
  return (TEAM_API_OPERATIONS as readonly string[]).includes(value);
}

function operationName(op: string): TeamApiOperation | 'unknown' {
  return isTeamApiOperation(op) ? op : 'unknown';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function refusal(op: string): TeamApiEnvelope {
  return { ok: false, operation: operationName(op), error: { code: 'op_not_allowed', message: 'the operation is not allowed for this worker' } };
}

function invalid(op: TeamApiOperation, message: string): TeamApiEnvelope {
  return { ok: false, operation: op, error: { code: 'invalid_input', message } };
}

/** A completion refused by the branch check: the reason and its repair come first, then the instruction to try the same request again. */
function branchRefusal(op: TeamApiOperation, error: unknown): TeamApiEnvelope {
  const code = error instanceof RemoteError ? error.code : 'remote_result_not_fetched';
  const reason = errorMessage(error);
  const sentence = reason.endsWith('.') ? reason : `${reason}.`;
  return { ok: false, operation: op, error: { code, message: `${sentence} Then run the same command again.` } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
