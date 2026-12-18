/**
 * Off-record sessions: a session the user switched with the prompt `omc: off-record` sends nothing out
 * (notifications, Jev requests, the Jev compaction module). `omc: on-record` switches it back. `omc: no-recall` and
 * `omc: help` are read by parseRecordSwitch; the hooks act on them only with the switch on.
 *
 * The switch is the environment variable OMC_OFF_RECORD=1, default off: without it nothing here changes
 * behaviour. Two files carry the state, both written by setOffRecord:
 * - <omc state root>/state/sessions/<session id>/off-record-state.json (isOffRecord, for async readers)
 * - <Jev log directory>/off-record/<session id>, an empty marker (offRecordMarkedSync, for the synchronous
 *   script and the compaction module, which cannot resolve the state root). The Jev log directory is
 *   OMC_JEV_LOG_DIR, else ~/.omc/state/jev: the same directory the compaction module uses as its state directory.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileSync, ensureDirSync } from "./atomic-write.mjs";
import { resolveOmcStateRoot } from "./state-root.mjs";

const OFF_RECORD_STATE_FILE = "off-record-state.json";

// A record command is the first line of a prompt, the word after `omc: ` in any letter case. `off-record`, `on-record`
// and `help` take nothing else on that line; `no-recall` takes the prompt text after it.
const RECORD_LINE = /^omc: (off-record|on-record|help|no-recall)(?=\s|$)/;
const RECORD_COMMAND_OF_WORD = { "off-record": "off", "on-record": "on", help: "help", "no-recall": "no-recall" };

/** Whether the off-record switch (OMC_OFF_RECORD=1) is on. */
export function offRecordSwitchOn(env = process.env) {
  return String(env.OMC_OFF_RECORD ?? "").trim() === "1";
}

/**
 * The record command of a prompt, read from its first line: "off", "on", "no-recall" or "help", else null.
 * `rest` is the prompt text after the command (the rest of the first line and the lines after it).
 */
export function parseRecordSwitch(prompt) {
  const none = { command: null, rest: "" };
  if (typeof prompt !== "string") return none;
  const lines = prompt.split(/\r?\n/);
  const first = lines[0].trim();
  const match = RECORD_LINE.exec(first.toLowerCase());
  if (!match) return none;
  const word = match[1];
  const afterWord = first.slice(match[0].length).trim();
  if (word !== "no-recall" && afterWord !== "") return none;
  return { command: RECORD_COMMAND_OF_WORD[word], rest: [afterWord, ...lines.slice(1)].join("\n").trim() };
}

/** Whether the first line of the prompt is the no-recall command. */
export function isNoRecallPrompt(prompt) {
  return parseRecordSwitch(prompt).command === "no-recall";
}

/** "off" or "on" when the first line of the prompt is the switch command, else undefined. */
export function offRecordCommand(prompt) {
  const { command } = parseRecordSwitch(prompt);
  return command === "off" || command === "on" ? command : undefined;
}

// The session id as a file name, the same rule the compaction module applies (safeName).
function markerName(sessionId) {
  return String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
}

/** The marker file of a session, or undefined when no home directory is known. */
export function offRecordMarkerPath(sessionId, env = process.env) {
  if (!sessionId) return undefined;
  const home = env.OS === "Windows_NT" ? env.USERPROFILE || env.HOME : env.HOME;
  const logDir = env.OMC_JEV_LOG_DIR || (home ? join(home, ".omc", "state", "jev") : undefined);
  return logDir ? join(logDir, "off-record", markerName(sessionId)) : undefined;
}

/** Synchronous egress check for the script channel: the switch is on and the session's marker exists. */
export function offRecordMarkedSync(sessionId, env = process.env) {
  if (!offRecordSwitchOn(env)) return false;
  const path = offRecordMarkerPath(sessionId, env);
  return path !== undefined && existsSync(path);
}

// The session id as a state directory name (the rule of validateSessionId in src/lib/worktree-paths.ts).
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

async function stateFileOf(sessionId, directory) {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) return undefined;
  const omcRoot = await resolveOmcStateRoot(directory);
  return join(omcRoot, "state", "sessions", sessionId, OFF_RECORD_STATE_FILE);
}

/** Whether the session is recorded off-record in its state file. Not gated by the switch. Never throws. */
export async function isOffRecord(sessionId, directory) {
  try {
    const statePath = await stateFileOf(sessionId, directory);
    if (!statePath) return false;
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return parsed?.offRecord === true;
  } catch {
    return false;
  }
}

/**
 * Record the switch for a session: state file and marker. offRecord false removes both.
 * Called by the hook that reads the prompt, before any other hook call of that prompt sends.
 */
export async function setOffRecord({ directory, sessionId, offRecord }, env = process.env) {
  // The marker first: it is what the synchronous readers check, and it does not need the state root.
  const markerPath = offRecordMarkerPath(sessionId, env);
  if (markerPath) {
    if (offRecord) {
      ensureDirSync(dirname(markerPath));
      writeFileSync(markerPath, "");
    } else {
      rmSync(markerPath, { force: true });
    }
  }
  const statePath = await stateFileOf(sessionId, directory);
  if (!statePath) return;
  if (offRecord) {
    ensureDirSync(dirname(statePath));
    atomicWriteFileSync(statePath, JSON.stringify({ offRecord: true, updatedAt: new Date().toISOString() }));
  } else {
    rmSync(statePath, { force: true });
  }
}

/**
 * Whether an event of this session must send nothing: the switch is on and the session is off-record, or the
 * prompt that starts the event is the off-record command. The `on` command itself is not off-record.
 */
export async function isOffRecordEgress({ directory, sessionId, prompt }, env = process.env) {
  if (!offRecordSwitchOn(env)) return false;
  const command = offRecordCommand(prompt);
  if (command === "off") return true;
  if (command === "on") return false;
  return isOffRecord(sessionId, directory);
}
