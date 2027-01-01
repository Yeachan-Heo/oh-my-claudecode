/**
 * Channel stream, hook side. A turn leaves JSON rows for the reply daemon
 * (src/notifications/channel-stream.ts), which draws the progress draft and
 * sends the text blocks to the chat. Hooks only append rows here; the daemon
 * does the sending. Everything is off unless OMC_CHANNEL_STREAM names a flag
 * (progress, blocks, typing).
 *
 * Files: <project OMC root>/state/sessions/<id>/progress.jsonl, rotated to
 * progress.jsonl.1 at 256 KB, one row at most 2 KB. The pointer
 * <global OMC state root>/channel-stream/<id>.json names that progress file,
 * the project and the pane, so the daemon finds a session it was never told of.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isOffRecordEgress, offRecordMarkerExists } from './off-record-gate.mjs';
import { describeTurnFailure } from './turn-failure.mjs';

// Literal dist paths, checked by scripts/plugin-shipping-surface.mjs.
const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
const { getOmcRoot } = await import(pathToFileURL(join(PACKAGE_ROOT, '..', '..', 'dist', 'lib', 'worktree-paths.js')).href);
const { getGlobalOmcStateRoot } = await import(pathToFileURL(join(PACKAGE_ROOT, '..', '..', 'dist', 'utils', 'paths.js')).href);
const { redactTokens } = await import(pathToFileURL(join(PACKAGE_ROOT, '..', '..', 'dist', 'notifications', 'redact.js')).href);

export const CHANNEL_STREAM_FLAGS = ['progress', 'blocks', 'typing'];
export const PROGRESS_ROW_MAX_BYTES = 2048;
export const PROGRESS_ROTATE_BYTES = 256 * 1024;

const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TOOL_ARG_MAX = 120;
const TOOL_NAME_MAX = 64;
const ERROR_MAX = 120;
const FAILURE_MAX = 240;
const TEXT_MAX = 1500;
const FIELD_MAX = { tool: TOOL_NAME_MAX, arg: TOOL_ARG_MAX, text: TEXT_MAX, error: ERROR_MAX, failure: FAILURE_MAX };
// Secrets in a tool argument that the token rules do not match: a password in a URL, the user:password of curl -u, a
// password flag, and a KEY=value assignment whose name says it holds a secret. The name stays; the value is masked.
const ARG_SECRET_RULES = [
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1****@'],
  [/(\s-u\s+)(?=\S*:)\S+/g, '$1****'],
  [/(\s--user(?:=|\s+))(?=\S*:)\S+/g, '$1****'],
  [/(\s--?(?:password|passwd|token|secret|api-key)[= ]?)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1****'],
  [/(\bsshpass\s+-p\s*)(?:"[^"]*"|'[^']*'|\S+)/g, '$1****'],
  [/(\bX-API-Key:\s*)[^\s"']+/gi, '$1****'],
  [/(\s-p)(?=\S)\S+/g, '$1****'],
  [/\b([A-Za-z_][A-Za-z0-9_]*(?:PASSWORD|PASS|SECRET|TOKEN|API_?KEY|PW)[A-Za-z0-9_]*=)((?=\S)(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])*\S*)/gi, '$1****'],
];
// A login command takes its password after -p, with a space: docker or podman login, mysql, sshpass. Only a command segment that
// starts with one of them is checked, so docker run -p 80:80 and mkdir -p src keep their arguments.
// Before the command may stand sudo, NAME=value assignments and docker's global options (--config /tmp/d), with quoted words.
// Its alternatives never match the same character: an overlap makes the match time double with every quoted string.
const SHELL_WORD = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'])`;
const LOGIN_COMMAND = new RegExp(
  String.raw`^\s*(?:(?:sudo|[A-Za-z_]\w*=${SHELL_WORD}*)\s+)*(?:(?:docker|podman)(?:\s+-{1,2}\w[\w-]*(?:\s+(?!-)${SHELL_WORD}+)?)*\s+login|mysql|sshpass)(?=\s|$)`,
);
// A backslash at the end of a line continues the command on the next line.
const LINE_CONTINUATION = /\\\r?\n/g;
const LOGIN_PASSWORD_FLAG = /(\s-p\s+)(?!-)(?=\S)(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])*\S*/g;
const TARGET_KEYS = ['command', 'file_path', 'path', 'notebook_path', 'pattern', 'url', 'description'];
const ROW_KINDS = new Map([
  ['UserPromptSubmit', 'start'],
  ['PostToolUse', 'tool'],
  ['Stop', 'end'],
  ['StopFailure', 'error'],
  ['Interrupt', 'interrupt'],
]);

/** The channel stream flags named by OMC_CHANNEL_STREAM; unknown names are ignored. */
export function channelStreamFlags(env = process.env) {
  const flags = new Set();
  for (const raw of String(env.OMC_CHANNEL_STREAM || '').split(',')) {
    const flag = raw.trim();
    if (CHANNEL_STREAM_FLAGS.includes(flag)) flags.add(flag);
  }
  return flags;
}

/** The first string that names what a tool call acts on, as the transcript reader picks it. */
function toolTarget(input) {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return undefined;
  for (const key of TARGET_KEYS) if (typeof input[key] === 'string') return input[key];
  return undefined;
}

/** The fields a row keeps for each kind, before redaction and the length cuts. */
function fieldsFor(kind, data) {
  if (kind === 'tool') return { tool: data.tool_name ?? data.toolName, arg: toolTarget(data.tool_input ?? data.toolInput) };
  if (kind === 'end') return { text: data.last_assistant_message };
  if (kind === 'error') return { error: data.error, failure: describeTurnFailure(data).sentence };
  return {};
}

/** A tool argument with the secrets of ARG_SECRET_RULES masked, and the -p password of each login command segment. */
function maskToolArgSecrets(value) {
  const joined = value.replace(LINE_CONTINUATION, ' ');
  const masked = ARG_SECRET_RULES.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), joined);
  return splitSegments(masked)
    .map((part) => (LOGIN_COMMAND.test(part) ? part.replace(LOGIN_PASSWORD_FLAG, '$1****') : part))
    .join('');
}

/**
 * Splits a command line at ; & | and newlines that are outside quotes. The separators stay in the result as parts of their
 * own. A backslash escapes the next character outside single quotes, as the shell reads it.
 */
function splitSegments(text) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && quote !== "'" && i + 1 < text.length) {
      current += ch + text[++i];
    } else if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') {
      parts.push(current, ch);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/** A field with its secrets masked: a tool argument by the argument rules, assistant text as conversation text. */
function redactField(key, value) {
  if (key === 'arg') return redactTokens(maskToolArgSecrets(value), { keyShapes: true });
  if (key === 'text') return redactTokens(value, { keyShapes: true, tokenShapedAuthorization: true });
  return redactTokens(value);
}

/**
 * A row as one JSON object: redacted, cut per field, and shortened until it fits PROGRESS_ROW_MAX_BYTES. An error row of a
 * Claude pool worker (OMC_ACCOUNTS_WORKER_ID) is marked deferred: its outcome is decided elsewhere.
 */
function buildRow(kind, data, env) {
  const row = { ts: new Date().toISOString(), kind };
  for (const [key, value] of Object.entries(fieldsFor(kind, data))) {
    if (typeof value !== 'string' || value === '') continue;
    const masked = Array.from(redactField(key, value));
    row[key] = masked.slice(0, FIELD_MAX[key]).join('');
    if (masked.length > FIELD_MAX[key]) row.cut = true;
  }
  if (kind === 'error' && String(env.OMC_ACCOUNTS_WORKER_ID ?? '').trim() !== '') row.deferred = true;
  while (Buffer.byteLength(JSON.stringify(row), 'utf8') > PROGRESS_ROW_MAX_BYTES && typeof row.text === 'string') {
    const chars = Array.from(row.text);
    if (chars.length === 0) break;
    row.text = chars.slice(0, Math.max(0, chars.length - 100)).join('');
    row.cut = true;
  }
  return row;
}

/** Appends one row; rotates the file first when it has reached the size limit. */
function appendRow(progressPath, row) {
  mkdirSync(dirname(progressPath), { recursive: true, mode: 0o700 });
  if (existsSync(progressPath) && statSync(progressPath).size >= PROGRESS_ROTATE_BYTES) {
    renameSync(progressPath, `${progressPath}.1`);
  }
  appendFileSync(progressPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

/** Writes the pointer through a temporary file, so the daemon never reads half of it. */
function writePointer(pointerPath, pointer) {
  mkdirSync(dirname(pointerPath), { recursive: true, mode: 0o700 });
  const tmp = `${pointerPath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(pointer), { mode: 0o600 });
  renameSync(tmp, pointerPath);
}

/** The pointer a turn left, or null when there is none. */
function readPointer(pointerPath) {
  try {
    return JSON.parse(readFileSync(pointerPath, 'utf8'));
  } catch {
    return null;
  }
}

/** The pane that the replies to the chat go to: a tmux pane id, or nothing outside tmux. */
function currentPane(env) {
  const pane = env.TMUX_PANE;
  return pane && /^%\d+$/.test(pane) ? pane : null;
}

/**
 * Records one hook event for the channel stream. `event` is the hook event name
 * (UserPromptSubmit, PostToolUse, Stop, StopFailure, Interrupt); other events
 * and a session id that is not a plain identifier record nothing.
 * Returns true when a row was written.
 */
export function recordChannelStreamRow(event, data, directory, env = process.env) {
  const kind = ROW_KINDS.get(event);
  if (!kind || channelStreamFlags(env).size === 0) return false;
  const sessionId = data?.session_id ?? data?.sessionId;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false;
  // An off-record session writes no row and no pointer. The marker decides whatever the switch says, as the reply daemon
  // reads it: a hook run without OMC_OFF_RECORD must not leave a pointer for such a session.
  if (offRecordMarkerExists(sessionId, env) || isOffRecordEgress({ sessionId, prompt: data?.prompt }, env)) return false;

  const progressPath = join(getOmcRoot(directory), 'state', 'sessions', sessionId, 'progress.jsonl');
  const row = buildRow(kind, data, env);
  appendRow(progressPath, row);

  // The turn keeps the start time of its start row; the daemon removes the pointer only while that time is still its own.
  const pointerPath = join(getGlobalOmcStateRoot(), 'channel-stream', `${sessionId}.json`);
  const turnStartedAt = kind === 'start' ? row.ts : (readPointer(pointerPath)?.turnStartedAt ?? row.ts);
  writePointer(pointerPath, {
    sessionId,
    projectPath: directory,
    progressPath,
    tmuxPaneId: currentPane(env),
    transcriptPath: typeof data.transcript_path === 'string' ? data.transcript_path : null,
    turnStartedAt,
    updatedAt: row.ts,
  });
  return true;
}
