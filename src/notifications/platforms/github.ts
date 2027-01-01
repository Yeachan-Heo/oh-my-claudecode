/**
 * GitHub channel: answers the requests that GitHub notifications bring (mentions, review requests and assignments)
 * with one headless Claude run per route, and posts the answer as an issue or pull request comment.
 *
 * The design follows qwen-code's GitHub channel (Apache-2.0): docs/design/2026-11-16-managed-channel-github-adapter.md
 * and 2026-11-24-github-channel-failure-receipt-scope.md. No code is copied. GitHub is reached through the `gh`
 * command, so the login and its tokens stay in gh.
 */

import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteJsonSync } from "../../lib/atomic-write.js";
import { acquireFileLockSync, releaseFileLockSync } from "../../lib/file-lock.js";
import { claimStatus, deliver, openClaimStore, type ClaimStore, type DeliveryResult } from "../delivery-claims.js";
import { runHeadlessTurn } from "../headless-runner.js";

const ADAPTER = "github";
const GH_TIMEOUT_MS = 60_000;
/** A full page of 100 comments with their diff hunks is larger than the 1 MiB default of spawnSync. */
const GH_MAX_BUFFER = 32 * 1024 * 1024;
const SEEN_LIMIT = 5000;
const ATTEMPTS = 3;
const PAGE_SIZE = 100;
/** Notifications from this long before the previous poll are listed again; the seen keys drop what was decided. */
const OVERLAP_MS = 10 * 60 * 1000;
/** A stored answer holds the poll window at its cursor for at most this long, from `heldSince`, while its thread keeps failing. */
const ANSWER_HOLD_MS = 24 * 60 * 60 * 1000;
/** A reply segment, in UTF-8 bytes. 48 KiB is at most 49 152 characters, under GitHub's 65 536-character comment cap. */
export const REPLY_SEGMENT_BYTES = 48 * 1024;
/** Posted once for an explicit request that failed on every attempt. */
export const ERROR_COMMENT = "OMC could not answer this request after three attempts. The channel log has the failure.";
/** Notification reasons that make a request on their own: a review request or an assignment */
const LANE_REASONS: ReadonlySet<string> = new Set(["review_requested", "assign"]);
const SUBJECT_URL = /\/repos\/([^/]+\/[^/]+)\/(issues|pulls)\/(\d+)$/;

export interface GithubChannelOptions {
  /** GitHub login the bot answers to. A request names it as `@<botLogin>`. */
  botLogin: string;
  /** Logins whose requests are answered. Empty: none. Compared case-insensitively. */
  allowedLogins: readonly string[];
  /** Root of the omc state. Channel files live under `<stateRoot>/channels/github/<botLogin>`. */
  stateRoot: string;
  /** Working directory of the claude runs */
  cwd: string;
  /** The claude command: `claude` in production, a stub in tests */
  claudeCommand: string;
  /** The gh command: `gh` in production, a stub in tests */
  ghCommand: string;
  /** Tools a run may use without asking. Widened only by configuration; default Read, Grep, Glob. */
  allowedTools?: readonly string[];
  /** Aborting stops the channel: the run in progress is killed, and its request stays undecided for the next poll. */
  signal?: AbortSignal;
}

/** What one request came to. Requests that were already decided in an earlier poll produce no decision. */
export type ChannelDecision =
  | { routeKey: string; key: string; outcome: "answered"; segments: number }
  | { routeKey: string; key: string; outcome: "failed"; attempts: number; error: string; errorComment: DeliveryResult }
  | {
      routeKey: string;
      key: string;
      outcome: "skipped";
      reason: "machine_author" | "not_addressed" | "sender_not_allowed" | "no_request_event" | "no_sender" | "own_account";
    }
  | { routeKey: string; key: string; outcome: "send_unknown"; error?: string }
  /** A reply or error comment for this request is already on record: an earlier poll posted it and stopped before saving the key. */
  | { routeKey: string; key: string; outcome: "already_answered" }
  /** The thread failed on every attempt in this poll; it stays unread, and a later poll tries it again while it is in the window. */
  | { routeKey: string; key: string; outcome: "thread_failed"; attempts: number; error: string }
  /** A stored answer was dropped without being posted: its thread held the window past ANSWER_HOLD_MS, or the poll did not decide its request. */
  | { key: string; outcome: "answer_dropped"; reason: "hold_expired" | "not_listed" };

interface Actor {
  login: string;
  type: string;
}

interface Thread {
  id: string;
  reason: string;
  last_read_at: string | null;
  subject: { url: string };
}

interface Comment {
  id: number;
  body: string | null;
  user: Actor;
  created_at: string;
}

interface Review {
  id: number;
  body: string | null;
  user: Actor;
  submitted_at: string | null;
}

interface Issue {
  id: number;
  title: string;
  body: string | null;
  user: Actor;
  created_at: string;
}

interface TimelineEvent {
  id: number;
  event: string;
  created_at: string;
  actor: Actor | null;
  assignee?: Actor | null;
  assigner?: Actor | null;
  requested_reviewer?: Actor | null;
}

interface Target {
  repo: string;
  number: number;
  kind: "issue" | "pr";
  /** Route of the request, for example `owner/repo#issue:12` */
  routeKey: string;
}

/** One request to the bot: a comment, a review, a description, or the text of an assignment or review request */
interface Request extends Target {
  /** Dedupe key, unique per request */
  key: string;
  sender: string;
  senderType: string;
  text: string;
  /** The request names the bot, or is an assignment or review request by itself */
  explicit: boolean;
  /** Set when the request cannot be answered and is only recorded: the reason. `own_account`: the bot's account made the request */
  skip: "no_request_event" | "no_sender" | "own_account" | null;
}

interface PollState {
  /** Time the channel was first started. Nothing from before it is answered. */
  connectedAt: string;
  /** Start of the last completed poll; null before the first one. While a failed thread leaves a stored answer, it stays at the old start, for up to ANSWER_HOLD_MS from heldSince. */
  cursor: string | null;
  /** Keys of the requests already decided, oldest first */
  seen: string[];
  /** Generated answers whose request is not decided yet, by request key: a restart posts the rest of the same answer */
  answers: Record<string, string>;
  /** Start of the hold on the stored answers: the first poll that kept them with a failed thread. Absent when no hold is on. */
  heldSince?: string;
}

/**
 * Splits text into segments of at most `maxBytes` UTF-8 bytes, never inside a character. Empty text has no segments.
 */
export function splitReply(text: string, maxBytes = REPLY_SEGMENT_BYTES): string[] {
  const segments: string[] = [];
  let current = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) {
      segments.push(current);
      current = "";
      bytes = 0;
    }
    current += character;
    bytes += size;
  }
  if (current !== "") segments.push(current);
  return segments;
}

/** True when `text` names `login` as `@login`, case-insensitively, not as part of a longer name. */
export function mentionsLogin(text: string, login: string): boolean {
  const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])@${escaped}(?![A-Za-z0-9_-])`, "i").test(text);
}

function isMachineAuthor(login: string, type: string): boolean {
  return type === "Bot" || login.endsWith("[bot]");
}

function isAllowed(options: GithubChannelOptions, login: string): boolean {
  const lower = login.toLowerCase();
  return options.allowedLogins.some((allowed) => allowed.toLowerCase() === lower);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throwIfStopped(options: GithubChannelOptions): void {
  if (options.signal?.aborted) throw new Error("the channel was stopped during a run");
}

/** Runs `gh` with the arguments and returns its stdout. Throws, with gh's own message, when gh fails. */
function gh(options: GithubChannelOptions, args: string[], input?: string): string {
  const result = spawnSync(options.ghCommand, args, {
    encoding: "utf8",
    input,
    timeout: GH_TIMEOUT_MS,
    maxBuffer: GH_MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0) {
    // stderr is null when the command did not start, so the spawn error is the detail then.
    const detail = (result.stderr ?? "").trim() || result.error?.message || `exit ${result.status}`;
    throw new Error(`gh failed: ${detail.slice(0, 300)}`);
  }
  return result.stdout;
}

function ghJson<T>(options: GithubChannelOptions, path: string): T {
  return JSON.parse(gh(options, ["api", path])) as T;
}

/** Every page of a list endpoint, read until a short page. `path` may already carry a query string. */
function ghPages<T>(options: GithubChannelOptions, path: string, perPage = PAGE_SIZE): T[] {
  const separator = path.includes("?") ? "&" : "?";
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const batch = ghJson<T[]>(options, `${path}${separator}per_page=${perPage}&page=${page}`);
    items.push(...batch);
    if (batch.length < perPage) return items;
  }
}

function readPollState(path: string): PollState | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<PollState>;
  // Without a connect time nothing can be bounded, so the state is not guessed at.
  if (typeof parsed.connectedAt !== "string") throw new Error(`github poll state has no connect time: ${path}`);
  return {
    connectedAt: parsed.connectedAt,
    cursor: typeof parsed.cursor === "string" ? parsed.cursor : null,
    seen: Array.isArray(parsed.seen) ? parsed.seen.filter((key): key is string => typeof key === "string") : [],
    answers: Object.fromEntries(Object.entries(parsed.answers ?? {}).filter(([, text]) => typeof text === "string")),
    heldSince: typeof parsed.heldSince === "string" ? parsed.heldSince : undefined,
  };
}

/** The route of a notification's subject: `owner/repo#issue:N` or `owner/repo#pr:N`. Null for other subjects. */
function subjectTarget(thread: Thread): Target | null {
  const match = SUBJECT_URL.exec(thread.subject.url);
  if (match === null) return null;
  const [, repo, collection, digits] = match;
  const number = Number(digits);
  const kind = collection === "pulls" ? "pr" : "issue";
  return { repo, number, kind, routeKey: `${repo}#${kind}:${number}` };
}

/**
 * Lower bound for what a thread can still hold unread: its last read time, but never later than the poll window
 * and never earlier than the connection. A thread read long ago is read from the connection, not from before it.
 */
function conversationSince(thread: Thread, windowMs: number, connectedMs: number): string {
  const lastRead = thread.last_read_at === null ? windowMs : Math.min(Date.parse(thread.last_read_at), windowMs);
  return new Date(Math.max(connectedMs, lastRead)).toISOString();
}

function requestFrom(options: GithubChannelOptions, target: Target, key: string, author: Actor, text: string): Request {
  return {
    ...target,
    key,
    sender: author.login,
    senderType: author.type,
    text,
    explicit: mentionsLogin(text, options.botLogin),
    skip: null,
  };
}

/**
 * The requests of a mention thread since `threadSince`: the opening text of a new issue or pull request, comments,
 * and, for a pull request, its inline review comments and reviews. Each has its own key.
 */
function mentionRequests(options: GithubChannelOptions, target: Target, threadSince: string): Request[] {
  const { repo, number, routeKey } = target;
  const since = encodeURIComponent(threadSince);
  const floor = Date.parse(threadSince);
  const requests: Request[] = [];

  const issue = ghJson<Issue>(options, `repos/${repo}/issues/${number}`);
  if (issue.body && Date.parse(issue.created_at) >= floor) {
    requests.push(requestFrom(options, target, `${routeKey}:body:${issue.id}`, issue.user, issue.body));
  }
  for (const comment of ghPages<Comment>(options, `repos/${repo}/issues/${number}/comments?since=${since}`)) {
    requests.push(requestFrom(options, target, `${routeKey}:comment:${comment.id}`, comment.user, comment.body ?? ""));
  }
  if (target.kind === "pr") {
    for (const comment of ghPages<Comment>(options, `repos/${repo}/pulls/${number}/comments?since=${since}`)) {
      requests.push(requestFrom(options, target, `${routeKey}:inline:${comment.id}`, comment.user, comment.body ?? ""));
    }
    // The reviews endpoint takes no `since`: the window is applied here.
    for (const review of ghPages<Review>(options, `repos/${repo}/pulls/${number}/reviews`)) {
      if (!review.body || review.submitted_at === null || Date.parse(review.submitted_at) < floor) continue;
      requests.push(requestFrom(options, target, `${routeKey}:review:${review.id}`, review.user, review.body));
    }
  }
  return requests;
}

/** The actor the timeline names for a request: the assignee for an assignment, the reviewer for a review request. */
function eventTarget(event: TimelineEvent, reason: string): Actor | null | undefined {
  return reason === "assign" ? event.assignee : event.requested_reviewer;
}

/** Who made the request: the assigner of an assignment, else the actor of the event. Null when GitHub names neither. */
function requesterOf(event: TimelineEvent, reason: string): Actor | null {
  const assigner = reason === "assign" ? event.assigner : null;
  return assigner ?? event.actor ?? null;
}

/**
 * The request of an assignment or review request. The key holds the id of the timeline event that made the request,
 * so a second request for the same thread is a new request. The one who made it is the sender, not the author.
 */
function laneRequests(options: GithubChannelOptions, target: Target, thread: Thread, threadSince: string): Request[] {
  const bot = options.botLogin.toLowerCase();
  const wanted = thread.reason === "assign" ? "assigned" : "review_requested";
  const floor = Date.parse(threadSince);
  const events = ghPages<TimelineEvent>(options, `repos/${target.repo}/issues/${target.number}/timeline`);
  const event = events
    .filter(
      (candidate) =>
        candidate.event === wanted &&
        eventTarget(candidate, thread.reason)?.login.toLowerCase() === bot &&
        Date.parse(candidate.created_at) >= floor,
    )
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .pop();
  const prefix = `${target.routeKey}:${thread.reason}:`;
  if (event === undefined) {
    return [
      {
        ...target,
        key: `${prefix}thread:${thread.id}`,
        sender: "",
        senderType: "",
        text: "",
        explicit: true,
        skip: "no_request_event",
      },
    ];
  }
  const requester = requesterOf(event, thread.reason);
  if (requester === null) {
    return [{ ...target, key: `${prefix}${event.id}`, sender: "", senderType: "", text: "", explicit: true, skip: "no_sender" }];
  }
  // The bot's own account made the request: it is recorded as skipped, not answered, and is not read further.
  if (requester.login.toLowerCase() === bot) {
    return [
      {
        ...target,
        key: `${prefix}${event.id}`,
        sender: requester.login,
        senderType: requester.type,
        text: "",
        explicit: true,
        skip: "own_account",
      },
    ];
  }
  const issue = ghJson<Issue>(options, `repos/${target.repo}/issues/${target.number}`);
  return [
    {
      ...target,
      key: `${prefix}${event.id}`,
      sender: requester.login,
      senderType: requester.type,
      text: `${issue.title}\n\n${issue.body ?? ""}`,
      explicit: true,
      skip: null,
    },
  ];
}

/**
 * A file mention is an `@` directly followed by a path. Every `@` in a request (its text, its title, the sender's login)
 * gets a space after it, so the run reads it as plain text.
 */
function neutralizeMentions(text: string): string {
  return text.replace(/@/g, "@ ");
}

/** The prompt is an argument of the claude command, so it is bounded to one reply segment. */
function promptFor(request: Request): string {
  return splitReply(neutralizeMentions(`${request.routeKey} from @${request.sender}:\n${request.text}`))[0] ?? "";
}

type Attempted = { ok: true; stdout: string; attempts: number } | { ok: false; attempts: number; error: string };

/** Runs the turn up to ATTEMPTS times; the first success answers. */
async function runWithAttempts(options: GithubChannelOptions, request: Request, sessionsFile: string): Promise<Attempted> {
  for (let attempt = 1; ; attempt++) {
    const run = await runHeadlessTurn({
      routeKey: request.routeKey,
      prompt: promptFor(request),
      cwd: options.cwd,
      sessionsFile,
      claudeCommand: options.claudeCommand,
      allowedTools: options.allowedTools,
      signal: options.signal,
    });
    if (run.ok) return { ok: true, stdout: run.stdout, attempts: attempt };
    // A stopped channel leaves the request undecided: no failure comment, no decision, so the next poll asks again.
    if (run.aborted) throw new Error("the channel was stopped during a run");
    if (attempt === ATTEMPTS) return { ok: false, attempts: attempt, error: run.error };
  }
}

/** Posts one comment under a delivery claim: a comment that was started and not confirmed is never posted again. */
function postOnce(options: GithubChannelOptions, claims: ClaimStore, key: string, request: Request, body: string): DeliveryResult {
  const path = `repos/${request.repo}/issues/${request.number}/comments`;
  return deliver(claims, key, () => {
    gh(options, ["api", "--method", "POST", path, "--input", "-"], JSON.stringify({ body }));
  });
}

async function answer(
  options: GithubChannelOptions,
  claims: ClaimStore,
  sessionsFile: string,
  request: Request,
  answers: Map<string, string>,
  save: () => void,
): Promise<ChannelDecision> {
  const base = { routeKey: request.routeKey, key: request.key };
  // An answer that an interrupted poll began to post is finished, not generated again: its sent segments are not repeated.
  const stored = answers.get(request.key);
  // Without a stored answer, a reply or an error comment whose send was started was posted by an earlier poll that stopped
  // before it saved the key. A second run would post a different answer beside the first, so the request is closed without
  // a run. A claim with no send started posted nothing, so that request is run again.
  const sendStarted = (key: string): boolean => (claimStatus(claims, key) ?? "claimed") !== "claimed";
  if (stored === undefined && (sendStarted(`${request.key}:reply:0`) || sendStarted(`${request.key}:error`))) {
    return { ...base, outcome: "already_answered" };
  }

  const run: Attempted = stored === undefined
    ? await runWithAttempts(options, request, sessionsFile)
    : { ok: true, stdout: stored, attempts: 0 };
  if (!run.ok) {
    const errorComment = postOnce(options, claims, `${request.key}:error`, request, ERROR_COMMENT);
    return { ...base, outcome: "failed", attempts: run.attempts, error: run.error, errorComment };
  }

  if (stored === undefined) {
    answers.set(request.key, run.stdout);
    save();
  }
  const segments = splitReply(run.stdout);
  // Every segment is attempted: an unknown one does not cut off the rest, which would otherwise never be posted. A segment
  // whose outcome is unknown is never sent again, because its comment may have landed.
  let firstUnknown: { error?: string } | undefined;
  for (const [index, segment] of segments.entries()) {
    const delivery = postOnce(options, claims, `${request.key}:reply:${index}`, request, segment);
    if (delivery.outcome === "unknown") firstUnknown ??= delivery;
  }
  if (firstUnknown) return { ...base, outcome: "send_unknown", error: firstUnknown.error };
  return { ...base, outcome: "answered", segments: segments.length };
}

/**
 * Decides one request. Only a request that names the bot, or is an assignment or review request, is answered;
 * a machine author is answered only when it names the bot and is on the allow list.
 */
async function decide(
  options: GithubChannelOptions,
  claims: ClaimStore,
  sessionsFile: string,
  request: Request,
  answers: Map<string, string>,
  save: () => void,
): Promise<ChannelDecision> {
  const base = { routeKey: request.routeKey, key: request.key };
  if (request.skip !== null) return { ...base, outcome: "skipped", reason: request.skip };
  if (!request.explicit && isMachineAuthor(request.sender, request.senderType)) {
    return { ...base, outcome: "skipped", reason: "machine_author" };
  }
  if (!request.explicit) return { ...base, outcome: "skipped", reason: "not_addressed" };
  if (!isAllowed(options, request.sender)) return { ...base, outcome: "skipped", reason: "sender_not_allowed" };
  return answer(options, claims, sessionsFile, request, answers, save);
}

/**
 * One poll, under a file lock on the account: lists the notifications since the window, read ones too, decides each request
 * once, and marks each thread read after its requests are decided. The first poll starts at the connect time, so an
 * old backlog is not answered.
 */
export async function pollGithubOnce(options: GithubChannelOptions): Promise<ChannelDecision[]> {
  throwIfStopped(options);
  const dir = join(options.stateRoot, "channels", ADAPTER, options.botLogin.toLowerCase());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A second poll of the same account (for example from cron) must not run the same requests beside this one.
  const lock = acquireFileLockSync(join(dir, "poll.lock"));
  if (lock === null) throw new Error("another poll of this GitHub account is running");
  try {
    return await pollLocked(options, dir);
  } finally {
    releaseFileLockSync(lock);
  }
}

async function pollLocked(options: GithubChannelOptions, dir: string): Promise<ChannelDecision[]> {
  const account = options.botLogin.toLowerCase();
  const statePath = join(dir, "poll.json");
  const sessionsFile = join(dir, "sessions.json");
  const claims = openClaimStore(options.stateRoot, ADAPTER, account);

  const stored = readPollState(statePath);
  const started = new Date().toISOString();
  const connectedAt = stored?.connectedAt ?? started;
  const cursor = stored?.cursor ?? null;
  const seen = new Set(stored?.seen ?? []);
  const answers = new Map(Object.entries(stored?.answers ?? {}));
  let heldSince = stored?.heldSince;
  const save = (next: string | null): void => {
    const state: PollState = { connectedAt, cursor: next, seen: [...seen].slice(-SEEN_LIMIT), answers: Object.fromEntries(answers), heldSince };
    atomicWriteJsonSync(statePath, state);
  };
  // The connect time is on record before the first query, so a failed first poll does not move it.
  if (stored === null) save(null);

  const connectedMs = Date.parse(connectedAt);
  const windowMs = Math.max(connectedMs, (cursor === null ? connectedMs : Date.parse(cursor)) - OVERLAP_MS);
  // The thread is marked read after its requests were read, so a comment written during the run would leave the unread
  // list. The full list keeps it; the seen keys drop what was already decided.
  const threads = ghPages<Thread>(options, `notifications?all=true&since=${encodeURIComponent(new Date(windowMs).toISOString())}`, 50);
  const decisions: ChannelDecision[] = [];

  const decideAndRecord = async (request: Request): Promise<void> => {
    if (seen.has(request.key)) return;
    // The bot's own comments are never requests. A lane request its own account made is not dropped: it is decided as skipped.
    if (request.sender.toLowerCase() === account && request.skip === null) return;
    throwIfStopped(options);
    decisions.push(await decide(options, claims, sessionsFile, request, answers, () => save(cursor)));
    seen.add(request.key);
    answers.delete(request.key);
    save(cursor);
  };

  for (const thread of threads) {
    if (thread.reason !== "mention" && !LANE_REASONS.has(thread.reason)) continue;
    const target = subjectTarget(thread);
    if (target === null) continue;
    const threadSince = conversationSince(thread, windowMs, connectedMs);

    for (let attempt = 1; ; attempt++) {
      try {
        const requests =
          thread.reason === "mention"
            ? mentionRequests(options, target, threadSince)
            : laneRequests(options, target, thread, threadSince);
        for (const request of requests) await decideAndRecord(request);
        gh(options, ["api", "--method", "PATCH", `notifications/threads/${thread.id}`]);
        break;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (attempt === ATTEMPTS) {
          decisions.push({
            routeKey: target.routeKey,
            key: `thread:${thread.id}`,
            outcome: "thread_failed",
            attempts: attempt,
            error: messageOf(error),
          });
          break;
        }
      }
    }
  }

  // A failed thread can be listed again by the next poll, so its stored answer is kept, and the window stays at the stored
  // cursor, for up to ANSWER_HOLD_MS from heldSince. The hold starts at the first poll that keeps an answer with a failed
  // thread, not at the cursor, which may be much older. Past that limit, or when no thread failed, a stored answer is dropped
  // and logged, so one thread that keeps failing cannot hold the window open for ever.
  const threadFailed = decisions.some((decision) => decision.outcome === "thread_failed");
  const holding = threadFailed && answers.size > 0;
  if (holding) heldSince ??= started;
  const hold = holding && Date.parse(started) - Date.parse(heldSince ?? started) < ANSWER_HOLD_MS;
  if (!hold) {
    for (const key of answers.keys()) {
      decisions.push({ key, outcome: "answer_dropped", reason: threadFailed ? "hold_expired" : "not_listed" });
    }
    answers.clear();
    heldSince = undefined;
  }
  save(hold ? cursor : started);
  return decisions;
}

/** Polls until `signal` aborts. A failed poll is logged and tried again at the next interval. */
export async function runGithubChannel(
  options: GithubChannelOptions,
  intervalMs: number,
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      for (const decision of await pollGithubOnce({ ...options, signal })) log(JSON.stringify(decision));
    } catch (error) {
      if (signal.aborted) return;
      log(`github poll failed: ${messageOf(error)}`);
    }
    await sleep(intervalMs, signal);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
