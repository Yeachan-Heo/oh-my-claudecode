/**
 * Session recovery records (OMC_RECOVER=1). The hooks write them; `omc recover` (src/features/session-recovery) reads them
 * to find the sessions a restart interrupted and to resume them. Both sides share the paths below, so keep them here.
 *
 * - <globalRoot>/recover/projects.jsonl: one row per project state root, {projectRoot, omcRoot, ts}, without duplicates.
 * - <omcRoot>/state/sessions/<sid>/recover.json: where the session ran and how it was started.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir, uptime } from 'os';
import { dirname, join, resolve } from 'path';

export function recoverEnabled(env = process.env) {
  return env.OMC_RECOVER === '1';
}

/** The machine-wide state root: OMC_STATE_DIR when set, else ~/.omc. Per-project roots sit under it or in the repository. */
export function globalStateRoot(env = process.env) {
  return env.OMC_STATE_DIR ? resolve(env.OMC_STATE_DIR) : join(homedir(), '.omc');
}

/** Seconds since the epoch at which the machine booted. A change between two readings means a restart. */
export function bootTimeNow() {
  return Math.round(Date.now() / 1000 - uptime());
}

export function isSafeSessionId(sid) {
  return typeof sid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(sid);
}

export function sessionDir(omcRoot, sid) {
  return join(omcRoot, 'state', 'sessions', sid);
}

export function recoverRecordPath(omcRoot, sid) {
  return join(sessionDir(omcRoot, sid), 'recover.json');
}

export function recoverIndexPath(globalRoot = globalStateRoot()) {
  return join(globalRoot, 'recover', 'projects.jsonl');
}

export function resumeLogPath(globalRoot = globalStateRoot()) {
  return join(globalRoot, 'recover', 'resumes.jsonl');
}

/** Rows of a JSONL file; a missing file and unparsable lines give no rows. */
export function readJsonLinesFile(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

export function appendJsonLine(path, row) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`, 'utf8');
}

/** Adds the project to the index unless the same project and state root are already there. */
export function recordProject(globalRoot, { projectRoot, omcRoot, ts }) {
  const path = recoverIndexPath(globalRoot);
  const known = readJsonLinesFile(path).some((row) => row.projectRoot === projectRoot && row.omcRoot === omcRoot);
  if (known) return;
  appendJsonLine(path, { projectRoot, omcRoot, ts });
}

export function readRecoverRecord(omcRoot, sid) {
  if (!isSafeSessionId(sid)) return null;
  try {
    const parsed = JSON.parse(readFileSync(recoverRecordPath(omcRoot, sid), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** SessionStart: index the project and write where this session runs. A no-op unless OMC_RECOVER=1. */
export function recordSessionForRecovery({ omcRoot, directory, data, sessionId, env = process.env }) {
  if (!recoverEnabled(env) || !isSafeSessionId(sessionId)) return;
  recordProject(globalStateRoot(env), { projectRoot: directory, omcRoot, ts: new Date().toISOString() });
  mkdirSync(sessionDir(omcRoot, sessionId), { recursive: true });
  writeFileSync(recoverRecordPath(omcRoot, sessionId), `${JSON.stringify({
    cwd: data.cwd || directory,
    transcript_path: data.transcript_path ?? null,
    bootTime: bootTimeNow(),
    permission_mode: data.permission_mode ?? null,
    model: data.model ?? null,
    pluginRoot: env.CLAUDE_PLUGIN_ROOT || null,
  }, null, 2)}\n`, 'utf8');
}
