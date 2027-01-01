// Team mailbox and task readers for the hooks: stalled waiters, open leader questions, unread reports, finished results and the
// leader's session. They read the files the team runtime writes (.omc/state/team/<team>/...) without importing the runtime. The
// rules mirror src/team/mailbox-unread.ts and src/team/mailbox-outstanding.ts; keep the two in step.
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

export const LEADER_WORKER = "leader-fixed";
export const TEAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MESSAGE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const TASK_FILE = /^(task-)?(\d{1,20})\.json$/;

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The messages of a worker's mailbox: its `<worker>.json` (the JSON shape, or a bare array) and its legacy `<worker>.jsonl` (one JSON
 * message per line). Both files are read, as mailbox-outstanding.ts counts them.
 */
export function readMailboxMessages(jsonPath) {
  const messages = [];
  if (existsSync(jsonPath)) {
    const parsed = readJson(jsonPath);
    if (Array.isArray(parsed)) messages.push(...parsed);
    else if (Array.isArray(parsed?.messages)) messages.push(...parsed.messages);
  }
  const legacy = `${jsonPath.slice(0, -".json".length)}.jsonl`;
  if (existsSync(legacy)) {
    const byMessageId = new Map();
    const withoutId = [];
    for (const line of readFileSync(legacy, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const id = parsed && typeof parsed === "object" ? field(parsed, "message_id", "id") : "";
        if (id) byMessageId.set(id, parsed);
        else withoutId.push(parsed);
      } catch {
        // a malformed legacy row is skipped, as in mailbox-outstanding.ts
      }
    }
    messages.push(...byMessageId.values(), ...withoutId);
  }
  return messages;
}

/** The first of the alias fields that is a non-empty string, trimmed ("" when none is set). */
export function field(message, ...names) {
  for (const candidate of names) {
    const value = message[candidate];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/** Whether a mailbox message is already delivered, mirroring isUndelivered in src/team/mailbox-unread.ts. */
export function isDelivered(message) {
  if (message.delivered === true) return true;
  return [message.delivered_at, message.deliveredAt, message.delivered].some(
    (value) => typeof value === "string" && value.trim() !== "",
  );
}

/**
 * The `omc` prefix of a worker-facing command, rendered as formatOmcCliInvocation does (src/utils/omc-cli-rendering.ts): `omc` when it
 * is on PATH, else the plugin bridge when CLAUDE_PLUGIN_ROOT is set. A plugin-only install has no global `omc`.
 */
export function omcPrefix(env) {
  const lookup = process.platform === "win32" ? "where" : "which";
  if (spawnSync(lookup, ["omc"], { stdio: "ignore", env, windowsHide: true }).status === 0) return "omc";
  const pluginRoot = typeof env.CLAUDE_PLUGIN_ROOT === "string" ? env.CLAUDE_PLUGIN_ROOT.trim() : "";
  return pluginRoot ? 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs' : "omc";
}

/** The command that marks one message of the leader delivered. The caller has checked the team name and the message id. */
export function clearCommand(prefix, team, messageId) {
  const input = JSON.stringify({ team_name: team, worker: LEADER_WORKER, message_id: messageId });
  return `${prefix} team api mailbox-mark-delivered --input '${input}' --json`;
}

function teamDir(omcRoot, team) {
  return join(omcRoot, "state", "team", team);
}

/** The kind of a message, as messageKind in src/team/mailbox-unread.ts: a valid `kind`, else `ack` when the body starts with ACK, else `report`. */
export function messageKind(message) {
  const kind = typeof message.kind === "string" ? message.kind : "";
  if (kind === "ack" || kind === "report" || kind === "question") return kind;
  return /^ACK\b/.test(typeof message.body === "string" ? message.body : "") ? "ack" : "report";
}

/** Messages sorted oldest first by `key`; a missing or invalid time sorts as the epoch. */
function oldestFirst(items, key) {
  const at = (item) => {
    const time = Date.parse(item[key]);
    return Number.isFinite(time) ? time : 0;
  };
  return [...items].sort((a, b) => at(a) - at(b));
}

/** The leader's mailbox messages addressed to the leader. */
function leaderInbox(omcRoot, team) {
  if (!TEAM_NAME.test(team)) return [];
  return readMailboxMessages(join(teamDir(omcRoot, team), "mailbox", `${LEADER_WORKER}.json`)).filter(
    (message) => message && typeof message === "object" && field(message, "to_worker", "to") === LEADER_WORKER,
  );
}

/** The task files of a team, as parsed objects. A canonical `task-<id>.json` wins over its legacy twin; an unreadable tasks dir gives []. */
function readTasks(omcRoot, team) {
  const dir = join(teamDir(omcRoot, team), "tasks");
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const chosen = new Map();
  for (const name of names) {
    const match = TASK_FILE.exec(name);
    if (!match) continue;
    if (match[1] || !chosen.has(match[2])) chosen.set(match[2], name);
  }
  return [...chosen.values()]
    .map((name) => readJson(join(dir, name)))
    .filter((task) => task && typeof task === "object");
}

/** The names of the team's workers in config.json. */
function workerNames(omcRoot, team) {
  const config = readJson(join(teamDir(omcRoot, team), "config.json"));
  const workers = Array.isArray(config?.workers) ? config.workers : [];
  return new Set(workers.map((worker) => field(worker ?? {}, "name")).filter(Boolean));
}

/**
 * A question to the leader that stays open: not answered, and asked by a worker of the team that still has open work (a worker with
 * no task, or with a task that is neither completed nor failed).
 */
function isOpenQuestion(message, workers, tasks) {
  if (messageKind(message) !== "question") return false;
  if (field(message, "answered_at")) return false;
  const asker = field(message, "from_worker", "from");
  if (!workers.has(asker)) return false;
  const statuses = tasks
    .filter((task) => field(task, "owner") === asker && field(task, "status"))
    .map((task) => field(task, "status"));
  return statuses.length === 0 || statuses.some((status) => status !== "completed" && status !== "failed");
}

function toItem(message) {
  return {
    messageId: field(message, "message_id", "id"),
    fromWorker: field(message, "from_worker", "from"),
    body: typeof message.body === "string" ? message.body : "",
    createdAt: typeof message.created_at === "string" ? message.created_at : "",
  };
}

/** The open questions to the leader of a team, oldest first; `{ messageId, fromWorker, body, createdAt }` each. */
export function openLeaderQuestions(omcRoot, team) {
  const workers = workerNames(omcRoot, team);
  if (workers.size === 0) return [];
  const tasks = readTasks(omcRoot, team);
  return oldestFirst(
    leaderInbox(omcRoot, team).filter((message) => isOpenQuestion(message, workers, tasks)),
    "created_at",
  ).map(toItem);
}

/**
 * The unread reports to the leader of a team, oldest first: undelivered, not an ack, not an open question, and not answered. A question
 * from a worker that has left or finished is an unread report, so it does not vanish unseen.
 */
export function unreadLeaderReports(omcRoot, team) {
  const workers = workerNames(omcRoot, team);
  const tasks = readTasks(omcRoot, team);
  return oldestFirst(
    leaderInbox(omcRoot, team).filter(
      (message) =>
        !isDelivered(message) &&
        messageKind(message) !== "ack" &&
        !field(message, "answered_at") &&
        !isOpenQuestion(message, workers, tasks),
    ),
    "created_at",
  ).map(toItem);
}

/** The completed tasks of a team with a non-empty `result` and a `completed_at`, oldest first: `{ id, completedAt }` each. */
export function finishedResults(omcRoot, team) {
  if (!TEAM_NAME.test(team)) return [];
  return oldestFirst(
    readTasks(omcRoot, team)
      .filter((task) => field(task, "status") === "completed" && field(task, "result") && field(task, "completed_at"))
      .map((task) => ({ id: field(task, "id"), completedAt: field(task, "completed_at") })),
    "completedAt",
  );
}

/** The session that leads a team: config.json `leader_session_id`, else manifest.json `leader.session_id`; "" when neither is set. */
export function teamLeaderSession(omcRoot, team) {
  if (!TEAM_NAME.test(team)) return "";
  const dir = teamDir(omcRoot, team);
  const config = readJson(join(dir, "config.json")) ?? {};
  const manifest = readJson(join(dir, "manifest.json"))?.leader ?? {};
  return field(config, "leader_session_id") || field(manifest, "session_id");
}
