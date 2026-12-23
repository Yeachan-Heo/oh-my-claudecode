/**
 * Off-record sessions: a session the user switched with the prompt `omc: off-record` sends nothing out
 * (notifications, Jev requests, the Jev compaction module). `omc: on-record` switches it back.
 *
 * The switch is the environment variable OMC_OFF_RECORD=1, default off: without it nothing here changes
 * behaviour. The state is one empty marker file per session, <Jev log directory>/off-record/<session id>. The Jev
 * log directory is OMC_JEV_LOG_DIR, else ~/.omc/state/jev: the same directory the compaction module uses as its
 * state directory. The marker depends only on the session id, so every reader finds it whatever the working
 * directory of the hook is. A session without a marker, or without a session id, is on record.
 */
import { lstatSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDirSync } from "./atomic-write.mjs";

const OFF_RECORD_PREFIX = "omc: off-record";
const ON_RECORD_PREFIX = "omc: on-record";

/** Whether the off-record switch (OMC_OFF_RECORD=1) is on. */
export function offRecordSwitchOn(env = process.env) {
  return String(env.OMC_OFF_RECORD ?? "").trim() === "1";
}

/** "off" or "on" when the first line of the prompt is the switch command, else undefined. */
export function offRecordCommand(prompt) {
  if (typeof prompt !== "string") return undefined;
  const firstLine = prompt.split(/\r?\n/, 1)[0].trim();
  if (firstLine === OFF_RECORD_PREFIX) return "off";
  if (firstLine === ON_RECORD_PREFIX) return "on";
  return undefined;
}

/**
 * True when the first line starts like the off-record command but is not it (`omc: off-record.`, another letter case). Such a
 * prompt records nothing, so the caller says that the switch did not start.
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

/**
 * Synchronous egress check: the switch is on and the session's marker is present. The entry is looked up with lstat, so a
 * dangling symlink counts as present. Only a path that is absent (ENOENT, or a parent that is not a directory) is on record;
 * any other failure to read the entry counts as off-record.
 */
export function offRecordMarkedSync(sessionId, env = process.env) {
  if (!offRecordSwitchOn(env)) return false;
  const path = offRecordMarkerPath(sessionId, env);
  if (path === undefined) return false;
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return error?.code !== "ENOENT" && error?.code !== "ENOTDIR";
  }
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
