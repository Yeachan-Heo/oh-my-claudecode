/* global process */
/**
 * Pending-action entries of the Stream Deck control (ESM).
 *
 * One JSON file per session under <global state>/deck/<session_id>.json names what the session waits for: a permission
 * prompt, a question, or an idle prompt. The hooks write it only while deck.enabled is true in .omc-config.json, and they
 * remove it when the session moves on. `omc deck reply` reads it before it sends any key to the cmux surface.
 *
 * One file holds one pending action per session: a second request in the same session replaces the first. Text in an
 * entry goes through the secret mask (maskSecrets) and the stored secret literals together, so every character either one
 * covers is masked. The host PID comes from resolveHostPid.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { loadSecretLiterals } from './secret-literals.mjs';
import { SECRET_MASK, secretLiteralParts } from './secret-mask.mjs';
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
    (value.question === null || value.question === undefined || typeof value.question === 'string') &&
    (value.tool_input_digest === null || value.tool_input_digest === undefined || typeof value.tool_input_digest === 'string') &&
    (value.answered_at === undefined || typeof value.answered_at === 'string')
  );
}

// The spans of the stored secret literals that do not touch an [REDACTED] token the hook already wrote. A token stays whole,
// so a stored value such as `CTED` cannot cut into it.
function withoutTokenOverlaps(text, parts) {
  if (parts.length === 0) return parts;
  const tokens = [];
  for (let at = text.indexOf(SECRET_MASK); at !== -1; at = text.indexOf(SECRET_MASK, at + SECRET_MASK.length)) {
    tokens.push([at, at + SECRET_MASK.length]);
  }
  if (tokens.length === 0) return parts;
  const kept = [];
  let tokenAt = 0;
  for (const part of parts) {
    const [from, to] = part;
    while (tokenAt < tokens.length && tokens[tokenAt][1] <= from) tokenAt++;
    if (tokenAt < tokens.length && from < tokens[tokenAt][1] && to > tokens[tokenAt][0]) continue;
    kept.push(part);
  }
  return kept;
}

function storedLiteralParts(text, literals) {
  if (literals.length === 0) return [];
  return withoutTokenOverlaps(text, secretLiteralParts(text, literals));
}

// Collapse every whitespace run to one space and keep the original span of each collapsed character.
const WHITESPACE = /\s/;
function collapseWhitespaceWithMap(text) {
  let collapsed = '';
  const starts = [];
  const ends = [];
  for (let i = 0; i < text.length;) {
    if (WHITESPACE.test(text[i])) {
      let end = i + 1;
      while (end < text.length && WHITESPACE.test(text[end])) end++;
      collapsed += ' ';
      starts.push(i);
      ends.push(end);
      i = end;
    } else {
      collapsed += text[i];
      starts.push(i);
      ends.push(i + 1);
      i++;
    }
  }
  return { text: collapsed, starts, ends };
}

// Stored literal spans for screen matching: the literal pass sees the same whitespace equivalence as deckMatchText
// (every whitespace run is one space, line wraps included), and the spans map back to the original text for union masking.
function whitespaceStoredLiteralParts(text, literals) {
  if (literals.length === 0) return [];
  const normalizedLiterals = literals
    .filter((literal) => typeof literal === 'string' && literal.length > 0)
    .map((literal) => literal.replace(/\s+/g, ' '));
  const collapsed = collapseWhitespaceWithMap(text);
  if (collapsed.text.length === 0) return [];
  const parts = [];
  for (const [from, to, replacement] of secretLiteralParts(collapsed.text, normalizedLiterals)) {
    if (from >= to) continue;
    parts.push([collapsed.starts[from], collapsed.ends[to - 1], replacement]);
  }
  return withoutTokenOverlaps(text, parts);
}

/**
 * Text with the credential patterns and the stored secret literals masked on the original text and their union replaced
 * once. Finding both sets of matches before masking keeps a stored literal inside a credential field name (PASS in
 * PASSWORD=...) from hiding the value, and keeps a credential replacement from breaking a stored literal that holds a
 * separator and leaving its tail behind. Existing [REDACTED] tokens stay intact: a stored literal that touches one is left
 * out, so a stored value such as `CTED` cannot cut into a token the hook already masked.
 */
function maskDeckSource(source, literals) {
  const parts = storedLiteralParts(source, literals);
  return parts.length === 0 ? maskSecrets(source) : maskSecrets(source, { extraParts: parts });
}

// The same union for screen matching, with whitespace equivalence applied to the stored-literal pass only. The stored
// question on disk is masked by maskDeckSource above, strictly as before.
function maskDeckMatchSource(source, literals) {
  const parts = whitespaceStoredLiteralParts(source, literals);
  return parts.length === 0 ? maskSecrets(source) : maskSecrets(source, { extraParts: parts });
}

// Masked question text, or null when the secret store cannot be read: a question whose stored literal masking is
// unavailable is refused, not persisted with its raw text. Credential patterns alone do not cover a stored value.
function maskDeckQuestion(text) {
  const source = String(text);
  const { literals, notice } = loadSecretLiterals();
  if (notice !== '') return null;
  return maskDeckSource(source, literals);
}

/** Text as the operator compares it on a screen: secrets masked (stored literals included, with whitespace equivalence across line wraps), whitespace collapsed, ends trimmed. */
export function deckMatchText(text, options = {}) {
  const source = String(text);
  const masked = options.literals === false ? maskSecrets(source) : maskDeckMatchSource(source, loadSecretLiterals().literals);
  return masked.replace(/\s+/g, ' ').trim();
}

/**
 * Digest of a tool input with its keys sorted, so one call gives the same digest in its PermissionRequest and in its PostToolUse.
 * Only the digest is stored: the input itself can hold secrets. Null when there is no input.
 */
function deckInputDigest(toolInput) {
  if (toolInput === undefined || toolInput === null) return null;
  const stable = JSON.stringify(toolInput, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value,
  );
  return createHash('sha256').update(String(stable)).digest('hex');
}

/**
 * Writes the entry of a session while deck.enabled is on. Returns the entry as written, or null when the switch is off, the
 * session id is not safe, or a question cannot be masked because the secret store is unreadable. `toolUseId` is the id of
 * the tool call that waits, when the host passes one. `toolInput` is the input of that call: only its digest is kept.
 */
export function writeDeckEntry({
  sessionId,
  kind,
  toolName = null,
  toolUseId = null,
  toolInput = null,
  question = null,
  env = process.env,
}) {
  if (!deckEnabled()) return null;
  const path = deckEntryPath(sessionId);
  if (!path || !DECK_KINDS.includes(kind)) return null;
  const hasQuestion = typeof question === 'string' && question !== '';
  const maskedQuestion = hasQuestion ? maskDeckQuestion(question) : null;
  if (hasQuestion && maskedQuestion === null) return null;
  const entry = {
    id: randomUUID(),
    kind,
    session_id: sessionId,
    tool_name: toolName,
    tool_use_id: typeof toolUseId === 'string' && toolUseId !== '' ? toolUseId : null,
    tool_input_digest: deckInputDigest(toolInput),
    question: maskedQuestion === null ? null : maskedQuestion.slice(0, QUESTION_MAX_CHARS),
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
 * Whether a finished tool run answers the pending action of an entry. A tool_use_id decides when both sides carry one.
 * Otherwise the tool name must match, and when the entry holds a digest of its tool input, the input must match too: a
 * parallel call of the same tool with other input leaves the entry in place. An idle entry is answered by no tool run.
 */
function toolAnswersEntry(entry, tool) {
  if (entry.kind === 'idle') return false;
  if (tool.toolUseId && entry.tool_use_id) return tool.toolUseId === entry.tool_use_id;
  if (!tool.toolName || tool.toolName !== entry.tool_name) return false;
  return !entry.tool_input_digest || tool.toolInputDigest === entry.tool_input_digest;
}

/**
 * Removes the entry of a session. Without `tool` (a turn-level event: prompt submitted, turn ended, session ended) it always
 * removes the entry. With `tool` ({ toolUseId, toolName, toolInput } of a finished tool run) it removes the entry only when that run
 * answers it, so a parallel tool call cannot clear another pending prompt. Returns true when a file was removed. Never throws.
 */
export function clearDeckEntry(sessionId, tool = null) {
  try {
    const path = deckEntryPath(sessionId);
    if (!path || !existsSync(path)) return false;
    if (tool) {
      const entry = JSON.parse(readFileSync(path, 'utf8'));
      const answered = toolAnswersEntry(entry, {
        toolUseId: tool.toolUseId,
        toolName: tool.toolName,
        toolInputDigest: deckInputDigest(tool.toolInput),
      });
      if (!answered) return false;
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

/**
 * Marks a claimed question as answered by a key and puts it back. The next reply refuses it while the host still waits, and
 * the hooks remove it when the call ends. When the mark cannot be written the claim is removed, so no second key follows.
 */
export function answerDeckEntry(claim) {
  try {
    atomicWriteFileSync(claim.claimPath, `${JSON.stringify({ ...claim.entry, answered_at: new Date().toISOString() }, null, 2)}\n`);
    chmodSync(claim.claimPath, 0o600);
  } catch {
    consumeDeckEntry(claim);
    return;
  }
  releaseDeckEntry(claim);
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
      toolInput: data.tool_input ?? null,
    };
  }
  if (data?.hook_event_name === 'Notification' && (data.notification_type === undefined || data.notification_type === 'idle_prompt')) {
    return { kind: 'idle', toolName: null, toolUseId: null, toolInput: null };
  }
  return null;
}
