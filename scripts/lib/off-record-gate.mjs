/**
 * Off-record sessions: a session the user switched with the prompt `omc: off-record` sends nothing out
 * (notifications, Jev requests, the Jev compaction module). `omc: on-record` switches it back. `omc: no-recall` and
 * `omc: help` are read by parseRecordSwitch; the hooks act on them only with the switch on.
 *
 * The switch is the environment variable OMC_OFF_RECORD=1, default off: without it nothing here changes
 * behaviour. The state is one empty marker file per session, <Jev log directory>/off-record/<session id>. The Jev
 * log directory is OMC_JEV_LOG_DIR, else ~/.omc/state/jev: the same directory the compaction module uses as its
 * state directory. The marker depends only on the session id, so every reader finds it whatever the working
 * directory of the hook is. A session without a marker, or without a session id, is on record.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDirSync } from "./atomic-write.mjs";

/** Whether the off-record switch (OMC_OFF_RECORD=1) is on. */
export function offRecordSwitchOn(env = process.env) {
  return String(env.OMC_OFF_RECORD ?? "").trim() === "1";
}

// A record command is the first line of a prompt, the word after `omc: ` in any letter case. `off-record`, `on-record`
// and `help` take nothing else on that line; `no-recall` takes the prompt text after it.
const RECORD_LINE = /^omc: (off-record|on-record|help|no-recall)(?=\s|$)/;
const RECORD_COMMAND_OF_WORD = { "off-record": "off", "on-record": "on", help: "help", "no-recall": "no-recall" };
const OFF_RECORD_PREFIX = "omc: off-record";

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

/**
 * True when the first line starts like the off-record command but is not it (`omc: off-record.`, `omc: off-record please`).
 * Such a prompt records nothing, so the caller says that the switch did not start.
 */
export function offRecordNearMiss(prompt) {
  if (typeof prompt !== "string" || offRecordCommand(prompt) !== undefined) return false;
  return prompt.split(/\r?\n/, 1)[0].trim().toLowerCase().startsWith(OFF_RECORD_PREFIX);
}

// The session id as a file name, the same rule the compaction module applies (safeName).
function markerName(sessionId) {
  return String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
}

/** The marker file of a session, or undefined when no session id or no home directory is known. */
export function offRecordMarkerPath(sessionId, env = process.env) {
  if (!sessionId) return undefined;
  const home = env.OS === "Windows_NT" ? env.USERPROFILE || env.HOME : env.HOME;
  const logDir = env.OMC_JEV_LOG_DIR || (home ? join(home, ".omc", "state", "jev") : undefined);
  return logDir ? join(logDir, "off-record", markerName(sessionId)) : undefined;
}

/** Synchronous egress check: the switch is on and the session's marker exists. */
export function offRecordMarkedSync(sessionId, env = process.env) {
  if (!offRecordSwitchOn(env)) return false;
  const path = offRecordMarkerPath(sessionId, env);
  return path !== undefined && existsSync(path);
}

/**
 * Record the switch for a session by writing or removing its marker. Off needs the switch (OMC_OFF_RECORD=1): without
 * it no file is written. On always removes the marker, so a session switched back on stays on record even when the
 * switch is unset later. Returns true when the marker now stands as asked, false when it could not be recorded.
 * A write error is thrown to the caller.
 */
export function setOffRecord({ sessionId, offRecord }, env = process.env) {
  const markerPath = offRecordMarkerPath(sessionId, env);
  if (!offRecord) {
    if (markerPath) rmSync(markerPath, { force: true });
    return markerPath !== undefined;
  }
  if (!offRecordSwitchOn(env) || !markerPath) return false;
  ensureDirSync(dirname(markerPath));
  writeFileSync(markerPath, "");
  return true;
}

/**
 * Whether an event of this session must send nothing: the switch is on and the session is off-record, or the
 * prompt that starts the event is the off-record command. The `on` command itself is not off-record.
 */
export function isOffRecordEgress({ sessionId, prompt }, env = process.env) {
  if (!offRecordSwitchOn(env)) return false;
  const command = offRecordCommand(prompt);
  if (command === "off") return true;
  if (command === "on") return false;
  return offRecordMarkedSync(sessionId, env);
}
