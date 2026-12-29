// Stalled waiters for the team loop (OMC_BG_JOBS_GATE=1): teammates whose directed messages to the leader are still
// undelivered, so the leader must answer them before the turn ends. Read from the mailbox files the team runtime
// writes (.omc/state/team/<team>/mailbox/<worker>.json or .jsonl), without importing the runtime. The delivered rules are
// those of src/team/mailbox-outstanding.ts: `delivered_at`, `deliveredAt` or `delivered` set means delivered; `to_worker` or
// `to`, `from_worker` or `from`; a mailbox is `{messages: []}` or a bare array.
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

const LEADER_WORKER = "leader-fixed";
const REQUEST_MAX_CHARS = 120;
const TEAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MESSAGE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const MESSAGE_PLACEHOLDER = "<message_id>";

function readJson(path) {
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
function readMailboxMessages(jsonPath) {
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
function field(message, ...names) {
  for (const candidate of names) {
    const value = message[candidate];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/** Whether a mailbox message is already delivered, mirroring isUndelivered in src/team/mailbox-outstanding.ts. */
function isDelivered(message) {
  if (message.delivered === true) return true;
  return [message.delivered_at, message.deliveredAt, message.delivered].some(
    (value) => typeof value === "string" && value.trim() !== "",
  );
}

/** Names of the teams whose manifest makes this session the leader. */
function leaderTeams(omcRoot, sessionId) {
  const teamRoot = join(omcRoot, "state", "team");
  if (!sessionId || !existsSync(teamRoot)) return [];
  return readdirSync(teamRoot).filter((name) => {
    if (!TEAM_NAME.test(name)) return false;
    return readJson(join(teamRoot, name, "manifest.json"))?.leader?.session_id === sessionId;
  });
}

/**
 * Waiters of the leader of this session: one entry per sender and team of an undelivered message addressed to the leader, oldest
 * request first. Each has the age of that request in milliseconds, its text, and the ids of every undelivered message of the sender.
 */
export function stalledWaiters(omcRoot, sessionId, now = Date.now()) {
  const waiting = new Map();
  for (const team of leaderTeams(omcRoot, sessionId)) {
    const messages = readMailboxMessages(join(omcRoot, "state", "team", team, "mailbox", `${LEADER_WORKER}.json`));
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      if (field(message, "to_worker", "to") !== LEADER_WORKER) continue;
      if (isDelivered(message)) continue;
      const from = field(message, "from_worker", "from");
      if (!from) continue;
      const created = Date.parse(message.created_at);
      const at = Number.isFinite(created) ? created : now;
      const key = `${team}\n${from}`;
      const entry = waiting.get(key) ?? { id: from, team, at: Infinity, ask: "", messages: [] };
      waiting.set(key, entry);
      entry.messages.push({ at, messageId: field(message, "message_id", "id") });
      if (at < entry.at) {
        const body = typeof message.body === "string" ? message.body.replace(/\s+/g, " ").trim() : "";
        entry.at = at;
        entry.ask = body.slice(0, REQUEST_MAX_CHARS);
      }
    }
  }
  return [...waiting.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ id, team, at, ask, messages }) => ({
      id,
      ageMs: Math.max(0, now - at),
      ask,
      team,
      messageIds: messages
        .sort((a, b) => a.at - b.at)
        .map((message) => message.messageId)
        .filter((messageId) => MESSAGE_ID.test(messageId)),
    }));
}

/**
 * The `omc` prefix of a worker-facing command, rendered as formatOmcCliInvocation does (src/utils/omc-cli-rendering.ts): `omc` when it
 * is on PATH, else the plugin bridge when CLAUDE_PLUGIN_ROOT is set. A plugin-only install has no global `omc`.
 */
function omcPrefix(env) {
  const lookup = process.platform === "win32" ? "where" : "which";
  if (spawnSync(lookup, ["omc"], { stdio: "ignore", env, windowsHide: true }).status === 0) return "omc";
  const pluginRoot = typeof env.CLAUDE_PLUGIN_ROOT === "string" ? env.CLAUDE_PLUGIN_ROOT.trim() : "";
  return pluginRoot ? 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs' : "omc";
}

/** The command that marks one message of the leader delivered. The caller has checked the team name and the message id. */
function clearCommand(prefix, team, messageId) {
  const input = JSON.stringify({ team_name: team, worker: LEADER_WORKER, message_id: messageId });
  return `${prefix} team api mailbox-mark-delivered --input '${input}' --json`;
}

/** The sentence that says how to clear a waiter's messages; empty when the team or the message ids cannot be quoted safely. */
function clearText(prefix, waiter) {
  if (!TEAM_NAME.test(waiter.team ?? "") || waiter.messageIds.length === 0) return "";
  const [only] = waiter.messageIds;
  if (waiter.messageIds.length === 1) return `; once handled, clear it with \`${clearCommand(prefix, waiter.team, only)}\``;
  const ids = waiter.messageIds.join(", ");
  return `; it has ${waiter.messageIds.length} undelivered messages (ids: ${ids}); once handled, clear each with \`${clearCommand(prefix, waiter.team, MESSAGE_PLACEHOLDER)}\` and its id`;
}

// Wording and the three exits follow oh-my-pi (MIT) packages/coding-agent/src/prompts/system/stalled-waiters.md.
/** Text for the team loop's block reason; empty when nobody waits. `env` is the process environment (for the command prefix). */
export function stalledWaitersNotice(waiters, env = process.env) {
  if (waiters.length === 0) return "";
  const prefix = omcPrefix(env);
  const lines = waiters.map((waiter) => {
    const minutes = Math.floor(waiter.ageMs / 60_000);
    return `- \`${waiter.id}\`, for ${minutes} min: asked "${waiter.ask}"${clearText(prefix, waiter)}`;
  });
  return [
    "These teammates are blocked on you and nothing will wake you when the turn ends:",
    ...lines,
    "Before ending your turn, do one of these for each:",
    "- Do it now.",
    "- Work that waits for a run or a time: run the wait in Bash and do the work there.",
    "- Won't do it? Tell the waiter to go on without it.",
  ].join("\n");
}
