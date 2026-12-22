/* global process */
/**
 * Pending-action entries of the Stream Deck control (ESM).
 *
 * One JSON file per session under <global state>/deck/<session_id>.json names what the session waits for: a permission
 * prompt, a question, or an idle prompt. The hooks write it only while deck.enabled is true in .omc-config.json, and they
 * remove it when the session moves on. `omc deck reply` reads it before it sends any key to the cmux surface.
 *
 * One file holds one pending action per session: a second request in the same session replaces the first. Text in an
 * entry goes through the secret mask (maskSecrets). The host PID comes from resolveHostPid.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { resolveHostPid } from './session-owner.mjs';

export const DECK_KINDS = ['permission', 'question', 'idle'];
// The only CMUX_* variables an entry keeps: the reply path reads these two and nothing else from the hook environment.
const CMUX_ENTRY_VARIABLES = ['CMUX_SURFACE_ID', 'CMUX_WORKSPACE_ID'];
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

/** The CMUX_* variables an entry keeps: the surface and the workspace of the hook environment, nothing else. */
export function cmuxVariables(env) {
  return Object.fromEntries(
    CMUX_ENTRY_VARIABLES.filter((name) => typeof env[name] === 'string').map((name) => [name, env[name]]),
  );
}

/** True when a parsed entry has the shape the readers rely on. A file from another version or a hand edit may not. */
export function isDeckEntry(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof value.id === 'string' &&
    DECK_KINDS.includes(value.kind) &&
    typeof value.session_id === 'string' &&
    typeof value.created_at === 'string' &&
    (value.tool_name === null || value.tool_name === undefined || typeof value.tool_name === 'string') &&
    (value.question === null || value.question === undefined || typeof value.question === 'string')
  );
}

/** Text as the operator compares it on a screen: secrets masked, runs of whitespace collapsed, ends trimmed. */
export function deckMatchText(text) {
  return maskSecrets(String(text)).replace(/\s+/g, ' ').trim();
}

/**
 * Writes the entry of a session while deck.enabled is on. Returns the entry as written, or null when the switch is off or
 * the session id is not safe. `toolUseId` is the id of the tool call that waits, when the host passes one.
 */
export function writeDeckEntry({ sessionId, kind, toolName = null, toolUseId = null, question = null, env = process.env }) {
  if (!deckEnabled()) return null;
  const path = deckEntryPath(sessionId);
  if (!path || !DECK_KINDS.includes(kind)) return null;
  const entry = {
    id: randomUUID(),
    kind,
    session_id: sessionId,
    tool_name: toolName,
    tool_use_id: typeof toolUseId === 'string' && toolUseId !== '' ? toolUseId : null,
    question: typeof question === 'string' && question !== '' ? maskSecrets(question).slice(0, QUESTION_MAX_CHARS) : null,
    cmux: cmuxVariables(env),
    host_pid: resolveHostPid(env),
    created_at: new Date().toISOString(),
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, `${JSON.stringify(entry, null, 2)}\n`);
  chmodSync(path, 0o600);
  return entry;
}

/**
 * Whether a finished tool run answers the pending action of an entry. A tool_use_id decides when both sides carry one;
 * otherwise the tool name does. An idle entry is answered by no tool run.
 */
function toolAnswersEntry(entry, tool) {
  if (entry.kind === 'idle') return false;
  if (tool.toolUseId && entry.tool_use_id) return tool.toolUseId === entry.tool_use_id;
  return Boolean(tool.toolName) && tool.toolName === entry.tool_name;
}

/**
 * Removes the entry of a session. Without `tool` (a turn-level event: prompt submitted, turn ended, session ended) it always
 * removes the entry. With `tool` ({ toolUseId, toolName } of a finished tool run) it removes the entry only when that run
 * answers it, so a parallel tool call cannot clear another pending prompt. Returns true when a file was removed. Never throws.
 */
export function clearDeckEntry(sessionId, tool = null) {
  try {
    const path = deckEntryPath(sessionId);
    if (!path || !existsSync(path)) return false;
    if (tool) {
      const entry = JSON.parse(readFileSync(path, 'utf8'));
      if (!toolAnswersEntry(entry, tool)) return false;
    }
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Takes the entry of a session out of its file, so that one reply at a time can answer it: a second claim finds no file.
 * Returns the claim with the entry as read from the claimed file (it may be invalid), or null when there is no entry.
 */
export function claimDeckEntry(sessionId) {
  const path = deckEntryPath(sessionId);
  if (!path) return null;
  const claimPath = `${path}.claim-${randomUUID()}`;
  try {
    renameSync(path, claimPath);
  } catch {
    return null;
  }
  let entry = null;
  try {
    entry = JSON.parse(readFileSync(claimPath, 'utf8'));
  } catch {
    entry = null;
  }
  return { path, claimPath, entry };
}

/** Puts a claimed entry back into its file. A newer entry written meanwhile keeps the file name, and the claim is dropped. */
export function releaseDeckEntry(claim) {
  try {
    linkSync(claim.claimPath, claim.path);
  } catch {
    // A newer entry holds the file name, or the link failed: the claim is dropped either way, so no key is sent for it.
  }
  consumeDeckEntry(claim);
}

/** Removes a claimed entry: its action was answered, or the host shows it is no longer waiting. */
export function consumeDeckEntry(claim) {
  try {
    unlinkSync(claim.claimPath);
  } catch {
    // Already removed.
  }
}

/** The pending action a hook event names: a permission request, or an idle prompt Notification. Null for any other event. */
export function deckEventForHook(data) {
  // AskUserQuestion is answered by the question entry that PreToolUse writes. Its permission dialog must not replace that entry.
  if (data?.hook_event_name === 'PermissionRequest' && data.tool_name !== 'AskUserQuestion') {
    return {
      kind: 'permission',
      toolName: typeof data.tool_name === 'string' ? data.tool_name : null,
      toolUseId: typeof data.tool_use_id === 'string' ? data.tool_use_id : null,
    };
  }
  if (data?.hook_event_name === 'Notification' && (data.notification_type === undefined || data.notification_type === 'idle_prompt')) {
    return { kind: 'idle', toolName: null, toolUseId: null };
  }
  return null;
}
