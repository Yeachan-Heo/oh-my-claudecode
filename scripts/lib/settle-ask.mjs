/**
 * Settles the open question of a session from a hook (opt-in: OMC_NOTIFY_OUTBOX=1).
 *
 * src/notifications/open-alerts.ts keeps the record of an open question under <global state>/notify-open. A hook reads
 * only the id of that record. The chat edit happens in a detached child that loads the built module, so the hook never
 * waits for the chat. The question text is neither read here nor passed to a process: the child gets the subject, the
 * outcome and the id, through its argv.
 *
 * dropQueuedIdle removes the idle notices a session queued in the chat queue, by file operations only. Its lock file has
 * the name and the format of src/lib/file-lock.ts, so the queue's worker and this hook exclude each other.
 *
 * Nothing here runs without OMC_NOTIFY_OUTBOX=1, and nothing throws: a failure leaves the hook as it was.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getGlobalOmcStatePath } from "./global-state-root.mjs";

const ALERT_DIR = "notify-open";
const CHAT_SEGMENTS = ["notify-outbox", "chat"];
const OUTCOMES = new Set(["answered", "closed"]);
/** How long dropQueuedIdle waits for an entry's lock, which the queue holds for a few milliseconds at most. */
const LOCK_WAIT_MS = 2_000;
/** A lock this old was left by a process that died. src/lib/file-lock.ts uses the same age. */
const LOCK_STALE_MS = 30_000;
const LOCK_POLL = new Int32Array(new SharedArrayBuffer(4));

function outboxOn() {
  return process.env.OMC_NOTIFY_OUTBOX === "1";
}

/** The plugin root: CLAUDE_PLUGIN_ROOT, else the directory two levels above scripts/lib. */
function pluginRootDir() {
  return process.env.CLAUDE_PLUGIN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function recordFileOf(subject) {
  const name = createHash("sha256").update(subject).digest("hex").slice(0, 32);
  return getGlobalOmcStatePath(ALERT_DIR, `${name}.json`);
}

/** The id of the open question of a subject, or undefined when there is no record or it is not of this version. */
function openQuestionId(subject) {
  let value;
  try {
    value = JSON.parse(readFileSync(recordFileOf(subject), "utf8"));
  } catch {
    return undefined;
  }
  return value?.v === 1 && typeof value.id === "string" && value.id !== "" ? value.id : undefined;
}

/**
 * Starts a detached child that loads the built open-alerts module and closes the question with the given id. The child's
 * stdio is ignored and the child is unref'd, so the hook can exit while it runs.
 */
function startSettleChild(modulePath, args) {
  const source =
    `import(${JSON.stringify(pathToFileURL(modulePath).href)})\n` +
    `  .then(({ settleAlert }) => {\n` +
    `    const { subject, outcome, id } = JSON.parse(process.argv[1]);\n` +
    `    return settleAlert(subject, outcome, { id });\n` +
    `  })\n` +
    `  .catch(() => {});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, JSON.stringify(args)], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
}

/**
 * Closes the open question of a session with the given outcome ("answered" or "closed"). Without an open question, or
 * without the built module, nothing starts. Does not wait for the chat.
 */
export function settleAskFromHook(sessionId, outcome) {
  try {
    if (!outboxOn() || typeof sessionId !== "string" || sessionId === "" || !OUTCOMES.has(outcome)) return;
    const subject = `ask:${sessionId}`;
    const id = openQuestionId(subject);
    if (id === undefined) return;
    const modulePath = join(pluginRootDir(), "dist", "notifications", "open-alerts.js");
    if (!existsSync(modulePath)) return;
    startSettleChild(modulePath, { subject, outcome, id });
  } catch {
    // Advisory: a note that stays as it is never stops the hook.
  }
}

function removeQuietly(file) {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/** Whether a queue file is a v1 idle notice of the session. A file that cannot be read or parsed is not. */
function isIdleEntryOf(file, sessionId) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
  return value?.v === 1 && value.event === "session-idle" && value.ownerSessionId === sessionId;
}

function lockIsStale(lock) {
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Runs fn while holding the lock of a queue file, `<file>.lock`, created exclusively as src/lib/file-lock.ts creates it.
 * Returns false when the lock stays held past LOCK_WAIT_MS, in which case fn does not run.
 */
function withEntryLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, timestamp: Date.now() }), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    if (lockIsStale(lock)) removeQuietly(lock);
    if (Date.now() >= deadline) return false;
    Atomics.wait(LOCK_POLL, 0, 0, 10);
  }
  try {
    fn();
  } finally {
    removeQuietly(lock);
  }
  return true;
}

function dropIdleEntry(file, sessionId) {
  try {
    if (!isIdleEntryOf(file, sessionId)) return;
    withEntryLock(file, () => {
      // Checked again under the lock: the queue may have rewritten the entry since the first look.
      if (isIdleEntryOf(file, sessionId)) removeQuietly(file);
    });
  } catch {
    // Advisory: an idle notice that stays queued is only a late note.
  }
}

/** Removes the idle notices a session queued in the chat queue. Entries of other sessions and other kinds stay. */
export function dropQueuedIdle(sessionId) {
  try {
    if (!outboxOn() || typeof sessionId !== "string" || sessionId === "") return;
    const dir = getGlobalOmcStatePath(...CHAT_SEGMENTS);
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".json")) dropIdleEntry(join(dir, name), sessionId);
    }
  } catch {
    // Advisory: a queued idle notice never blocks a prompt.
  }
}
