/**
 * omc review-notify: a secondary Lark/Feishu message that mentions the reviewer GitHub has just been asked.
 *
 * GitHub stays the source of truth. The input is the result of `scripts/reviewer-plan.mjs request --execute`; only
 * requested_verified and commented_verified lead to a message. Ported from loopx (Apache-2.0), the sink contract in
 * capabilities/issue_fix/docs/protocols/issue-fix-reviewer-notification-sinks-v0.md: one send plus readback, a
 * delivery window with a queue, a stable idempotency key and a queue that drains later. The code is written for this
 * repository. Off unless OMC_REVIEW_NOTIFY=1.
 *
 * The local files are <state>/review-notify.json (mode 0600, read only, not tracked by git) and
 * <state>/review-notify/ledger.jsonl (one record per decision; the latest record of a key is its status). A send or drain
 * holds <state>/review-notify/delivery.lock from the duplicate check to the record of its message, so two runs cannot
 * post the same request.
 */

import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync } from "fs";
import { basename, dirname, join } from "path";
import { acquireFileLock, lockPathFor, releaseFileLock, withFileLockSync } from "../../lib/file-lock.js";
import { getOmcRoot } from "../../lib/worktree-paths.js";
import { larkProviderEnabled, notificationApp, resolveLarkProfiles, type LarkAppCredentials } from "../../notifications/lark-profiles.js";
import {
  FeishuApiError,
  getTenantToken,
  invalidateTenantToken,
  listChatMemberOpenIds,
  readMessage,
  sendTextWithMentions,
  type FeishuDomain,
} from "../../notifications/feishu.js";

export const REVIEW_NOTIFY_SCHEMA = "omc.review_notify.v0";

/** sent_unverified: the message is in the chat (it has a message_id) but the readback did not confirm the reviewer. */
export type ReviewNotifyStatus =
  | "sent_verified"
  | "sent_unverified"
  | "duplicate"
  | "queued_until_window"
  | "skipped"
  | "failed";

const OK_STATUSES: ReadonlySet<string> = new Set(["sent_verified", "duplicate", "queued_until_window"]);
const BEFORE_SEND_TIMEOUT_MS = 5_000;
const LEDGER_LOCK_TIMEOUT_MS = 1_000;
/** How long a send or drain waits for another run that delivers at the same time. */
const DELIVERY_LOCK_TIMEOUT_MS = 120_000;

export class ReviewNotifyError extends Error {}

export interface ReviewNotifySink {
  sink_kind: "lark_chat";
  sink_instance_key: string;
  destination_id: string;
  /** Lower-cased GitHub login to Feishu open_id (ou_...) of the same person; loadReviewNotifyConfig lower-cases the keys. */
  reviewer_identities: Record<string, string>;
}

export interface ReviewNotifyConfig {
  delivery_policy: {
    timezone: string;
    allowed_local_time: { start: string; end: string };
    outside_window: "queue_without_send";
  };
  /** argv of a command that reads the decision input as JSON on stdin and prints {"decision":"allow|defer|deny"}. */
  before_send?: string[];
  sinks: ReviewNotifySink[];
}

/** The reviewer request as reviewer-plan.mjs request --execute prints it. */
export interface ReviewRequest {
  status: string;
  pr: string;
  reviewer: string;
}

export interface PullRequestHead {
  url: string;
  headRefOid: string;
  state: string;
}

export interface ReviewNotifyEnv {
  /** The OMC state root; the ledger lives under it. */
  stateDir: string;
  config: ReviewNotifyConfig;
  feishu: { appId: string; appSecret: string; domain: FeishuDomain };
  now: Date;
  readPullRequest: (url: string) => PullRequestHead;
  /** Runs the beforeSend argv with the input on stdin and returns its stdout. Throws when it fails. */
  runBeforeSend: (argv: string[], input: string) => string;
  /** Wait limit for the delivery lock; default 120 s. */
  deliveryLockTimeoutMs?: number;
}

export interface SinkResult {
  sink: string;
  status: ReviewNotifyStatus;
  reason?: string;
  /** Set only when the message went out but its ledger record could not be written. */
  message_id?: string;
}

export interface ReviewNotifyOutcome {
  schema: string;
  pr: string;
  reviewer: string;
  results: SinkResult[];
}

export interface DrainResult extends SinkResult {
  pr: string;
  reviewer: string;
}

export interface LedgerRecord {
  key: string;
  status: ReviewNotifyStatus;
  reason?: string;
  pr: string;
  reviewer: string;
  head_sha: string;
  sink: string;
  /** Only on queued records: the text to send when the window opens. */
  summary?: string;
  message_id?: string;
  ts: string;
}

interface ParsedPullRequest {
  url: string;
  key: string;
}

interface Job {
  pr: ParsedPullRequest;
  reviewer: string;
  headSha: string;
  sink: ReviewNotifySink;
  summary: string;
  /** True for a queued job being drained: it is already recorded, so a queue record is not written again. */
  retry: boolean;
}

type HeadCheck =
  | { ok: true; pr: ParsedPullRequest; headSha: string }
  | { ok: false; status: "failed" | "skipped"; reason: string };

function parsePullRequest(url: string): ParsedPullRequest | null {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)$/.exec(url);
  if (!match) return null;
  // GitHub owner and repository names are case-insensitive: the key is the same whatever the casing of the URL.
  return { url, key: `${match[1].toLowerCase()}/${match[2].toLowerCase()}#${match[3]}` };
}

function ledgerPath(stateDir: string): string {
  return join(stateDir, "review-notify", "ledger.jsonl");
}

function ledgerKey(job: Job): string {
  return `${job.pr.key}:${job.reviewer.toLowerCase()}:${job.headSha}:${job.sink.sink_instance_key}`;
}

/** The uuid Feishu deduplicates on. The same ledger key always gives the same value; Feishu takes at most 50 characters. */
function messageUuid(job: Job): string {
  return createHash("sha256").update(ledgerKey(job)).digest("hex").slice(0, 32);
}

function appendLedger(stateDir: string, record: LedgerRecord): void {
  const path = ledgerPath(stateDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withFileLockSync(
    lockPathFor(path),
    () => appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 }),
    { timeoutMs: LEDGER_LOCK_TIMEOUT_MS },
  );
}

/** The latest record of every key, in the order the keys were first written. */
function latestRecords(stateDir: string): Map<string, LedgerRecord> {
  const records = new Map<string, LedgerRecord>();
  let text = "";
  try {
    text = readFileSync(ledgerPath(stateDir), "utf8");
  } catch {
    return records;
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const record = JSON.parse(line) as LedgerRecord;
      records.set(record.key, record);
    } catch {
      // A line that is not JSON is not a record.
    }
  }
  return records;
}

export function reviewNotifyStatus(stateDir: string): LedgerRecord[] {
  return [...latestRecords(stateDir).values()];
}

function parseClock(text: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) throw new ReviewNotifyError(`invalid clock time "${text}", expected HH:MM`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function localMinutes(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  return hour * 60 + minute;
}

/** True inside allowed_local_time in the policy's timezone; a window whose start is after its end wraps past midnight. */
export function inDeliveryWindow(now: Date, policy: ReviewNotifyConfig["delivery_policy"]): boolean {
  const start = parseClock(policy.allowed_local_time.start);
  const end = parseClock(policy.allowed_local_time.end);
  const minutes = localMinutes(now, policy.timezone);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function checkPullRequest(env: ReviewNotifyEnv, url: string): HeadCheck {
  const pr = parsePullRequest(url);
  if (!pr) return { ok: false, status: "failed", reason: "pr_invalid" };
  let head: PullRequestHead;
  try {
    head = env.readPullRequest(url);
  } catch {
    return { ok: false, status: "failed", reason: "pr_unreadable" };
  }
  const current = parsePullRequest(head.url);
  if (!current || current.key !== pr.key) return { ok: false, status: "failed", reason: "pr_identity_mismatch" };
  if (head.state !== "OPEN") return { ok: false, status: "skipped", reason: "pr_not_open" };
  if (head.headRefOid === "") return { ok: false, status: "failed", reason: "head_sha_missing" };
  return { ok: true, pr, headSha: head.headRefOid };
}

/** The beforeSend answer. A command that cannot run, prints no JSON or answers with an unknown decision defers the message. */
function beforeSendDecision(env: ReviewNotifyEnv, job: Job): { decision: "allow" | "defer" | "deny"; reason?: string } {
  const argv = env.config.before_send;
  if (!argv || argv.length === 0) return { decision: "allow" };
  let answer: unknown;
  try {
    const input = JSON.stringify({ pr: job.pr.url, reviewer: job.reviewer, head_sha: job.headSha, sink: job.sink.sink_instance_key });
    answer = (JSON.parse(env.runBeforeSend(argv, input)) as { decision?: unknown }).decision;
  } catch {
    return { decision: "defer", reason: "policy_failed" };
  }
  if (answer === "allow" || answer === "deny") return { decision: answer };
  if (answer === "defer") return { decision: "defer", reason: "policy_deferred" };
  return { decision: "defer", reason: "policy_invalid_decision" };
}

function finish(env: ReviewNotifyEnv, job: Job, status: ReviewNotifyStatus, reason?: string, messageId?: string): SinkResult {
  const sink = job.sink.sink_instance_key;
  // A queued job being drained keeps its queued record when it is deferred again or fails before any message went out.
  const keepQueued = job.retry && (status === "queued_until_window" || (status === "failed" && messageId === undefined));
  if (!keepQueued) {
    try {
      appendLedger(env.stateDir, {
        key: ledgerKey(job),
        status,
        ...(reason ? { reason } : {}),
        pr: job.pr.url,
        reviewer: job.reviewer,
        head_sha: job.headSha,
        sink,
        ...(status === "queued_until_window" ? { summary: job.summary } : {}),
        ...(messageId ? { message_id: messageId } : {}),
        ts: env.now.toISOString(),
      });
    } catch {
      // The message may already be in the chat, so the result carries its id for the operator instead of throwing.
      return { sink, status: "failed", reason: "ledger_write_failed", ...(messageId ? { message_id: messageId } : {}) };
    }
  }
  return { sink, status, ...(reason ? { reason } : {}) };
}

/** Free text must not open an <at> tag: Feishu turns it into a mention of any user, or of the whole chat. */
function withoutMentionTags(text: string): string {
  return text.replace(/<(?=\/?at\b)/gi, "\u2039");
}

async function sendAndVerify(env: ReviewNotifyEnv, job: Job, openId: string): Promise<SinkResult> {
  const { appId, appSecret, domain } = env.feishu;
  const chatId = job.sink.destination_id;
  let messageId: string | undefined;
  try {
    const token = await getTenantToken({ fetch: globalThis.fetch, appId, appSecret, domain, now: env.now.getTime() });
    const members = await listChatMemberOpenIds({ domain, chatId, token });
    if (!members.includes(openId)) return finish(env, job, "skipped", "reviewer_not_in_chat");

    messageId = await sendTextWithMentions({
      domain,
      chatId,
      text: `Review requested for ${job.pr.key}: ${withoutMentionTags(job.summary)}\n${job.pr.url}`,
      mentions: [{ openId, name: job.reviewer }],
      // Every attempt for this ledger key carries the same uuid, also when a drain retries: a retry after a lost answer is one message.
      uuid: messageUuid(job),
      token,
    });
    if (!messageId) return finish(env, job, "failed", "send_no_message_id");

    // The readback must name exactly the requested reviewer: none, another person or a second mention is a mismatch.
    const readback = await readMessage({ domain, messageId, token });
    if (readback?.mentionCount !== 1 || readback.mentionOpenIds[0] !== openId) {
      return finish(env, job, "sent_unverified", "mention_readback_mismatch", messageId);
    }
    return finish(env, job, "sent_verified", undefined, messageId);
  } catch (error) {
    if (error instanceof FeishuApiError && error.invalidToken) invalidateTenantToken(appId, domain);
    // Once a message id exists the message is in the chat: it is never sent again on its own.
    if (messageId !== undefined) return finish(env, job, "sent_unverified", "readback_failed", messageId);
    return finish(env, job, "failed", "feishu_error");
  }
}

async function deliverToSink(env: ReviewNotifyEnv, job: Job): Promise<SinkResult> {
  const sink = job.sink.sink_instance_key;
  if (!job.retry) {
    const previous = latestRecords(env.stateDir).get(ledgerKey(job));
    if (previous && (previous.status === "sent_verified" || previous.status === "queued_until_window")) {
      return { sink, status: "duplicate" };
    }
    if (previous?.status === "sent_unverified") return { sink, status: "sent_unverified", reason: "already_sent_unverified" };
  }
  const openId = job.sink.reviewer_identities[job.reviewer.toLowerCase()];
  if (openId === undefined) return finish(env, job, "skipped", "reviewer_identity_missing");
  if (!inDeliveryWindow(env.now, env.config.delivery_policy)) return finish(env, job, "queued_until_window", "outside_window");
  const policy = beforeSendDecision(env, job);
  if (policy.decision === "deny") return finish(env, job, "skipped", "policy_denied");
  if (policy.decision === "defer") return finish(env, job, "queued_until_window", policy.reason);
  return sendAndVerify(env, job, openId);
}

/**
 * Runs one send or drain at a time. The duplicate check, the send and the record of a key happen under this lock, so two
 * runs cannot both post the same request.
 */
async function withDeliveryLock<T>(env: ReviewNotifyEnv, fn: () => Promise<T>): Promise<T> {
  const handle = await acquireFileLock(join(env.stateDir, "review-notify", "delivery.lock"), {
    timeoutMs: env.deliveryLockTimeoutMs ?? DELIVERY_LOCK_TIMEOUT_MS,
  });
  if (!handle) throw new ReviewNotifyError("another review-notify run is still delivering; try again later");
  try {
    return await fn();
  } finally {
    releaseFileLock(handle);
  }
}

/** Sends the verified reviewer request to every configured sink. Nothing is sent unless GitHub verified the request. */
export function sendReviewRequest(env: ReviewNotifyEnv, request: ReviewRequest, summary: string): Promise<ReviewNotifyOutcome> {
  return withDeliveryLock(env, () => sendUnderLock(env, request, summary));
}

async function sendUnderLock(
  env: ReviewNotifyEnv,
  request: ReviewRequest,
  summary: string,
): Promise<ReviewNotifyOutcome> {
  const outcome = (results: SinkResult[]): ReviewNotifyOutcome => ({
    schema: REVIEW_NOTIFY_SCHEMA,
    pr: request.pr,
    reviewer: request.reviewer,
    results,
  });
  const sinks = env.config.sinks;
  const allSinks = (status: ReviewNotifyStatus, reason: string) =>
    outcome(sinks.map((sink) => ({ sink: sink.sink_instance_key, status, reason })));

  if (request.status !== "requested_verified" && request.status !== "commented_verified") {
    return allSinks("skipped", "github_not_verified");
  }
  if (summary.trim() === "") return allSinks("skipped", "reviewer_summary_missing");

  const check = checkPullRequest(env, request.pr);
  if (!check.ok) return allSinks(check.status, check.reason);

  const results: SinkResult[] = [];
  for (const sink of sinks) {
    results.push(
      await deliverToSink(env, {
        pr: check.pr,
        reviewer: request.reviewer,
        headSha: check.headSha,
        sink,
        summary: summary.trim(),
        retry: false,
      }),
    );
  }
  return outcome(results);
}

/** Sends the queued messages whose delivery window is open now. A queued request whose head moved is cancelled. */
export function drainReviewNotifications(env: ReviewNotifyEnv): Promise<{ schema: string; results: DrainResult[] }> {
  return withDeliveryLock(env, () => drainUnderLock(env));
}

async function drainUnderLock(env: ReviewNotifyEnv): Promise<{ schema: string; results: DrainResult[] }> {
  const results: DrainResult[] = [];
  if (!inDeliveryWindow(env.now, env.config.delivery_policy)) return { schema: REVIEW_NOTIFY_SCHEMA, results };

  for (const queued of latestRecords(env.stateDir).values()) {
    if (queued.status !== "queued_until_window" || queued.summary === undefined) continue;
    const base = { pr: queued.pr, reviewer: queued.reviewer, sink: queued.sink };
    const cancel = (reason: string): void => {
      appendLedger(env.stateDir, { ...queued, status: "skipped", reason, summary: undefined, ts: env.now.toISOString() });
      results.push({ ...base, status: "skipped", reason });
    };

    const sink = env.config.sinks.find((candidate) => candidate.sink_instance_key === queued.sink);
    if (!sink) {
      cancel("sink_not_configured");
      continue;
    }
    const check = checkPullRequest(env, queued.pr);
    if (!check.ok) {
      if (check.status === "skipped") cancel(check.reason);
      else results.push({ ...base, status: check.status, reason: check.reason });
      continue;
    }
    if (check.headSha !== queued.head_sha) {
      cancel("head_changed");
      continue;
    }
    const result = await deliverToSink(env, {
      pr: check.pr,
      reviewer: queued.reviewer,
      headSha: queued.head_sha,
      sink,
      summary: queued.summary,
      retry: true,
    });
    results.push({ ...base, status: result.status, ...(result.reason ? { reason: result.reason } : {}) });
  }
  return { schema: REVIEW_NOTIFY_SCHEMA, results };
}

function readPullRequestWithGh(url: string): PullRequestHead {
  const result = spawnSync("gh", ["pr", "view", url, "--json", "url,headRefOid,state"], { encoding: "utf8", timeout: 30_000 });
  if (result.error || result.status !== 0) throw new ReviewNotifyError("gh pr view failed; check gh authentication");
  const data = JSON.parse(result.stdout) as Partial<PullRequestHead>;
  return { url: String(data.url ?? ""), headRefOid: String(data.headRefOid ?? ""), state: String(data.state ?? "") };
}

function runBeforeSendCommand(argv: string[], input: string): string {
  const result = spawnSync(argv[0], argv.slice(1), { input, encoding: "utf8", timeout: BEFORE_SEND_TIMEOUT_MS });
  if (result.error || result.status !== 0) throw new ReviewNotifyError("beforeSend command failed");
  return result.stdout;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value === "") throw new ReviewNotifyError(`${path} must be a non-empty string`);
  return value;
}

function requireTimeZone(timeZone: string): string {
  try {
    localMinutes(new Date(), timeZone);
  } catch {
    throw new ReviewNotifyError(`delivery_policy.timezone "${timeZone}" is not an IANA timezone`);
  }
  return timeZone;
}

/** True when git tracks the file. A committed config comes from the repository, not from the user who runs review-notify. */
function trackedByGit(path: string): boolean {
  const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", basename(path)], {
    cwd: dirname(path),
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  // Outside a repository, or without git, the status is not 0: the file is then not tracked.
  return result.status === 0;
}

/**
 * Reads and checks review-notify.json. It must not be readable by other users: it names Feishu destinations. It must not be
 * tracked by git either: before_send runs from it, so a repository must not supply it.
 */
export function loadReviewNotifyConfig(path: string): ReviewNotifyConfig {
  // Windows has no owner-only mode bits, so the check below cannot tell a private file there: the command refuses to run.
  if (process.platform === "win32") throw new ReviewNotifyError("review-notify does not run on Windows: it cannot check that review-notify.json is private");
  if (trackedByGit(path)) {
    throw new ReviewNotifyError(`${path} is tracked by git: the repository would supply its own review-notify config, and that config names a command to run. Untrack it (git rm --cached) and keep it out of version control`);
  }
  if ((statSync(path).mode & 0o077) !== 0) throw new ReviewNotifyError(`${path} must be readable by its owner only (mode 0600)`);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    throw new ReviewNotifyError(`${path} is not valid JSON`);
  }

  const policy = raw.delivery_policy as Record<string, unknown> | undefined;
  const window = policy?.allowed_local_time as Record<string, unknown> | undefined;
  if (!policy || !window) throw new ReviewNotifyError("delivery_policy with allowed_local_time is required");
  if (policy.outside_window !== "queue_without_send") throw new ReviewNotifyError('delivery_policy.outside_window must be "queue_without_send"');
  const start = requireString(window.start, "delivery_policy.allowed_local_time.start");
  const end = requireString(window.end, "delivery_policy.allowed_local_time.end");
  if (parseClock(start) === parseClock(end)) throw new ReviewNotifyError("delivery window start and end must differ");

  if (raw.before_send !== undefined) {
    if (!Array.isArray(raw.before_send) || raw.before_send.length === 0) throw new ReviewNotifyError("before_send must be a non-empty argv array");
    raw.before_send.forEach((item, index) => requireString(item, `before_send[${index}]`));
  }

  if (!Array.isArray(raw.sinks) || raw.sinks.length === 0) throw new ReviewNotifyError("sinks must list at least one sink");
  const keys = new Set<string>();
  const sinks: ReviewNotifySink[] = raw.sinks.map((item: unknown, index: number): ReviewNotifySink => {
    const sink = item as Record<string, unknown>;
    if (sink.sink_kind !== "lark_chat") throw new ReviewNotifyError(`sinks[${index}].sink_kind must be "lark_chat"`);
    const key = requireString(sink.sink_instance_key, `sinks[${index}].sink_instance_key`);
    if (keys.has(key)) throw new ReviewNotifyError(`sink_instance_key "${key}" is listed twice`);
    keys.add(key);
    const identities = sink.reviewer_identities as Record<string, unknown> | undefined;
    if (!identities || typeof identities !== "object") throw new ReviewNotifyError(`sinks[${index}].reviewer_identities is required`);
    const map: Record<string, string> = {};
    for (const [login, openId] of Object.entries(identities)) {
      const key = login.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(map, key)) throw new ReviewNotifyError(`reviewer_identities lists "${key}" twice; logins are case-insensitive`);
      map[key] = requireString(openId, `reviewer_identities.${login}`);
    }
    return {
      sink_kind: "lark_chat",
      sink_instance_key: key,
      destination_id: requireString(sink.destination_id, `sinks[${index}].destination_id`),
      reviewer_identities: map,
    };
  });

  return {
    delivery_policy: {
      timezone: requireTimeZone(requireString(policy.timezone, "delivery_policy.timezone")),
      allowed_local_time: { start, end },
      outside_window: "queue_without_send",
    },
    ...(raw.before_send ? { before_send: raw.before_send as string[] } : {}),
    sinks,
  };
}

function runtimeEnv(): ReviewNotifyEnv {
  if (process.env.OMC_REVIEW_NOTIFY !== "1") throw new ReviewNotifyError("review-notify is off; set OMC_REVIEW_NOTIFY=1");
  const stateDir = getOmcRoot();
  const config = loadReviewNotifyConfig(join(stateDir, "review-notify.json"));
  return {
    stateDir,
    config,
    feishu: feishuSenderFromEnv(process.env),
    now: new Date(),
    readPullRequest: readPullRequestWithGh,
    runBeforeSend: runBeforeSendCommand,
  };
}

/**
 * The Feishu app that sends the reviewer notification: the steward when OMC_FEISHU_STEWARD_APP_ID is set, otherwise
 * the assistant from OMC_FEISHU_APP_ID.
 */
export function feishuSenderFromEnv(env: NodeJS.ProcessEnv): ReviewNotifyEnv["feishu"] {
  const assistantId = env.OMC_FEISHU_APP_ID;
  const assistantSecret = env.OMC_FEISHU_APP_SECRET;
  const assistant = assistantId && assistantSecret ? { appId: assistantId, appSecret: assistantSecret } : undefined;
  let sender: LarkAppCredentials | undefined;
  try {
    // The steward app belongs to the Lark provider: with the switch off the assistant app alone is read, as before
    sender = notificationApp(larkProviderEnabled(env) ? resolveLarkProfiles(env, assistant) : { assistant });
  } catch (error) {
    throw new ReviewNotifyError(error instanceof Error ? error.message : String(error));
  }
  if (!sender) throw new ReviewNotifyError("OMC_FEISHU_APP_ID and OMC_FEISHU_APP_SECRET are required");
  return { appId: sender.appId, appSecret: sender.appSecret, domain: env.OMC_FEISHU_DOMAIN?.trim() === "lark" ? "lark" : "feishu" };
}

function parseReviewRequest(text: string): ReviewRequest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ReviewNotifyError("the request result is not valid JSON");
  }
  const request = data as Partial<ReviewRequest> | null;
  if (typeof request !== "object" || request === null || typeof request.status !== "string" || typeof request.pr !== "string" || typeof request.reviewer !== "string") {
    throw new ReviewNotifyError("the request result needs string fields status, pr and reviewer");
  }
  return { status: request.status, pr: request.pr, reviewer: request.reviewer };
}

function report(results: Array<SinkResult | DrainResult>, body: unknown): number {
  process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  return results.every((result) => OK_STATUSES.has(result.status)) ? 0 : 1;
}

function fail(error: unknown): number {
  process.stderr.write(`review-notify: ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
}

export async function reviewNotifySendCommand(options: { requestResult: string; reviewerSummary?: string }): Promise<number> {
  try {
    const env = runtimeEnv();
    const text = options.requestResult === "-" ? readFileSync(0, "utf8") : readFileSync(options.requestResult, "utf8");
    const outcome = await sendReviewRequest(env, parseReviewRequest(text), options.reviewerSummary ?? "");
    return report(outcome.results, outcome);
  } catch (error) {
    return fail(error);
  }
}

export async function reviewNotifyDrainCommand(): Promise<number> {
  try {
    const outcome = await drainReviewNotifications(runtimeEnv());
    return report(outcome.results, outcome);
  } catch (error) {
    return fail(error);
  }
}

export function reviewNotifyStatusCommand(): number {
  try {
    const entries = reviewNotifyStatus(getOmcRoot());
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}
