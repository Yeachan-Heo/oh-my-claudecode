// Stalled waiters for the team loop (OMC_BG_JOBS_GATE=1): teammates whose directed messages to the leader are still
// undelivered, so the leader must answer them before the turn ends. Read from the mailbox files the team runtime
// writes (.omc/state/team/<team>/mailbox/<worker>.json or .jsonl), without importing the runtime. The delivered rules are
// those of src/team/mailbox-unread.ts (via scripts/lib/team-mail.mjs): `delivered_at`, `deliveredAt` or `delivered` set means
// delivered; `to_worker` or `to`, `from_worker` or `from`; a mailbox is `{messages: []}` or a bare array.
import { existsSync, readdirSync } from "fs";
import { join } from "path";
import {
  LEADER_WORKER,
  MESSAGE_ID,
  TEAM_NAME,
  clearCommand,
  field,
  isDelivered,
  omcPrefix,
  readJson,
  readMailboxMessages,
} from "./team-mail.mjs";

const REQUEST_MAX_CHARS = 120;
const MESSAGE_PLACEHOLDER = "<message_id>";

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
