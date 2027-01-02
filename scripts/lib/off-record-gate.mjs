/**
 * Off-record sessions: a session the user switched with the prompt `omc: off-record` sends nothing out
 * (notifications, Jev requests). `omc: on-record` switches it back. `omc: no-recall` and
 * `omc: help` are read by parseRecordSwitch; the hooks act on them only with the switch on.
 *
 * The switch is OMC_OFF_RECORD=1, or OMC_MEMORY=1 when OMC_OFF_RECORD is unset (scripts/lib/memory-switch.cjs), default off:
 * without it nothing here changes behaviour. The state is one empty marker file per session, <Jev log directory>/off-record/<session id>. The Jev
 * log directory is OMC_JEV_LOG_DIR, else ~/.omc/state/jev: the Jev state directory. The marker depends only on the
 * session id, so every reader finds it whatever the working
 * directory of the hook is. A session without a marker, or without a session id, is on record. A marker that cannot
 * be read is off-record: any error other than "no such file", and "no such file" under a path that has a file as an
 * ancestor (Windows reports that as ENOENT). Switching a session off also leaves an empty trace at
 * <Jev log directory>/off-record-seen/<session id>. `omc: on-record` removes the marker but not the trace, and the
 * autonomous memory skips every session with a trace (or, from before the trace existed, with a marker), so no part of
 * it is read.
 */
import { lstatSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDirSync } from "./atomic-write.mjs";
import { memorySwitch } from "./memory-switch.cjs";

/** Whether the off-record switch is on (OMC_OFF_RECORD=1, or OMC_MEMORY=1 with OMC_OFF_RECORD unset). */
export function offRecordSwitchOn(env = process.env) {
  return memorySwitch("offRecord", env);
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

// The session id as a file name (safeName).
function markerName(sessionId) {
  return String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
}

// The Jev log directory: OMC_JEV_LOG_DIR, else ~/.omc/state/jev. Undefined when neither is known.
function jevLogDirOf(env) {
  const home = env.OS === "Windows_NT" ? env.USERPROFILE || env.HOME : env.HOME;
  return env.OMC_JEV_LOG_DIR || (home ? join(home, ".omc", "state", "jev") : undefined);
}

/** The marker file of a session, or undefined when no session id or no home directory is known. */
export function offRecordMarkerPath(sessionId, env = process.env) {
  if (!sessionId) return undefined;
  const logDir = jevLogDirOf(env);
  return logDir ? join(logDir, "off-record", markerName(sessionId)) : undefined;
}

// The trace of a session that was ever switched off-record. Its own directory: the marker directory keeps only the markers that stand.
function offRecordTracePath(sessionId, env) {
  if (!sessionId) return undefined;
  const logDir = jevLogDirOf(env);
  return logDir ? join(logDir, "off-record-seen", markerName(sessionId)) : undefined;
}

// Whether a marker file stands, or cannot be read. ENOENT means absent, unless an ancestor of the path is a file: the first
// existing ancestor decides then.
function markerStandsSync(path) {
  try {
    // lstat: a dangling link in place of the marker is a marker.
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code !== "ENOENT") return true;
  }
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      return !statSync(dir).isDirectory();
    } catch (error) {
      if (error?.code !== "ENOENT") return true;
    }
    if (dirname(dir) === dir) return false;
  }
}

/** Whether the session's marker stands, whatever the switch says: the reply daemon reads the marker only. */
export function offRecordMarkerExists(sessionId, env = process.env) {
  const path = offRecordMarkerPath(sessionId, env);
  return path !== undefined && markerStandsSync(path);
}

/**
 * Synchronous egress and learning check: the switch is on and the session's marker exists. A marker that cannot be
 * read (a permission error, or a state directory that is a file) counts as present, so nothing is sent or learned.
 */
export function offRecordMarkedSync(sessionId, env = process.env) {
  if (!offRecordSwitchOn(env)) return false;
  const path = offRecordMarkerPath(sessionId, env);
  return path !== undefined && markerStandsSync(path);
}

/**
 * Whether the session was ever switched off-record: its trace or its marker stands, whatever the switch says now. The
 * marker alone covers a session switched off before the trace was written. The autonomous memory reads it and skips the
 * session as a whole. A trace or a marker that cannot be read counts as present.
 */
export function offRecordEverSync(sessionId, env = process.env) {
  const trace = offRecordTracePath(sessionId, env);
  if (trace !== undefined && markerStandsSync(trace)) return true;
  const marker = offRecordMarkerPath(sessionId, env);
  return marker !== undefined && markerStandsSync(marker);
}

function touchSync(path) {
  ensureDirSync(dirname(path));
  writeFileSync(path, "");
}

/**
 * Record the switch for a session. Off needs the switch (OMC_OFF_RECORD=1): without it no file is written. Off writes the
 * trace and then the marker. On removes the marker only: the session is on record for the learner and the senders again,
 * and the trace keeps it out of the autonomous memory. Returns true when the marker now stands as asked, false when it
 * could not be recorded. A write error is thrown to the caller.
 */
export function setOffRecord({ sessionId, offRecord }, env = process.env) {
  const markerPath = offRecordMarkerPath(sessionId, env);
  if (!offRecord) {
    if (markerPath) rmSync(markerPath, { force: true });
    return markerPath !== undefined;
  }
  if (!offRecordSwitchOn(env) || !markerPath) return false;
  // The trace goes first: if the marker cannot be written, the session is still kept out of the autonomous memory.
  touchSync(offRecordTracePath(sessionId, env));
  touchSync(markerPath);
  return true;
}

// The tools that send data out, so an off-record session refuses them (docs/JEV.md, "Off-record sessions").
const OFF_RECORD_EGRESS_TOOLS = new Set([
  // messages and published files
  "telegram_send_file", "message_channel", "room_send", "artifact_publish",
  // search and memory at a remote service
  "semantic_search", "external_memory_search", "external_memory_get", "external_memory_forget",
  // work handed to another agent or machine
  "acp_run", "remote_task", "a2a_send", "a2a_status", "a2a_cancel",
  // actions at a service
  "effect_commit", "ha_call_service", "github_publish", "gitlab_write",
  // X
  "x_read",
  // images, video, music and speech
  "generate_image", "video_generate", "music_generate", "generate_music", "voice_call", "tts",
]);

/**
 * Whether an off-record session refuses the tool, by its name without the `mcp__<server>__` prefix. The PreToolUse hook and the
 * HTTP endpoint (src/tools/http-invoke.ts) both ask here. Every Hindsight tool counts, by its hindsight_ prefix.
 */
export function isOffRecordEgressTool(name) {
  return OFF_RECORD_EGRESS_TOOLS.has(name) || name.startsWith("hindsight_");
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
