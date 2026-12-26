/* global process */
// Limit on the background tasks of a session (opt-in: permissions.maxBackgroundTasks in a config file, or OMC_MAX_BACKGROUND_TASKS, which wins).
// PreToolUse (scripts/pre-tool-enforcer.mjs) takes a slot for each run_in_background Bash, Task or Agent call and refuses the call when the
// slots are full. SubagentStop (scripts/subagent-tracker.mjs) frees the oldest agent slot. Stop (scripts/persistent-mode.mjs) frees the bash
// slots the host no longer lists as running. Every slot expires after BACKGROUND_SLOT_TTL_MS, so a task whose end is never reported cannot
// hold the session forever.
// One file per session: <omcRoot>/state/sessions/<session>/background-tasks.json, a JSON array, oldest first.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripJsoncComments } from './agent-model-config.mjs';
import { sessionDirPath } from './agent-result-store.mjs';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';

export const BACKGROUND_LIMIT_KEY = 'permissions.maxBackgroundTasks';
export const BACKGROUND_LIMIT_ENV = 'OMC_MAX_BACKGROUND_TASKS';
/** The largest limit taken, as the config loader takes it. */
export const BACKGROUND_LIMIT_MAX = 50;
/** A slot held this long is released whatever the host reports. */
export const BACKGROUND_SLOT_TTL_MS = 30 * 60 * 1000;
export const BACKGROUND_TASKS_FILE = 'background-tasks.json';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function validLimit(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= BACKGROUND_LIMIT_MAX ? value : null;
}

// The user config file as the scripts read it (scripts/lib/external-llm.mjs).
function userConfigFile(env) {
  const configDir = process.platform === 'win32'
    ? env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(configDir, 'claude-omc', 'config.jsonc');
}

// The limit one config file sets, or null. The file is read raw: a file that cannot be read or parsed sets nothing.
function fileLimit(path) {
  if (!existsSync(path)) return null;
  try {
    return validLimit(JSON.parse(stripJsoncComments(readFileSync(path, 'utf8')))?.permissions?.maxBackgroundTasks);
  } catch {
    return null;
  }
}

/**
 * The limit and the key that sets it, or null when no limit is set. The variable wins over the files. The project config (CLAUDE_PROJECT_DIR,
 * `cwd`, the process directory) wins over the user config, as in the config loader. A value the loader does not take (not an integer from 1
 * to 50) sets nothing.
 */
export function backgroundTaskLimit(cwd, env = process.env) {
  const raw = env[BACKGROUND_LIMIT_ENV];
  const fromEnv = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? validLimit(Number(raw)) : null;
  if (fromEnv !== null) return { limit: fromEnv, key: BACKGROUND_LIMIT_ENV };
  for (const dir of [env.CLAUDE_PROJECT_DIR, cwd, process.cwd()].filter(Boolean)) {
    const limit = fileLimit(join(dir, '.claude', 'omc.jsonc'));
    if (limit !== null) return { limit, key: BACKGROUND_LIMIT_KEY };
  }
  const limit = fileLimit(userConfigFile(env));
  return limit === null ? null : { limit, key: BACKGROUND_LIMIT_KEY };
}

// The state file of a session, or undefined when the session id is not safe for a directory name.
function stateFile(omcRoot, sessionId) {
  return sessionDirPath(omcRoot, sessionId, BACKGROUND_TASKS_FILE);
}

// A file that cannot be read or parsed holds no slots, so the call passes.
function readSlots(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(isSlot) : [];
  } catch {
    return [];
  }
}

function isSlot(slot) {
  return slot !== null && typeof slot === 'object' && typeof slot.id === 'string' && typeof slot.at === 'number' && Number.isFinite(slot.at);
}

function isLive(slot, now) {
  return now - slot.at < BACKGROUND_SLOT_TTL_MS;
}

function writeSlots(file, slots) {
  atomicWriteFileSync(file, JSON.stringify(slots, null, 2));
}

// The slot a call takes: a background Bash call (kind 'bash', with the SHA-256 of the whole command, the key the host's list is matched by)
// or a background Task or Agent call (kind 'agent'). Null for any other call.
function backgroundCallOf(toolName, toolInput) {
  if (!toolInput || toolInput.run_in_background !== true) return null;
  if (toolName === 'Bash') return typeof toolInput.command === 'string' ? { kind: 'bash', sha: sha256(toolInput.command) } : null;
  if (toolName === 'Task' || toolName === 'Agent') return { kind: 'agent' };
  return null;
}

/**
 * Takes a slot for a background call of the session. Returns { taken: true } when the slot is recorded, { taken: false, count, limit, key }
 * when the live slots already fill the limit, and null when nothing is recorded (not a background call, an unsafe session id or a busy
 * lock): the call then passes.
 */
export function takeBackgroundSlot({ omcRoot, sessionId, setting, toolName, toolInput, toolUseId }, now = Date.now()) {
  const call = backgroundCallOf(toolName, toolInput);
  if (call === null) return null;
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined) return null;
  mkdirSync(dirname(file), { recursive: true });
  const locked = withStateFileLockSync(file, () => {
    const live = readSlots(file).filter((slot) => isLive(slot, now));
    if (live.length >= setting.limit) return { taken: false, count: live.length, limit: setting.limit, key: setting.key };
    const slot = {
      id: toolUseId ?? randomUUID(),
      kind: call.kind,
      ...(call.sha === undefined ? {} : { sha: call.sha }),
      at: now,
    };
    writeSlots(file, [...live, slot]);
    return { taken: true };
  });
  return locked.acquired ? locked.value : null;
}

/**
 * Frees the oldest live agent slot: a subagent that stopped no longer runs its background call. The record does not link a slot to its agent,
 * so the count is what is kept, not which slot goes. Also drops expired slots. Writes only when something changes.
 */
export function releaseAgentSlot(omcRoot, sessionId, now = Date.now()) {
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined || !existsSync(file)) return;
  withStateFileLockSync(file, () => {
    const slots = readSlots(file);
    const oldestAgent = slots.find((slot) => slot.kind === 'agent' && isLive(slot, now));
    const kept = slots.filter((slot) => slot !== oldestAgent && isLive(slot, now));
    if (kept.length !== slots.length) writeSlots(file, kept);
  });
}

/**
 * Keeps the bash slots the host still lists as running (by id, or by the SHA-256 of the command) and frees the others. Agent slots stay until
 * their SubagentStop or their expiry. A payload with no task list (not an array) changes nothing.
 */
export function reconcileWithHost(omcRoot, sessionId, hostTasks, now = Date.now()) {
  if (!Array.isArray(hostTasks)) return;
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined || !existsSync(file)) return;
  withStateFileLockSync(file, () => {
    const slots = readSlots(file);
    const running = hostTasks.filter((task) => task?.status === 'running' && typeof task.id === 'string');
    const confirmed = new Set();
    const kept = slots.filter((slot) => {
      if (!isLive(slot, now)) return false;
      if (slot.kind === 'agent') return true;
      const host = running.find((task) => !confirmed.has(task.id) && (
        task.id === slot.id || (typeof task.command === 'string' && sha256(task.command) === slot.sha)
      ));
      if (host === undefined) return false;
      confirmed.add(host.id);
      return true;
    });
    if (kept.length !== slots.length) writeSlots(file, kept);
  });
}
