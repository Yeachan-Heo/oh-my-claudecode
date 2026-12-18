/* global process */
/**
 * Pending-action entries of the Stream Deck control (ESM).
 *
 * One JSON file per session under <global state>/deck/<session_id>.json names what the session waits for: a permission
 * prompt, a question, or an idle prompt. The hooks write it only while deck.enabled is true in .omc-config.json, and they
 * remove it when the session moves on. `omc deck reply` reads it before it sends any key to the cmux surface.
 *
 * Text in an entry goes through the secret mask (maskSecrets). The host PID comes from resolveHostPid.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { resolveHostPid } from './session-owner.mjs';

export const DECK_KINDS = ['permission', 'question', 'idle'];
const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const QUESTION_MAX_CHARS = 2000;

/** The switch deck.enabled in .omc-config.json (default off). A bad config reads as off. */
export function deckEnabled() {
  try {
    const path = join(getClaudeConfigDir(), '.omc-config.json');
    if (!existsSync(path)) return false;
    return JSON.parse(readFileSync(path, 'utf8'))?.deck?.enabled === true;
  } catch {
    return false;
  }
}

/** The entry file of a session, or null for an id that is not safe as a file name. */
export function deckEntryPath(sessionId) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID.test(sessionId)) return null;
  return getGlobalOmcStatePath('deck', `${sessionId}.json`);
}

/** The entry of a session, or null when there is none or it cannot be read. */
export function readDeckEntry(sessionId) {
  const path = deckEntryPath(sessionId);
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Every CMUX_* variable of an environment, by name. */
export function cmuxVariables(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('CMUX_')));
}

/**
 * Writes the entry of a session while deck.enabled is on. Returns the entry as written, or null when the switch is off or
 * the session id is not safe.
 */
export function writeDeckEntry({ sessionId, kind, toolName = null, question = null, env = process.env }) {
  if (!deckEnabled()) return null;
  const path = deckEntryPath(sessionId);
  if (!path || !DECK_KINDS.includes(kind)) return null;
  const entry = {
    id: randomUUID(),
    kind,
    session_id: sessionId,
    tool_name: toolName,
    question: typeof question === 'string' && question !== '' ? maskSecrets(question).slice(0, QUESTION_MAX_CHARS) : null,
    cmux: cmuxVariables(env),
    host_pid: resolveHostPid(env),
    created_at: new Date().toISOString(),
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, `${JSON.stringify(entry, null, 2)}\n`);
  return entry;
}

/** Removes the entry of a session. Returns true when a file was removed. Never throws. */
export function clearDeckEntry(sessionId) {
  try {
    const path = deckEntryPath(sessionId);
    if (!path || !existsSync(path)) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The pending action a hook event names: a permission request, or an idle prompt Notification. Null for any other event. */
export function deckEventForHook(data) {
  if (data?.hook_event_name === 'PermissionRequest') {
    return { kind: 'permission', toolName: typeof data.tool_name === 'string' ? data.tool_name : null };
  }
  if (data?.hook_event_name === 'Notification' && (data.notification_type === undefined || data.notification_type === 'idle_prompt')) {
    return { kind: 'idle', toolName: null };
  }
  return null;
}
