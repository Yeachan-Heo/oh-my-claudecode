// Stalled waiters for the team loop (OMC_BG_JOBS_GATE=1): teammates whose directed messages to the leader are still
// undelivered, so the leader must answer them before the turn ends. Read from the mailbox files the team runtime
// writes (.omc/state/team/<team>/mailbox/<worker>.json), without importing the runtime.
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

const LEADER_WORKER = "leader-fixed";
const REQUEST_MAX_CHARS = 120;
const TEAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Names of the teams whose manifest makes this session the leader. */
function leaderTeams(directory, sessionId) {
  const teamRoot = join(directory, ".omc", "state", "team");
  if (!sessionId || !existsSync(teamRoot)) return [];
  return readdirSync(teamRoot).filter((name) => {
    if (!TEAM_NAME.test(name)) return false;
    return readJson(join(teamRoot, name, "manifest.json"))?.leader?.session_id === sessionId;
  });
}

/**
 * Waiters of the leader of this session: one entry per sender of an undelivered message addressed to the leader,
 * oldest request first, with the age of that request in milliseconds.
 */
export function stalledWaiters(directory, sessionId, now = Date.now()) {
  const oldest = new Map();
  for (const team of leaderTeams(directory, sessionId)) {
    const mailbox = readJson(join(directory, ".omc", "state", "team", team, "mailbox", `${LEADER_WORKER}.json`));
    const messages = Array.isArray(mailbox?.messages) ? mailbox.messages : [];
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      if (message.to_worker !== LEADER_WORKER) continue;
      if (typeof message.delivered_at === "string" && message.delivered_at.trim() !== "") continue;
      const from = typeof message.from_worker === "string" ? message.from_worker.trim() : "";
      if (!from) continue;
      const created = Date.parse(message.created_at);
      const at = Number.isFinite(created) ? created : now;
      const known = oldest.get(from);
      if (known === undefined || at < known.at) {
        const body = typeof message.body === "string" ? message.body.replace(/\s+/g, " ").trim() : "";
        oldest.set(from, { id: from, at, ask: body.slice(0, REQUEST_MAX_CHARS) });
      }
    }
  }
  return [...oldest.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ id, at, ask }) => ({ id, ageMs: Math.max(0, now - at), ask }));
}

// Wording and the three exits follow oh-my-pi (MIT) packages/coding-agent/src/prompts/system/stalled-waiters.md.
/** Text for the team loop's block reason; empty when nobody waits. */
export function stalledWaitersNotice(waiters) {
  if (waiters.length === 0) return "";
  const lines = waiters.map((waiter) => {
    const minutes = Math.floor(waiter.ageMs / 60_000);
    return `- \`${waiter.id}\`, for ${minutes} min: asked "${waiter.ask}"`;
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
