/**
 * Provider-failure reports of a Claude team worker.
 *
 * A worker (OMC_TEAM_WORKER=<team>/<worker>) whose session ends on a provider
 * error (a rate limit, a login problem) has the error code and class written
 * to <worker dir>/provider-failure.json, so the leader can see the stop. The
 * file holds only the error code, its class, the launch attempt and a time:
 * never the error_details text or the response text.
 *
 * Switch: OMC_TEAM_WORKER_REPORTS=1. Any other value (unset, 0, ...) keeps
 * every function here inert: nothing is read or written.
 *
 * Environment read:
 *   OMC_TEAM_WORKER              <team>/<worker>, both parts path-safe names.
 *   OMC_TEAM_STATE_ROOT          absolute team state root; the worker directory
 *                                is <root>/workers/<worker> and must exist.
 *   OMC_WORKER_LAUNCH_ATTEMPT_ID the worker's launch attempt (optional).
 *
 * Stop reports (workerStopReport) read the same environment. A worker that
 * ends its turn with a claimed task still in progress and no report to the
 * leader newer than both its last message in its mailbox and its last
 * completed task is blocked once per claim, with the commands that report it.
 * The record of that block is <worker dir>/stop-report.json. An ACK message
 * and the provider-error notice sent in the worker's name are not reports.
 * The commands of a block carry their free text on standard input (--text-stdin)
 * in a quoted here-document, so the shell never reads that text.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { renderTeamApiText } from './team-api-text-command.mjs';

export const PROVIDER_FAILURE_FILE = 'provider-failure.json';
/** The last leader message sent for a provider error: its error, launch attempt and time. Only the window reads it. */
const PROVIDER_NOTICE_FILE = 'provider-notice.json';
/**
 * A repeat of the same error and launch attempt within this window after the last leader message that was sent sends no second
 * message. A failed send does not start the window.
 */
export const NOTIFY_WINDOW_MS = 10 * 60 * 1000;

const STOP_REPORT_FILE = 'stop-report.json';
const SHUTDOWN_REQUEST_FILE = 'shutdown-request.json';
const SHUTDOWN_ACK_FILE = 'shutdown-ack.json';
const LEADER_MAILBOX = 'leader-fixed';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ERROR_CODE = /^[a-z_]{1,64}$/;

export function reportsEnabled(env = process.env) {
  return env.OMC_TEAM_WORKER_REPORTS === '1';
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function attemptIdOf(env) {
  const value = String(env.OMC_WORKER_LAUNCH_ATTEMPT_ID ?? '').trim();
  return value === '' ? null : value;
}

/**
 * The team, worker and paths of this worker, or null. Never creates a
 * directory: a missing worker directory yields null.
 */
export function teamWorkerContext(env = process.env) {
  if (!reportsEnabled(env)) return null;
  const parts = String(env.OMC_TEAM_WORKER ?? '').split('/');
  if (parts.length !== 2) return null;
  const [team, worker] = parts;
  if (!NAME.test(team) || !NAME.test(worker)) return null;
  const root = env.OMC_TEAM_STATE_ROOT;
  if (typeof root !== 'string' || !isAbsolute(root)) return null;
  const workerDir = join(root, 'workers', worker);
  if (!isDirectory(workerDir)) return null;
  return { team, worker, root, workerDir };
}

/** True when the record holds the same error and launch attempt. */
function sameFailure(record, error, attempt) {
  return record?.error === error && record?.launch_attempt_id === attempt;
}

/** True when the record's last sent leader message is for the same failure and less than NOTIFY_WINDOW_MS old. */
function notifiedRecently(record, error, attempt) {
  const age = Date.now() - Date.parse(record?.notified_at);
  return sameFailure(record, error, attempt) && age >= 0 && age < NOTIFY_WINDOW_MS;
}

/**
 * Record the session's provider error in the worker's file. `data` is the
 * StopFailure payload (only its `error` field is read); `errorClass` is the
 * class of that code from stop-failure-record.mjs. An error code that is not
 * lowercase letters and underscores is recorded as "unknown".
 *
 * Returns null when nothing was recorded (no worker context, or the write
 * failed). Otherwise returns { team, worker, error, notify }: `notify` is false
 * when the provider-notice.json (written by markProviderFailureNotified after
 * a sent message) holds the same error and launch attempt and is younger than
 * NOTIFY_WINDOW_MS, so the leader is messaged once, not per stop.
 */
export function recordProviderFailure(data, errorClass, env = process.env) {
  const ctx = teamWorkerContext(env);
  if (!ctx) return null;
  const error = data && typeof data.error === 'string' && ERROR_CODE.test(data.error) ? data.error : 'unknown';
  const attempt = attemptIdOf(env);
  const path = join(ctx.workerDir, PROVIDER_FAILURE_FILE);
  const notify = !notifiedRecently(readJson(join(ctx.workerDir, PROVIDER_NOTICE_FILE)), error, attempt);
  try {
    atomicWriteFileSync(path, JSON.stringify({
      schema_version: 1,
      error,
      error_class: typeof errorClass === 'string' ? errorClass : 'unknown',
      launch_attempt_id: attempt,
      at: new Date().toISOString(),
    }));
  } catch {
    return null;
  }
  return { team: ctx.team, worker: ctx.worker, error, notify };
}

/**
 * Record that the leader message for `error` (the code from recordProviderFailure) was sent: the window of that error starts now.
 * Best effort: a notice that cannot be written lets the next failure message the leader again.
 */
export function markProviderFailureNotified(error, env = process.env) {
  const ctx = teamWorkerContext(env);
  if (!ctx) return;
  try {
    atomicWriteFileSync(join(ctx.workerDir, PROVIDER_NOTICE_FILE), JSON.stringify({
      error,
      launch_attempt_id: attemptIdOf(env),
      notified_at: new Date().toISOString(),
    }));
  } catch {
    // best effort: see above
  }
}

/** Remove the worker's provider-failure file and its notice: the worker's turn ended normally. Writes nothing else. */
export function clearProviderFailure(env = process.env) {
  const ctx = teamWorkerContext(env);
  if (!ctx) return;
  for (const name of [PROVIDER_FAILURE_FILE, PROVIDER_NOTICE_FILE]) {
    try {
      rmSync(join(ctx.workerDir, name), { force: true });
    } catch {
      // best effort: a file that cannot be removed is reported again on the next failure
    }
  }
}

/** True when one of this worker's tasks is neither completed nor failed: only then does its leader notice say the open tasks are not finished. */
export function workerHasOpenTasks(env = process.env) {
  const ctx = teamWorkerContext(env);
  if (!ctx) return false;
  return readTasks(ctx.root).some((task) => task.owner === ctx.worker
    && typeof task.status === 'string' && task.status !== '' && task.status !== 'completed' && task.status !== 'failed');
}

/** The parsed JSON of a file, or null when it is missing, unreadable or not JSON. */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The team's task records (tasks/*.json); an unreadable tasks directory has none. */
function readTasks(root) {
  let names;
  try {
    names = readdirSync(join(root, 'tasks'));
  } catch {
    return [];
  }
  const tasks = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const task = readJson(join(root, 'tasks', name));
    if (task && typeof task === 'object') tasks.push(task);
  }
  return tasks;
}

function messagesOf(box) {
  return Array.isArray(box?.messages) ? box.messages : [];
}

/**
 * The stable start of the automatic leader message about a provider error. stop-failure-record.mjs sends it in the worker's name and
 * appends the error code; it is not the worker's report.
 */
export function providerErrorNoticeStart(worker) {
  return `Worker ${worker} stopped on a provider error: `;
}

/** An ACK message and the provider-error notice of this worker are not reports to the leader. */
function isAutomaticMessage(message, worker) {
  const body = String(message.body ?? '');
  return body.startsWith('ACK') || body.startsWith(providerErrorNoticeStart(worker));
}

/** The time in ms of a timestamp string; NaN for anything else. */
function timeOf(value) {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/**
 * True when the leader's shutdown request of this worker still releases the Stop. No request releases nothing. A request the worker
 * rejected does not: shutdown-ack.json says reject and its updated_at is not older than the request's requested_at, the rule that
 * readShutdownAck applies with requestedAfter. Any other answer (accept, pending, unreadable, undated) or none leaves it in force.
 */
function shutdownRequestReleases(workerDir) {
  const requestPath = join(workerDir, SHUTDOWN_REQUEST_FILE);
  if (!existsSync(requestPath)) return false;
  const requestedMs = timeOf(readJson(requestPath)?.requested_at);
  const ack = readJson(join(workerDir, SHUTDOWN_ACK_FILE));
  const rejectedSinceRequest = ack?.status === 'reject' && timeOf(ack.updated_at) >= requestedMs;
  return !rejectedSinceRequest;
}

/** The latest of the given timestamps in ms; 0 when none parses. */
function latestMs(values) {
  let latest = 0;
  for (const value of values) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > latest) latest = ms;
  }
  return latest;
}

// The reading of waitsOnBackgroundWork in scripts/persistent-mode.mjs. That script runs on import, and keep-awake.mjs is not one
// of the standalone hook libraries, so the rule is repeated here.
function nonEmptyWait(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return typeof value === 'number' && value > 0;
}

function waitsOnBackground(data) {
  return nonEmptyWait(data?.background_tasks) || nonEmptyWait(data?.session_crons);
}

/** The task number of an id such as "7" or "task-7"; ids without a number sort last. */
function taskNumber(id) {
  const match = /(\d+)$/.exec(String(id));
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/** A team API command whose free text is read from standard input (--text-stdin); the JSON holds the rest. */
function apiText(operation, input, field, text) {
  return renderTeamApiText({ prefix: 'omc', operation, input, field, text, jsonOutput: true });
}

/** A command in a bash block: it starts at the first column, so its here-document closes on its own OMC_TEXT line. */
function bashBlock(command) {
  return ['```bash', command, '```'].join('\n');
}

/** The Stop block text while the claim's lease still runs: finish, fail, ask, or continue. */
function activeClaimReport(ctx, task, config) {
  const id = String(task.id);
  const token = task.claim.token;
  const pr = config.pr_flow_base_branch ? '\nPR: <url>' : '';
  const result = `Summary: <what changed>\nVerification: <checks run>\nSubagent skip reason: worker protocol forbids nested subagents${pr}`;
  return [
    `[TEAM WORKER REPORT] Task ${id} is still in progress and you have not reported to the leader. Do one of these now:`,
    '- Finished:',
    bashBlock(apiText('transition-task-status', { team_name: ctx.team, task_id: id, from: 'in_progress', to: 'completed', claim_token: token }, 'result', result)),
    '- Failed:',
    bashBlock(apiText('transition-task-status', { team_name: ctx.team, task_id: id, from: 'in_progress', to: 'failed', claim_token: token }, 'error', '<reason>')),
    '- Blocked or waiting:',
    bashBlock(apiText('send-message', { team_name: ctx.team, from_worker: ctx.worker, to_worker: LEADER_MAILBOX, kind: 'question' }, 'body', '<what you need>')),
    '- Not finished: continue the task.',
    'If omc is not on PATH, use the command prefix from your worker instructions.',
  ].join('\n');
}

/** The Stop block text once the lease has run out or its time is not a date: the task can no longer change status. */
function expiredClaimReport(ctx, task) {
  const id = String(task.id);
  const body = `Task ${id}: <finished, failed or blocked>. Changes: <what changed>. Checks: <checks run>. My claim expired, so the task still shows in_progress.`;
  return [
    `[TEAM WORKER REPORT] Task ${id} is still in progress and its claim has expired, so you can no longer change its status. Do one of these now:`,
    '- Finished, failed or blocked:',
    bashBlock(apiText('send-message', { team_name: ctx.team, from_worker: ctx.worker, to_worker: LEADER_MAILBOX, kind: 'report' }, 'body', body)),
    '- Not finished: continue the task, then send that message.',
    'If omc is not on PATH, use the command prefix from your worker instructions.',
  ].join('\n');
}

/**
 * The Stop block text for a team worker that ends its turn with a claimed task still in progress and no report to the leader newer
 * than its last message in its mailbox and its last completed task; null releases the Stop. Releases when: there is no worker context
 * (the switch is not exactly 1 included), the Stop is a re-entry or comes from an agent, background work is listed, config.json is
 * unreadable, the team is shutting down or stopped, a shutdown request stands (see shutdownRequestReleases), no task is claimed, the
 * worker is blocked on that task, the worker reported (an ACK or the provider-error notice is not a report), or this claim was already
 * blocked (its key is in stop-report.json).
 *
 * A block writes the key first; if that write fails, the Stop is released. Reads only the team's own files.
 */
export function workerStopReport(data, env = process.env) {
  const ctx = teamWorkerContext(env);
  if (!ctx) return null;
  if (data?.stop_hook_active === true || data?.agent_id) return null;
  if (waitsOnBackground(data)) return null;

  const config = readJson(join(ctx.root, 'config.json'));
  if (!config || typeof config !== 'object') return null;
  if (config.lifecycle_state === 'shutting_down' || config.lifecycle_state === 'stopped') return null;
  if (shutdownRequestReleases(ctx.workerDir)) return null;

  const tasks = readTasks(ctx.root);
  const claimed = tasks
    .filter((task) => task.owner === ctx.worker && task.status === 'in_progress'
      && typeof task.claim?.token === 'string' && task.claim.token.trim() !== '')
    .sort((a, b) => taskNumber(a.id) - taskNumber(b.id));
  const task = claimed[0];
  if (!task) return null;

  const status = readJson(join(ctx.workerDir, 'status.json'));
  const currentTask = String(status?.current_task_id ?? '').trim();
  if (status?.state === 'blocked' && (currentTask === '' || currentTask === String(task.id))) return null;

  // The later of the last message to the worker and the last completion of its tasks: a report after both is already sent.
  const sinceMs = latestMs([
    ...messagesOf(readJson(join(ctx.root, 'mailbox', `${ctx.worker}.json`))).map((message) => message?.created_at),
    ...tasks.filter((other) => other.owner === ctx.worker).map((other) => other.completed_at),
  ]);
  const reported = messagesOf(readJson(join(ctx.root, 'mailbox', `${LEADER_MAILBOX}.json`))).some((message) => message?.from_worker === ctx.worker
    && !isAutomaticMessage(message, ctx.worker)
    && Date.parse(message.created_at) > sinceMs);
  if (reported) return null;

  const digest = createHash('sha256').update(task.claim.token).digest('hex').slice(0, 16);
  const key = `${String(task.id)}:${digest}`;
  const reportPath = join(ctx.workerDir, STOP_REPORT_FILE);
  if (readJson(reportPath)?.key === key) return null;
  try {
    atomicWriteFileSync(reportPath, JSON.stringify({ key, at: new Date().toISOString() }));
  } catch {
    return null;
  }

  const leasedUntilMs = Date.parse(task.claim.leased_until);
  return Number.isFinite(leasedUntilMs) && leasedUntilMs > Date.now()
    ? activeClaimReport(ctx, task, config)
    : expiredClaimReport(ctx, task);
}
