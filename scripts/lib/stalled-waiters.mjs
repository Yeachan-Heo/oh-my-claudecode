// Stalled waiters for the team loop (OMC_BG_JOBS_GATE=1): teammates whose directed messages to the leader are still
// undelivered, so the leader must answer them before the turn ends. Read from the mailbox files the team runtime
// writes (.omc/state/team/<team>/mailbox/<worker>.json or .jsonl), without importing the runtime. The delivered rules are
// those of src/team/mailbox-outstanding.ts: `delivered_at`, `deliveredAt` or `delivered` set means delivered; `to_worker` or
// `to`, `from_worker` or `from`; a mailbox is `{messages: []}` or a bare array.
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

const LEADER_WORKER = "leader-fixed";
const REQUEST_MAX_CHARS = 120;
const TEAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MESSAGE_ID = /^[A-Za-z0-9._:-]{1,200}$/;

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
    for (const line of readFileSync(legacy, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        messages.push(JSON.parse(trimmed));
      } catch {
        // a malformed legacy row is skipped, as in mailbox-outstanding.ts
      }
    }
  }
  return messages;
}

/** The first of the alias fields that is set, as a trimmed string ("" when it is not a string). */
function field(message, ...names) {
  const name = names.find((candidate) => message[candidate] !== undefined && message[candidate] !== null);
  return name === undefined || typeof message[name] !== "string" ? "" : message[name].trim();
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
 * Waiters of the leader of this session: one entry per sender of an undelivered message addressed to the leader,
 * oldest request first, with the age of that request in milliseconds, the team and the id of that oldest message.
 */
export function stalledWaiters(omcRoot, sessionId, now = Date.now()) {
  const oldest = new Map();
  for (const team of leaderTeams(omcRoot, sessionId)) {
    const messages = readMailboxMessages(join(omcRoot, "state", "team", team, "mailbox", `${LEADER_WORKER}.json`));
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      if (field(message, "to_worker", "to") !== LEADER_WORKER) continue;
      const delivered = field(message, "delivered_at", "deliveredAt", "delivered");
      if (delivered !== "") continue;
      const from = field(message, "from_worker", "from");
      if (!from) continue;
      const created = Date.parse(message.created_at);
      const at = Number.isFinite(created) ? created : now;
      const known = oldest.get(from);
      if (known === undefined || at < known.at) {
        const body = typeof message.body === "string" ? message.body.replace(/\s+/g, " ").trim() : "";
        const messageId = field(message, "message_id", "id");
        oldest.set(from, { id: from, at, ask: body.slice(0, REQUEST_MAX_CHARS), team, messageId });
      }
    }
  }
  return [...oldest.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ id, at, ask, team, messageId }) => ({ id, ageMs: Math.max(0, now - at), ask, team, messageId }));
}

/** The command that marks a waiter's message delivered, or "" when the team or the message id cannot be quoted safely. */
function clearCommand(waiter) {
  if (!TEAM_NAME.test(waiter.team ?? "") || !MESSAGE_ID.test(waiter.messageId ?? "")) return "";
  const input = JSON.stringify({ team_name: waiter.team, worker: LEADER_WORKER, message_id: waiter.messageId });
  return `omc team api mailbox-mark-delivered --input '${input}' --json`;
}

// Wording and the three exits follow oh-my-pi (MIT) packages/coding-agent/src/prompts/system/stalled-waiters.md.
/** Text for the team loop's block reason; empty when nobody waits. */
export function stalledWaitersNotice(waiters) {
  if (waiters.length === 0) return "";
  const lines = waiters.map((waiter) => {
    const minutes = Math.floor(waiter.ageMs / 60_000);
    const clear = clearCommand(waiter);
    const tail = clear ? `; once handled, clear it with \`${clear}\`` : "";
    return `- \`${waiter.id}\`, for ${minutes} min: asked "${waiter.ask}"${tail}`;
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
