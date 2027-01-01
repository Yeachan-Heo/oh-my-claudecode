/**
 * Redrives mailbox notifications that stayed unsent: a pending request whose last reason allows a retry, and an
 * unread message that has no request yet. Does nothing unless mailRetryEnabled() is true.
 */

import { resolve as resolvePath } from 'node:path';
import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import { notifyMailboxTarget, findWorkerDispatchTarget, mailboxTriggerFor } from './api-interop.js';
import {
  enqueueDispatchRequest,
  listDispatchRequests,
  markDispatchRequestNotified,
  retargetPendingMailboxRequest,
} from './dispatch-queue.js';
import { mailRetryEnabled, RETRYABLE_REASONS } from './mailbox-reasons.js';
import { isUndelivered } from './mailbox-unread.js';
import { teamListMailbox, teamMarkMessageNotified, teamReadConfig } from './team-ops.js';
import type { TeamConfig, TeamDispatchRequest, TeamMailboxMessage } from './types.js';

export interface MailboxRedriveResult {
  attempted: number;
  notified: number;
}

/** A request no attempt has touched, or an unread message, must be this old before it is redriven; a recipient is not retried inside this gap. */
const RETRY_GAP_MS = 30_000;
/** A recipient that was notified within this window is not notified again: one notification makes it read the whole mailbox. */
const SERIES_WINDOW_MS = 5 * 60_000;
/** No new recipient is started after this much time in one call. */
const START_BUDGET_MS = 3_000;
/** The caller waits at most this long; an attempt that is already running keeps going to its own end. */
const WAIT_MS = 5_000;
const LEADER_WORKER = 'leader-fixed';
/** The reason a request carries from the moment it is queued until an attempt replaces it. */
const QUEUED_REASON = 'notification_not_started';

const logRedriveFailure = createSwallowedErrorLogger('team.mailbox-redrive redriveMailboxNotifications failed');
const logRecipientFailure = createSwallowedErrorLogger('team.mailbox-redrive recipient redrive failed');

/** Redrives still running, keyed by state directory and team. A second call for the same key returns at once. */
const inFlight = new Map<string, Promise<void>>();
/** Last attempt by this process, keyed by state directory, team and recipient. */
const lastAttemptAt = new Map<string, number>();

interface RedriveContext {
  teamName: string;
  cwd: string;
  scope: string;
  now: () => number;
  startedAt: number;
  result: MailboxRedriveResult;
}

export async function redriveMailboxNotifications(
  teamName: string,
  cwd: string,
  options: { now?: () => number } = {},
): Promise<MailboxRedriveResult> {
  const result: MailboxRedriveResult = { attempted: 0, notified: 0 };
  if (!mailRetryEnabled()) return result;

  const scope = `${resolvePath(cwd)}\0${teamName}`;
  if (inFlight.has(scope)) return result;

  const now = options.now ?? Date.now;
  const ctx: RedriveContext = { teamName, cwd, scope, now, startedAt: now(), result };
  const run = redriveTeam(ctx)
    .catch(logRedriveFailure)
    .finally(() => {
      inFlight.delete(scope);
    });
  inFlight.set(scope, run);
  await waitUpTo(run, WAIT_MS);
  return { ...result };
}

async function redriveTeam(ctx: RedriveContext): Promise<void> {
  const config = await teamReadConfig(ctx.teamName, ctx.cwd);
  if (!config) return;

  const recipients = [...config.workers.map((worker) => worker.name), LEADER_WORKER];
  for (const recipient of recipients) {
    if (ctx.now() - ctx.startedAt >= START_BUDGET_MS) return;
    try {
      await redriveRecipient(ctx, config, recipient);
    } catch (error) {
      logRecipientFailure(error);
    }
  }
}

async function redriveRecipient(ctx: RedriveContext, config: TeamConfig, recipient: string): Promise<void> {
  const { teamName, cwd, now } = ctx;
  const nowMs = now();
  const attemptKey = `${ctx.scope}\0${recipient}`;
  const previousAttempt = lastAttemptAt.get(attemptKey);
  if (previousAttempt !== undefined && nowMs - previousAttempt < RETRY_GAP_MS) return;

  const target = await findWorkerDispatchTarget(teamName, recipient, cwd);
  const paneId = target.paneId;
  if (!paneId) return;

  const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: recipient });
  // The gap above sees only this process's attempts. An attempted request updated inside the gap means another process
  // already acted; a request nobody has attempted yet does not hold back an older one.
  if (requests.some((request) =>
    request.status !== 'delivered'
    && hasBeenAttempted(request)
    && nowMs - Date.parse(request.updated_at) < RETRY_GAP_MS)) return;
  const pending = requests
    .filter((request) => request.status === 'pending'
      && RETRYABLE_REASONS.has(request.last_reason ?? '')
      && (hasBeenAttempted(request) || nowMs - Date.parse(request.created_at) >= RETRY_GAP_MS))
    .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at));

  const existing = pending[0];
  if (existing) {
    if (hasRecentSeries(requests, Date.parse(existing.created_at), nowMs)) return;
    if (existing.pane_id !== paneId) {
      const moved = await retargetPendingMailboxRequest(teamName, existing, paneId, cwd);
      if (!moved) return;
    }
    await attempt(ctx, recipient, existing, attemptKey);
    return;
  }

  const message = await oldestUnreadWithoutRequest(teamName, recipient, cwd, requests, nowMs);
  if (!message) return;
  if (hasRecentSeries(requests, Date.parse(message.created_at), nowMs)) return;

  const queued = await enqueueDispatchRequest(teamName, {
    kind: 'mailbox',
    to_worker: recipient,
    worker_index: target.workerIndex,
    pane_id: paneId,
    trigger_message: await mailboxTriggerFor(teamName, config, recipient, target, cwd),
    message_id: message.message_id,
    last_reason: QUEUED_REASON,
  }, cwd);
  if (queued.deduped) return;
  await attempt(ctx, recipient, queued.request, attemptKey);
}

/** The oldest unread message of the recipient that is at least RETRY_GAP_MS old and has no request. */
async function oldestUnreadWithoutRequest(
  teamName: string,
  recipient: string,
  cwd: string,
  requests: TeamDispatchRequest[],
  nowMs: number,
): Promise<TeamMailboxMessage | null> {
  const requestedMessageIds = new Set(requests.map((request) => request.message_id));
  const unread = (await teamListMailbox(teamName, recipient, cwd)).filter((message) =>
    message.notified_at === undefined
    && isUndelivered(message)
    && !requestedMessageIds.has(message.message_id)
    && nowMs - Date.parse(message.created_at) >= RETRY_GAP_MS);
  unread.sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at));
  return unread[0] ?? null;
}

/**
 * Whether an attempt has touched the request. A failed attempt leaves attempt_count at 0 and replaces last_reason, so the
 * reason tells a tried request from one that was queued and never tried.
 */
function hasBeenAttempted(request: TeamDispatchRequest): boolean {
  return request.attempt_count > 0 || request.last_reason !== QUEUED_REASON;
}

/** Whether the recipient was notified after the reference time and within SERIES_WINDOW_MS of now. */
function hasRecentSeries(requests: TeamDispatchRequest[], referenceMs: number, nowMs: number): boolean {
  return requests.some((request) => {
    if (request.notified_at === undefined) return false;
    const notifiedMs = Date.parse(request.notified_at);
    return notifiedMs > referenceMs && nowMs - notifiedMs < SERIES_WINDOW_MS;
  });
}

async function attempt(
  ctx: RedriveContext,
  recipient: string,
  request: TeamDispatchRequest,
  attemptKey: string,
): Promise<void> {
  lastAttemptAt.set(attemptKey, ctx.now());
  ctx.result.attempted += 1;
  const outcome = await notifyMailboxTarget({
    teamName: ctx.teamName,
    toWorker: recipient,
    triggerMessage: request.trigger_message,
    requestId: request.request_id,
    messageId: request.message_id ?? '',
    cwd: ctx.cwd,
  });
  // The remote bridge announces the message on its host, so nothing else marks it. Mark the message and its request as
  // queueDirectMailboxMessage does on a confirmed notification; otherwise the request stays pending and every later call redrives it.
  if (outcome.ok && outcome.reason === 'remote_bridge') {
    if (request.message_id) await teamMarkMessageNotified(ctx.teamName, recipient, request.message_id, ctx.cwd);
    await markDispatchRequestNotified(
      ctx.teamName,
      request.request_id,
      { message_id: request.message_id, last_reason: outcome.reason },
      ctx.cwd,
    );
  }
  if (outcome.ok) ctx.result.notified += 1;
}

/** Resolves after `ms` or when `task` settles, whichever comes first. The task itself is not cancelled. */
async function waitUpTo(task: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([task, limit]);
  } finally {
    clearTimeout(timer);
  }
}
