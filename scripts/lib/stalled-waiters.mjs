// Worker questions the team leader has not answered, for the leader's Stop (persistent-mode). The questions are read from the
// mailbox files the team runtime writes (.omc/state/team/<team>/mailbox/leader-fixed.json or .jsonl) through team-mail.mjs, without
// importing the runtime. A question holds one Stop: the ids of the questions shown are kept per session, so the next Stop passes
// unless a new question appears.
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "./atomic-write.mjs";
import { renderTeamApiText } from "./team-api-text-command.mjs";
import { LEADER_WORKER, MESSAGE_ID, TEAM_NAME, omcPrefix, openLeaderQuestions, readJson, teamLeaderSession } from "./team-mail.mjs";

const REQUEST_MAX_CHARS = 120;
const ANSWER_PLACEHOLDER = "<answer>";
const GATE_FILE = "team-question-gate.json";
// The session allowlist of persistent-mode, so the session id is safe as a directory name.
const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

/** Names of the teams whose leader is this session. */
function leaderTeams(omcRoot, sessionId) {
  const teamRoot = join(omcRoot, "state", "team");
  if (!sessionId || !existsSync(teamRoot)) return [];
  return readdirSync(teamRoot).filter((name) => TEAM_NAME.test(name) && teamLeaderSession(omcRoot, name) === sessionId);
}

/**
 * Waiters of the leader of this session: one entry per worker with an open question to the leader, oldest question first. Each has the
 * age of its oldest question in milliseconds, the text of its oldest question not in `shown` (the ids already shown; the oldest question
 * when none is shown), and the ids of every open question of the worker.
 */
export function stalledWaiters(omcRoot, sessionId, now = Date.now(), shown = new Set()) {
  const waiting = new Map();
  for (const team of leaderTeams(omcRoot, sessionId)) {
    // openLeaderQuestions is oldest first, so the first question of a worker is its oldest.
    for (const question of openLeaderQuestions(omcRoot, team)) {
      const key = `${team}\n${question.fromWorker}`;
      const ask = question.body.replace(/\s+/g, " ").trim().slice(0, REQUEST_MAX_CHARS);
      const isShown = shown.has(question.messageId);
      let entry = waiting.get(key);
      if (!entry) {
        const created = Date.parse(question.createdAt);
        entry = {
          id: question.fromWorker,
          team,
          at: Number.isFinite(created) ? created : now,
          ask,
          askShown: isShown,
          messageIds: [],
        };
        waiting.set(key, entry);
      } else if (entry.askShown && !isShown) {
        // The oldest question the leader has not been shown yet is the one to ask about.
        entry.ask = ask;
        entry.askShown = false;
      }
      entry.messageIds.push(question.messageId);
    }
  }
  return [...waiting.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ id, team, at, ask, messageIds }) => ({
      id,
      ageMs: Math.max(0, now - at),
      ask,
      team,
      messageIds: messageIds.filter((messageId) => MESSAGE_ID.test(messageId)),
    }));
}

/** The text-form command that answers a waiter: a send-message from the leader, with the answer as the body. */
function answerCommand(prefix, waiter) {
  return renderTeamApiText({
    prefix,
    operation: "send-message",
    input: { team_name: waiter.team, from_worker: LEADER_WORKER, to_worker: waiter.id },
    field: "body",
    text: ANSWER_PLACEHOLDER,
    jsonOutput: true,
  });
}

// Wording and the three exits follow oh-my-pi (MIT) packages/coding-agent/src/prompts/system/stalled-waiters.md.
/** Text for the leader's block reason; empty when nobody waits. `env` is the process environment (for the command prefix). */
export function stalledWaitersNotice(waiters, env = process.env) {
  if (waiters.length === 0) return "";
  const prefix = omcPrefix(env);
  const lines = waiters.flatMap((waiter) => {
    const minutes = Math.floor(waiter.ageMs / 60_000);
    const count = waiter.messageIds.length > 1 ? ` (${waiter.messageIds.length} open questions)` : "";
    return [
      `- \`${waiter.id}\` in team \`${waiter.team}\`, for ${minutes} min: asked "${waiter.ask}"${count}. Answer with:`,
      "```bash",
      answerCommand(prefix, waiter),
      "```",
    ];
  });
  return [
    "These teammates are blocked on you and nothing will wake you when the turn ends:",
    ...lines,
    "Only an answer closes the question.",
    "Before ending your turn, do one of these for each:",
    "- Do it now, then answer.",
    "- Work that waits for a run or a time: run the wait in Bash and do the work there, then answer.",
    "- Won't do it? Tell the waiter to go on without it.",
  ].join("\n");
}

/** Whether `omc team wait` runs for the team: its wait state names a waiter process that still exists. */
function waitRunning(omcRoot, team) {
  const pid = readJson(join(omcRoot, "state", "team", team, "wait-state.json"))?.waiter?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** The question ids already shown in this session. No record (or a path that cannot hold one) gives none; any other read error throws. */
function shownQuestionIds(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  }
  const ids = JSON.parse(text)?.message_ids;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

/**
 * The leader's Stop reminder for the worker questions it has not answered, or null when this Stop is released. `text` is the block reason.
 * Nothing is written here: `commit()` records the questions shown in state/sessions/<session>/team-question-gate.json and returns false
 * when that record cannot be written. `sessionId` is the sanitized session id (the record's directory), `sessionIdRaw` the one the team
 * manifest names. Any error releases the Stop.
 */
export function teamQuestionStopReminder(data, omcRoot, sessionId, sessionIdRaw) {
  try {
    if (data?.stop_hook_active === true) return null;
    if (process.env.OMC_TEAM_WORKER) return null;
    if (process.env.OMC_TEAM_MAIL_REMINDERS === "0") return null;
    if (!sessionId || !SESSION_ID_ALLOWLIST.test(sessionId) || !sessionIdRaw) return null;
    // An assistant that ends with a question is waiting for the user, not for the leader's answer.
    const last = typeof data?.last_assistant_message === "string" ? data.last_assistant_message.trim() : "";
    if (last.endsWith("?")) return null;

    const recordPath = join(omcRoot, "state", "sessions", sessionId, GATE_FILE);
    const shown = new Set(shownQuestionIds(recordPath));
    const fresh = stalledWaiters(omcRoot, sessionIdRaw, Date.now(), shown).filter(
      (waiter) => !waitRunning(omcRoot, waiter.team) && waiter.messageIds.some((id) => !shown.has(id)),
    );
    if (fresh.length === 0) return null;
    const notice = stalledWaitersNotice(fresh);
    if (!notice) return null;
    const recorded = [...new Set([...shown, ...fresh.flatMap((waiter) => waiter.messageIds)])];

    return {
      text: `[TEAM QUESTION] ${notice}`,
      commit: () => {
        try {
          atomicWriteFileSync(recordPath, JSON.stringify({ message_ids: recorded }));
          return true;
        } catch {
          return false;
        }
      },
    };
  } catch {
    return null;
  }
}
