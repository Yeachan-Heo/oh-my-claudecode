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
import { deliver, openClaimStore } from "../delivery-claims.js";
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
const LANE_REASONS = new Set(["review_requested", "assign"]);
const SUBJECT_URL = /\/repos\/([^/]+\/[^/]+)\/(issues|pulls)\/(\d+)$/;
/**
 * Splits text into segments of at most `maxBytes` UTF-8 bytes, never inside a character. Empty text has no segments.
 */
export function splitReply(text, maxBytes = REPLY_SEGMENT_BYTES) {
    const segments = [];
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
    if (current !== "")
        segments.push(current);
    return segments;
}
/** True when `text` names `login` as `@login`, case-insensitively, not as part of a longer name. */
export function mentionsLogin(text, login) {
    const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^A-Za-z0-9_-])@${escaped}(?![A-Za-z0-9_-])`, "i").test(text);
}
function isMachineAuthor(login, type) {
    return type === "Bot" || login.endsWith("[bot]");
}
function isAllowed(options, login) {
    const lower = login.toLowerCase();
    return options.allowedLogins.some((allowed) => allowed.toLowerCase() === lower);
}
/** Runs `gh` with the arguments and returns its stdout. Throws, with gh's own message, when gh fails. */
function gh(options, args, input) {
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
function ghJson(options, path) {
    return JSON.parse(gh(options, ["api", path]));
}
/** Every page of a list endpoint, read until a short page. `path` may already carry a query string. */
function ghPages(options, path, perPage = NOTIFICATION_PAGE_SIZE) {
    const separator = path.includes("?") ? "&" : "?";
    const items = [];
    for (let page = 1;; page++) {
        const batch = ghJson(options, `${path}${separator}per_page=${perPage}&page=${page}`);
        items.push(...batch);
        if (batch.length < perPage)
            return items;
    }
}
function readPollState(path) {
    if (!existsSync(path))
        return { cursor: null, seen: [], answers: {} };
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return {
        cursor: typeof parsed.cursor === "string" ? parsed.cursor : null,
        seen: Array.isArray(parsed.seen) ? parsed.seen.filter((key) => typeof key === "string") : [],
        answers: Object.fromEntries(Object.entries(parsed.answers ?? {}).filter(([, text]) => typeof text === "string")),
    };
}
/** The route of a notification's subject: `owner/repo#issue:N` or `owner/repo#pr:N`. Null for other subjects. */
function subjectTarget(thread) {
    const match = SUBJECT_URL.exec(thread.subject.url);
    if (match === null)
        return null;
    const [, repo, collection, digits] = match;
    const number = Number(digits);
    const kind = collection === "pulls" ? "pr" : "issue";
    return { repo, number, routeKey: `${repo}#${kind}:${number}` };
}
/** Comments since the cursor. The bot's own comments are not requests; a comment that names no bot is still one. */
function commentRequests(options, target, since) {
    // Every page is read here: the thread is marked read after these requests are decided, so a page left out would be lost.
    const comments = ghPages(options, `repos/${target.repo}/issues/${target.number}/comments?since=${encodeURIComponent(since)}`, 100);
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
function laneRequest(options, target, thread) {
    const issue = ghJson(options, `repos/${target.repo}/issues/${target.number}`);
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
function promptFor(request) {
    return splitReply(`${request.routeKey} from @${request.sender}:\n${request.text}`)[0] ?? "";
}
/** Runs the turn up to ATTEMPTS times; the first success answers. */
async function runWithAttempts(options, request, sessionsFile) {
    for (let attempt = 1;; attempt++) {
        const run = await runHeadlessTurn({
            routeKey: request.routeKey,
            prompt: promptFor(request),
            cwd: options.cwd,
            sessionsFile,
            claudeCommand: options.claudeCommand,
            allowedTools: options.allowedTools,
        });
        if (run.ok)
            return { ok: true, stdout: run.stdout, attempts: attempt };
        if (attempt === ATTEMPTS)
            return { ok: false, attempts: attempt };
    }
}
/** Posts one comment under a delivery claim: a comment that was started and not confirmed is never posted again. */
function postOnce(options, claims, key, request, body) {
    const path = `repos/${request.repo}/issues/${request.number}/comments`;
    return deliver(claims, key, () => {
        gh(options, ["api", "--method", "POST", path, "--input", "-"], JSON.stringify({ body }));
    }).outcome;
}
async function answer(options, claims, sessionsFile, request, answers, save) {
    const base = { routeKey: request.routeKey, key: request.key };
    // An answer that an interrupted poll began to post is finished, not generated again: its sent segments are not repeated.
    const stored = answers.get(request.key);
    const run = stored === undefined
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
export async function pollGithubOnce(options) {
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
    const save = (cursor) => {
        const next = { cursor, seen: [...seen].slice(-SEEN_LIMIT), answers: Object.fromEntries(answers) };
        atomicWriteJsonSync(statePath, next);
    };
    const threads = ghPages(options, `notifications?since=${encodeURIComponent(since)}`, NOTIFICATION_PAGE_SIZE);
    const decisions = [];
    for (const thread of threads) {
        if (thread.reason !== "mention" && !LANE_REASONS.has(thread.reason))
            continue;
        const target = subjectTarget(thread);
        if (target === null)
            continue;
        const requests = thread.reason === "mention"
            ? commentRequests(options, target, since)
            : [laneRequest(options, target, thread)];
        for (const request of requests) {
            if (seen.has(request.key))
                continue;
            let decision;
            if (!request.explicit && isMachineAuthor(request.sender, request.senderType)) {
                decision = { routeKey: request.routeKey, key: request.key, outcome: "skipped", reason: "machine_author" };
            }
            else if (!isAllowed(options, request.sender)) {
                decision = { routeKey: request.routeKey, key: request.key, outcome: "skipped", reason: "sender_not_allowed" };
            }
            else {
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
export async function runGithubChannel(options, intervalMs, signal, log) {
    while (!signal.aborted) {
        try {
            for (const decision of await pollGithubOnce(options))
                log(JSON.stringify(decision));
        }
        catch (error) {
            log(`github poll failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep(intervalMs, signal);
    }
}
function sleep(ms, signal) {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve();
            return;
        }
        let timer;
        const done = () => {
            if (timer !== undefined)
                clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
        };
        timer = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
    });
}
