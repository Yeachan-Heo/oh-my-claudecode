// Worker questions the team leader has not answered, for the leader's Stop (persistent-mode). The questions are read from the
// mailbox files the team runtime writes (.omc/state/team/<team>/mailbox/leader-fixed.json or .jsonl) through team-mail.mjs, without
// importing the runtime. A question holds one Stop: the ids of the questions shown are kept per session, so the next Stop passes
// unless a new question appears.
import { spawnSync } from "child_process";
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
// The start identity the team runtime records for a wait (processStartIdentityForPlatform in src/team/team-owner-epoch.ts).
const START_IDENTITY = /^(linux|win32):[1-9]\d*$|^darwin:[1-9]\d*:\d+$/;
const START_PROBE_TIMEOUT_MS = 1000;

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
      const text = question.body.replace(/\s+/g, " ").trim();
      const askCut = text.length > REQUEST_MAX_CHARS;
      const ask = askCut ? `${text.slice(0, REQUEST_MAX_CHARS)}…` : text;
      const isShown = shown.has(question.messageId);
      let entry = waiting.get(key);
      if (!entry) {
        const created = Date.parse(question.createdAt);
        entry = {
          id: question.fromWorker,
          team,
          at: Number.isFinite(created) ? created : now,
          ask,
          askCut,
          askShown: isShown,
          messageIds: [],
        };
        waiting.set(key, entry);
      } else if (entry.askShown && !isShown) {
        // The oldest question the leader has not been shown yet is the one to ask about.
        entry.ask = ask;
        entry.askCut = askCut;
        entry.askShown = false;
      }
      entry.messageIds.push(question.messageId);
    }
  }
  return [...waiting.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ id, team, at, ask, askCut, messageIds }) => ({
      id,
      ageMs: Math.max(0, now - at),
      ask,
      askCut,
      team,
      messageIds: messageIds.filter((messageId) => MESSAGE_ID.test(messageId)),
    }));
}

/** The command that reads the whole leader mailbox, delivered messages included, to show a question cut in the notice. */
function mailboxCommand(prefix, team) {
  return `${prefix} team api mailbox-list --input '${JSON.stringify({ team_name: team, worker: LEADER_WORKER })}' --json`;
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
      ...(waiter.askCut ? ["The question is cut short. Read it in full with:", "```bash", mailboxCommand(prefix, waiter.team), "```"] : []),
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

/** The start identity of a live process in the format the team runtime records, or null when it cannot be read. */
function liveStartIdentity(pid) {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19] ?? "";
      return /^[1-9]\d*$/.test(ticks) ? `linux:${ticks}` : null;
    }
    if (process.platform === "win32") {
      // A bare name is searched in the working directory first on Windows, and the hook runs in the project.
      const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", windowsHide: true, timeout: START_PROBE_TIMEOUT_MS });
      const ticks = result.status === 0 ? result.stdout.trim() : "";
      return /^[1-9]\d*$/.test(ticks) ? `win32:${ticks}` : null;
    }
    if (process.platform === "darwin") {
      // lstart read in UTC is the epoch second the kernel recorded, whatever the zone of this process.
      const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: START_PROBE_TIMEOUT_MS });
      const time = result.status === 0 ? Date.parse(`${result.stdout.trim()} UTC`) : NaN;
      return Number.isFinite(time) ? `darwin:${Math.floor(time / 1000)}:0` : null;
    }
  } catch {
    // An unreadable identity is unknown, and an unknown identity does not prove the process gone.
  }
  return null;
}

/** Whether a recorded start identity may name the process observed under its pid. A darwin token of zero microseconds is second-resolution. */
function sameStartIdentity(recorded, observed) {
  if (recorded === observed) return true;
  const recordedDarwin = /^darwin:(\d+):(\d+)$/.exec(recorded);
  const observedDarwin = /^darwin:(\d+):(\d+)$/.exec(observed);
  return recordedDarwin !== null && observedDarwin !== null && recordedDarwin[1] === observedDarwin[1]
    && (recordedDarwin[2] === "0" || observedDarwin[2] === "0");
}

/**
 * Whether `omc team wait` runs for the team: its wait state names a waiter process that still exists and still has the start identity the
 * wait recorded. As isWaiterRunning in src/team/team-wait.ts: a wait without a valid identity is not running, and an identity that cannot
 * be read does not prove the process gone.
 */
function waitRunning(omcRoot, team) {
  const waiter = readJson(join(omcRoot, "state", "team", team, "wait-state.json"))?.waiter;
  const pid = waiter?.pid;
  const recorded = waiter?.process_started_at;
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof recorded !== "string" || !START_IDENTITY.test(recorded)) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return false;
  }
  const observed = liveStartIdentity(pid);
  return observed === null || sameStartIdentity(recorded, observed);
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
 * Writes the ids of the team questions shown to the leader to the gate record at `path`. Returns false when the record cannot be written.
 */
export function recordTeamQuestion(path, messageIds) {
  try {
    atomicWriteFileSync(path, JSON.stringify({ message_ids: messageIds }));
    return true;
  } catch {
    return false;
  }
}

/**
 * The leader's Stop reminder for the worker questions it has not answered, or null when this Stop is released. `text` is the block reason.
 * `path` is the gate record (state/sessions/<session>/team-question-gate.json) and `messageIds` the full list of question ids it must hold
 * once the question is shown: the ids shown before and the new ones. Nothing is written here: `commit()` records them and returns false
 * when that record cannot be written. The dispatcher (scripts/stop-dispatch.mjs) records them itself after it prints the answer.
 * `sessionId` is the sanitized session id (the record's directory), `sessionIdRaw` the one the team manifest names. Any error releases
 * the Stop.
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
    // A team with several waiting workers is probed once per Stop, not once per worker.
    const running = new Map();
    const teamRunning = (team) => {
      if (!running.has(team)) running.set(team, waitRunning(omcRoot, team));
      return running.get(team);
    };
    const fresh = stalledWaiters(omcRoot, sessionIdRaw, Date.now(), shown).filter(
      (waiter) => waiter.messageIds.some((id) => !shown.has(id)) && !teamRunning(waiter.team),
    );
    if (fresh.length === 0) return null;
    const notice = stalledWaitersNotice(fresh);
    if (!notice) return null;
    const recorded = [...new Set([...shown, ...fresh.flatMap((waiter) => waiter.messageIds)])];

    return {
      text: `[TEAM QUESTION] ${notice}`,
      path: recordPath,
      messageIds: recorded,
      commit: () => recordTeamQuestion(recordPath, recorded),
    };
  } catch {
    return null;
  }
}
