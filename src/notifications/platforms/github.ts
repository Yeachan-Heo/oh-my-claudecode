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
import { deliver, openClaimStore, type ClaimStore } from "../delivery-claims.js";
import { runHeadlessTurn } from "../headless-runner.js";

const ADAPTER = "github";
const GH_TIMEOUT_MS = 60_000;
const SEEN_LIMIT = 5000;
const ATTEMPTS = 3;
const NOTIFICATION_PAGE_SIZE = 50;
/** A reply segment, in UTF-8 bytes. 48 KiB is at most 49 152 characters, under GitHub's 65 536-character comment cap. */
export const REPLY_SEGMENT_BYTES = 48 * 1024;
/** Posted once for an explicit request that failed on every attempt. */
export const ERROR_COMMENT = "OMC could not answer this request after three attempts. The channel log has the failure.";
/** Notification reasons that make a request: a mention in a comment, a review request, an assignment */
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
}

/** What one request came to. Requests that were already answered in an earlier poll produce no decision. */
export type ChannelDecision =
  | { routeKey: string; key: string; outcome: "answered"; segments: number }
  | { routeKey: string; key: string; outcome: "failed"; attempts: number; errorComment: boolean }
  | { routeKey: string; key: string; outcome: "skipped"; reason: "machine_author" | "sender_not_allowed" }
  | { routeKey: string; key: string; outcome: "send_unknown" };

interface Thread {
  id: string;
  reason: string;
  subject: { url: string };
}

interface Comment {
  id: number;
  body: string | null;
  user: { login: string; type: string };
}

interface Issue {
  title: string;
  body: string | null;
  user: { login: string; type: string };
}

interface Target {
  repo: string;
  number: number;
  /** Route of the request, for example `owner/repo#issue:12` */
  routeKey: string;
}

/** One request to the bot: a comment, or the text of an assignment or review request */
interface Request extends Target {
  /** Dedupe key, unique per request */
  key: string;
  sender: string;
  senderType: string;
  text: string;
  /** The request names the bot, or is an assignment or review request by itself */
  explicit: boolean;
}

interface PollState {
  /** Start of the last completed poll; null before the first one */
  cursor: string | null;
  /** Keys of the requests already decided, oldest first */
  seen: string[];
  /** Generated answers whose request is not decided yet, by request key: a restart posts the rest of the same answer */
  answers: Record<string, string>;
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

/** Runs `gh` with the arguments and returns its stdout. Throws, with gh's own message, when gh fails. */
function gh(options: GithubChannelOptions, args: string[], input?: string): string {
  const result = spawnSync(options.ghCommand, args, {
    encoding: "utf8",
    input,
    timeout: GH_TIMEOUT_MS,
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
function ghPages<T>(options: GithubChannelOptions, path: string, perPage = NOTIFICATION_PAGE_SIZE): T[] {
  const separator = path.includes("?") ? "&" : "?";
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const batch = ghJson<T[]>(options, `${path}${separator}per_page=${perPage}&page=${page}`);
    items.push(...batch);
    if (batch.length < perPage) return items;
  }
}

function readPollState(path: string): PollState {
  if (!existsSync(path)) return { cursor: null, seen: [], answers: {} };
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<PollState>;
  return {
    cursor: typeof parsed.cursor === "string" ? parsed.cursor : null,
    seen: Array.isArray(parsed.seen) ? parsed.seen.filter((key): key is string => typeof key === "string") : [],
    answers: Object.fromEntries(Object.entries(parsed.answers ?? {}).filter(([, text]) => typeof text === "string")),
  };
}

/** The route of a notification's subject: `owner/repo#issue:N` or `owner/repo#pr:N`. Null for other subjects. */
function subjectTarget(thread: Thread): Target | null {
  const match = SUBJECT_URL.exec(thread.subject.url);
  if (match === null) return null;
  const [, repo, collection, digits] = match;
  const number = Number(digits);
  const kind = collection === "pulls" ? "pr" : "issue";
  return { repo, number, routeKey: `${repo}#${kind}:${number}` };
}

/** Comments since the cursor. The bot's own comments are not requests; a comment that names no bot is still one. */
function commentRequests(options: GithubChannelOptions, target: Target, since: string): Request[] {
  // Every page is read here: the thread is marked read after these requests are decided, so a page left out would be lost.
  const comments = ghPages<Comment>(options, `repos/${target.repo}/issues/${target.number}/comments?since=${encodeURIComponent(since)}`, 100);
  const own = options.botLogin.toLowerCase();
  return comments
    .filter((comment) => comment.user.login.toLowerCase() !== own)
    .map((comment) => {
      const text = comment.body ?? "";
      return {
        ...target,
        key: `${target.routeKey}:comment:${comment.id}`,
        sender: comment.user.login,
        senderType: comment.user.type,
        text,
        explicit: mentionsLogin(text, options.botLogin),
      };
    });
}

/** The text of an assignment or review request: the issue or pull request itself, from its opener. */
function laneRequest(options: GithubChannelOptions, target: Target, thread: Thread): Request {
  const issue = ghJson<Issue>(options, `repos/${target.repo}/issues/${target.number}`);
  return {
    ...target,
    key: `${target.routeKey}:${thread.reason}:${thread.id}`,
    sender: issue.user.login,
    senderType: issue.user.type,
    text: `${issue.title}\n\n${issue.body ?? ""}`,
    explicit: true,
  };
}

/** The prompt is an argument of the claude command, so it is bounded to one reply segment. */
function promptFor(request: Request): string {
  return splitReply(`${request.routeKey} from @${request.sender}:\n${request.text}`)[0] ?? "";
}

type Attempted = { ok: true; stdout: string; attempts: number } | { ok: false; attempts: number };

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
    });
    if (run.ok) return { ok: true, stdout: run.stdout, attempts: attempt };
    if (attempt === ATTEMPTS) return { ok: false, attempts: attempt };
  }
}

/** Posts one comment under a delivery claim: a comment that was started and not confirmed is never posted again. */
function postOnce(
  options: GithubChannelOptions,
  claims: ClaimStore,
  key: string,
  request: Request,
  body: string,
): "sent" | "already-sent" | "unknown" {
  const path = `repos/${request.repo}/issues/${request.number}/comments`;
  return deliver(claims, key, () => {
    gh(options, ["api", "--method", "POST", path, "--input", "-"], JSON.stringify({ body }));
  }).outcome;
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
  const run: Attempted = stored === undefined
    ? await runWithAttempts(options, request, sessionsFile)
    : { ok: true, stdout: stored, attempts: 0 };
  if (!run.ok) {
    // A request that names the bot, or is an assignment or review request, gets a failure comment. Anything else
    // fails silently in the log: a comment in an unrelated thread should not get an error reply.
    const errorComment = request.explicit && postOnce(options, claims, `${request.key}:error`, request, ERROR_COMMENT) !== "unknown";
    return { ...base, outcome: "failed", attempts: run.attempts, errorComment };
  }

  if (stored === undefined) {
    answers.set(request.key, run.stdout);
    save();
  }
  const segments = splitReply(run.stdout);
  for (const [index, segment] of segments.entries()) {
    // Stops at the first segment whose outcome is unknown: the rest would follow a comment that may not have landed.
    if (postOnce(options, claims, `${request.key}:reply:${index}`, request, segment) === "unknown") {
      return { ...base, outcome: "send_unknown" };
    }
  }
  return { ...base, outcome: "answered", segments: segments.length };
}

/**
 * One poll: lists the unread notifications since the cursor, decides each request once, and marks each thread read
 * after its requests are decided. The first poll starts at the connect time, so an old backlog is not answered.
 */
export async function pollGithubOnce(options: GithubChannelOptions): Promise<ChannelDecision[]> {
  const account = options.botLogin.toLowerCase();
  const dir = join(options.stateRoot, "channels", ADAPTER, account);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const statePath = join(dir, "poll.json");
  const sessionsFile = join(dir, "sessions.json");
  const claims = openClaimStore(options.stateRoot, ADAPTER, account);

  const state = readPollState(statePath);
  const started = new Date().toISOString();
  // One second of overlap with the previous poll, so a notification that arrived during it is not missed.
  const since = new Date(Date.parse(state.cursor ?? started) - 1000).toISOString();
  const seen = new Set(state.seen);
  const answers = new Map(Object.entries(state.answers));
  const save = (cursor: string | null): void => {
    const next: PollState = { cursor, seen: [...seen].slice(-SEEN_LIMIT), answers: Object.fromEntries(answers) };
    atomicWriteJsonSync(statePath, next);
  };

  const threads = ghPages<Thread>(options, `notifications?since=${encodeURIComponent(since)}`, NOTIFICATION_PAGE_SIZE);
  const decisions: ChannelDecision[] = [];
  for (const thread of threads) {
    if (thread.reason !== "mention" && !LANE_REASONS.has(thread.reason)) continue;
    const target = subjectTarget(thread);
    if (target === null) continue;

    const requests = thread.reason === "mention"
      ? commentRequests(options, target, since)
      : [laneRequest(options, target, thread)];
    for (const request of requests) {
      if (seen.has(request.key)) continue;
      let decision: ChannelDecision;
      if (!request.explicit && isMachineAuthor(request.sender, request.senderType)) {
        decision = { routeKey: request.routeKey, key: request.key, outcome: "skipped", reason: "machine_author" };
      } else if (!isAllowed(options, request.sender)) {
        decision = { routeKey: request.routeKey, key: request.key, outcome: "skipped", reason: "sender_not_allowed" };
      } else {
        decision = await answer(options, claims, sessionsFile, request, answers, () => save(state.cursor));
      }
      decisions.push(decision);
      seen.add(request.key);
      answers.delete(request.key);
      save(state.cursor);
    }
    gh(options, ["api", "--method", "PATCH", `notifications/threads/${thread.id}`]);
  }

  // The cursor moves past every request listed before, so an answer that is still stored has no request left.
  answers.clear();
  save(started);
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
      for (const decision of await pollGithubOnce(options)) log(JSON.stringify(decision));
    } catch (error) {
      log(`github poll failed: ${error instanceof Error ? error.message : String(error)}`);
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
