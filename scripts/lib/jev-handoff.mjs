// Session handoff at a large transcript (opt-in: OMC_JEV_HANDOFF=1). All the logic lives here, with the input of the
// hook as a parameter (testable without the hook); scripts/pre-tool-enforcer.mjs only calls it. A main session gets a
// warning from OMC_JEV_HANDOFF_WARN_MIB (default 20 MiB), attached to the calls that pass. With an active ultragoal and a
// transcript over 25 MiB (the limit the /goal guard reads: MAX_TRANSCRIPT_BYTES in the hook) only the handoff tools pass
// (Write/Edit on the handoff file, Read/Grep/Glob, ToolSearch/ListAgents/SendMessage, Bash with one command of the session
// launcher, until a start is confirmed: see launcherGate), and after the takeover line in the handoff file every tool is refused. Subagents (input with agent_id) pass at
// a transcript over the limit, with a journal row. Rows go to denials.jsonl (kind "handoff") through the denial counter's writer.
//
// Configuration (all optional):
//   OMC_JEV_HANDOFF_FILE      base name of the handoff file (default HANDOFF.md)
//   OMC_JEV_HANDOFF_MARKER    the takeover line the successor appends: "<marker> <successor name> <ISO time>" (default "TAKEN OVER:")
//   OMC_JEV_HANDOFF_COMMAND   the launcher command allowed in handoff mode and printed in the steps (default jev-session);
//                             the first word of a Bash command must be this name or a path to the same file as the launcher
//                             found on PATH (a wrapper on PATH that runs scripts/jev-session.mjs)
//   OMC_JEV_HANDOFF_WARN_MIB  warning threshold in MiB (default 20); OMC_JEV_HANDOFF_STEP_MIB: the growth between warnings (default 1)
import { createHash } from 'crypto';
import { existsSync, lstatSync, readSync, closeSync, realpathSync, statSync } from 'fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'path';
import { acquireStateFileLockAtPathSync, atomicWriteFileSync, releaseStateFileLockSync } from './atomic-write.mjs';
import { jevLogFiles, jevLogGroups, resolveJevTimeoutMs } from '../jev-resolve.mjs';
import { openRegularFile, readRegularFile } from './regular-file.mjs';
import { denialLogDir, writeDenialRow } from './jev-denial-counter.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { parseUseMarker, USE_MARKER_EFFORTS } from './jev-routing.mjs';
import { sessionRoleFacts } from './jev-delegation.mjs';

const MIB = 1024 * 1024;
const DEFAULT_WARN_MIB = 20;
const DEFAULT_STEP_MIB = 1;
export const HANDOFF_BLOCK_BYTES = 25 * MIB; // = MAX_TRANSCRIPT_BYTES in pre-tool-enforcer.mjs; the hook flags an overflow at exactly this size
export const DEFAULT_HANDOFF_FILE = 'HANDOFF.md';
export const DEFAULT_TAKEOVER_MARKER = 'TAKEN OVER:';
export const DEFAULT_LAUNCHER_COMMAND = 'jev-session';
export const LAUNCHER_ATTEMPT_LIMIT = 3; // launcher calls per handoff that did not start a session
// A launcher call (scripts/jev-session.mjs) writes its journal row only after its last start attempt has ended, so a call without a row
// may still run for: the session counter (10 s), the query of Jev (OMC_JEV_TIMEOUT_MS, the resolver gets 10 s more to start and
// finish), the start (120 s) and the repeat of it without the flags of Jev's choice (120 s), and a margin of 10 s.
const LAUNCHER_STARTS_MS = 2 * 120_000;
const LAUNCHER_FIXED_MS = 10_000 + 10_000 + 10_000;
export const launcherInFlightMs = (env = process.env) => LAUNCHER_STARTS_MS + LAUNCHER_FIXED_MS + resolveJevTimeoutMs(env);
export const LAUNCHER_IN_FLIGHT_MS = launcherInFlightMs({}); // with the default query timeout

function positiveMib(env, name, fallback) {
  const raw = String(env?.[name] ?? '').trim();
  return /^[1-9][0-9]{0,3}$/.test(raw) ? Number(raw) : fallback;
}

export const handoffWarnBytes = (env = process.env) => positiveMib(env, 'OMC_JEV_HANDOFF_WARN_MIB', DEFAULT_WARN_MIB) * MIB;
export const handoffStepBytes = (env = process.env) => positiveMib(env, 'OMC_JEV_HANDOFF_STEP_MIB', DEFAULT_STEP_MIB) * MIB;

export function handoffFileName(env = process.env) {
  const raw = String(env?.OMC_JEV_HANDOFF_FILE ?? '').trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? raw : DEFAULT_HANDOFF_FILE;
}

export function takeoverMarker(env = process.env) {
  const raw = String(env?.OMC_JEV_HANDOFF_MARKER ?? '').trim();
  return raw && raw.length <= 40 && !/[\r\n]/.test(raw) ? raw : DEFAULT_TAKEOVER_MARKER;
}

export function launcherCommand(env = process.env) {
  const raw = String(env?.OMC_JEV_HANDOFF_COMMAND ?? '').trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? raw : DEFAULT_LAUNCHER_COMMAND;
}

const EVENT_RESULTS = { warning: 'passed', 'handoff-allowed': 'passed', 'handoff-subagent': 'passed', 'handoff-refused': 'denied', 'handed-over-refused': 'denied' };

// One handoff row of the denial journal: the common fields of the five events.
function writeHandoffRow(stateDir, env, data, event, sizeBytes) {
  const sid = typeof data.session_id === 'string' ? data.session_id : typeof data.sessionId === 'string' ? data.sessionId : null;
  const agent = data.agent_id || data.agentId || null;
  const toolName = data.tool_name || data.toolName || null;
  const toolUseId = data.tool_use_id || data.toolUseId || null; // the hook payload id, when the hook got one
  const bytes = typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) ? sizeBytes : null;
  // A row without a tool_use_id is told apart by event and row time (two different calls of one session must not collide).
  const id = createHash('sha256').update(`handoff\x1f${sid ?? 'no-session'}${agent ? `/${agent}` : ''}\x1f${toolUseId || `${event}#${Date.now()}`}`).digest('hex').slice(0, 16);
  writeDenialRow({ id, kind: 'handoff', guard: 'handoff', action: event, result: EVENT_RESULTS[event] || 'denied', session_id: sid, agent_id: agent, tool_name: toolName, tool_use_id: toolUseId, bytes }, denialLogDir(stateDir, env));
}

// Role, coordinator and name of the session from the env of the launcher; empty when the session has no role.
function sessionFacts(env) {
  return sessionRoleFacts(env) || { role: '', coordinator: '', name: '' };
}

// The base name after normalising the path (backslash to slash) must be exactly the handoff file name.
export function isHandoffFileName(path, env = process.env) {
  return basename(String(path || '').replace(/\\/g, '/')) === handoffFileName(env);
}

// Strict (OMC_JEV_HANDOFF_STRICT=1): Bash (PowerShell) in handoff mode only with one launcher command: the first word is the launcher command, or a path whose real
// path is the real path of the launcher found on PATH; the arguments are only --role, --brief, --name and --coordinator, once each
// (launcherArgs). Refused: `;`, `&`, `|`, `<`, `>`, `$`, backtick, globs and braces, a new line, a doubled quote, in bash a backslash and, in PowerShell, a double quote inside a word.
// The switch OMC_JEV_HANDOFF_STRICT=1 turns on the strict grammar (launcherArgs) and the launcher-on-PATH rule. By default the released check
// runs, with one addition (launcherPathSafe): a bare launcher word is refused when an empty or relative PATH entry comes before the launcher.
function handoffStrict(env) {
  return String(env?.OMC_JEV_HANDOFF_STRICT ?? '').trim() === '1';
}

export function isLauncherCommand(command, env = process.env, options = {}) {
  if (handoffStrict(env)) return launcherArgs(command, env, options) !== null;
  return releasedLauncherCommand(command, env);
}

// The released check: the first word is the launcher command or a path whose base name is it; `;`, `&&`, `||`, `|`, `&`, `$(`, backtick, `>`,
// `<` and a new line are refused.
function releasedLauncherCommand(command, env) {
  if (typeof command !== 'string') return false;
  const text = command.trim();
  if (!text || /[;&|<>`\n\r]|\$\(/.test(text)) return false;
  const first = text.split(/\s+/)[0];
  const name = launcherCommand(env);
  if (first === name) return launcherPathSafe(name, env);
  return basename(first.replace(/\\/g, '/')) === name;
}

// The bare launcher word and the PATH: the shell searches an empty or relative entry (the working directory) before the launcher, so no
// launcher is trusted on such a PATH. An entry after the launcher is never reached. Without PATH the word passes, as released.
function launcherPathSafe(name, env) {
  const path = env?.PATH;
  if (path === undefined) return true;
  for (const dir of String(path).split(delimiter)) {
    if (!isAbsolute(dir)) return false;
    try { if (statSync(join(dir, name)).isFile()) return true; } catch { /* not in this directory */ }
  }
  return true;
}

// The words of a command line as the shell passes them to the launcher (quotes removed), or null for a construct this check does not
// read. Outside quotes `;&|<>()*?[]{},@!` could add or split words, so they are refused; `$` and backtick expand; in bash a backslash
// escapes, in PowerShell it is a plain character.
function commandWords(text, shell) {
  if (/[$`\r\n]/.test(text) || /(["'])\1/.test(text) || (shell !== 'powershell' && text.includes('\\'))) return null;
  const words = [];
  let word = null;
  let quote = '';
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else if (/[;&|<>()*?[\]{},@!]/.test(c)) {
      return null;
    } else {
      word = (word ?? '') + c;
    }
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  // PowerShell hands an embedded double quote to the child's command line unescaped: the launcher would read the rest as more arguments.
  if (shell === 'powershell' && words.some((w) => w.includes('"'))) return null;
  return words;
}

// The first word: the launcher command itself, or a path with its base name whose real path is the real path of the launcher on PATH
// (a file of that name in the session's directory does not pass). Either form needs the launcher on PATH.
function isLauncherWord(word, env, cwd) {
  const name = launcherCommand(env);
  if (word !== name && basename(word.replace(/\\/g, '/')) !== name) return false;
  const onPath = launcherOnPath(name, env);
  if (onPath === null) return false;
  if (word === name) return true; // the shell runs the first file of that name on PATH, which is the one found above
  try { return realpathSync(resolve(cwd || '.', word)) === onPath; } catch { return false; }
}

// The real path of the first file of that name on PATH of the given environment; null when there is none, or when an entry is empty or
// relative: the shell searches the working directory for such an entry, so no launcher is trusted on that PATH.
function launcherOnPath(name, env) {
  for (const dir of String(env?.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) return null;
    const file = join(dir, name);
    try { if (statSync(file).isFile()) return realpathSync(file); } catch { /* not in this directory */ }
  }
  return null;
}

const HANDOFF_LAUNCHER_FLAGS = ['--role', '--brief', '--name', '--coordinator'];

// The launcher's arguments as the launcher reads them: { role, brief, name, coordinator } (the flags present), or null when the first word
// is not the launcher, a word is not one of these flags followed by one value, a flag repeats (the launcher would read the last one), or
// a value starts with `-` (the launcher would read a flag as a value).
function launcherArgs(command, env, { cwd = '', shell = 'bash' } = {}) {
  if (typeof command !== 'string') return null;
  const words = commandWords(command.trim(), shell);
  if (!words?.length || !isLauncherWord(words[0], env, cwd)) return null;
  const args = {};
  for (let i = 1; i < words.length; i += 2) {
    const flag = words[i];
    const value = words[i + 1];
    if (!HANDOFF_LAUNCHER_FLAGS.includes(flag) || value === undefined || value.startsWith('-') || Object.hasOwn(args, flag.slice(2))) return null;
    args[flag.slice(2)] = value;
  }
  return args;
}

// sha256 of a content (the provenance check of the takeover line).
function hashContent(content) {
  return createHash('sha256').update(String(content ?? '')).digest('hex');
}

// The content of the handoff file as predicted after an allowed write of this session: Write gives the whole content of the
// input, Edit gives the content of the file before the write with old_string replaced by new_string (replace_all honoured);
// null when it cannot be computed. The session itself updates the hash in its state at every allowed write, so a takeover
// line in a content that this session did not write with its last write comes from another session.
function predictedContentAfterWrite(toolName, toolInput, path) {
  try {
    if (toolName === 'Write') return String(toolInput?.content ?? '');
    if (toolName === 'Edit') {
      let content = '';
      try { content = readRegularFile(path); } catch { content = ''; }
      const oldString = String(toolInput?.old_string ?? '');
      const newString = String(toolInput?.new_string ?? '');
      return toolInput?.replace_all === true ? content.split(oldString).join(newString) : content.replace(oldString, () => newString); // a function: new_string is written as it is, `$&` and `$$` are no patterns
    }
    return null;
  } catch { return null; }
}

function hashAfterWrite(toolName, toolInput, path) {
  const content = predictedContentAfterWrite(toolName, toolInput, path);
  return typeof content === 'string' ? hashContent(content) : null;
}

// The takeover line counts only when the session itself registered a write of the handoff file (handoff_hash in the state)
// and the content of the file differs from both states the session's last write can have left: the content it predicted
// (handoff_hash) and the content the file had when the write was registered (handoff_before_hash, which is what the file stays
// when the write fails), that is, the line was appended by another session.
function isHandedOver(state, path, env) {
  try {
    if (!state?.handoff_path || !state.handoff_hash) return false;
    const hash = hashContent(readRegularFile(path));
    if (hash === state.handoff_hash || hash === state.handoff_before_hash) return false; // this session's own write, landed or not: not counted
    return readTakeoverLine(path, env).found;
  } catch { return false; }
}

// Registration of a handoff write in the session state (the path, the hash of the predicted content after the write and the hash of
// the content on disk before it). The hook sees the call before it runs and never its result, so the prediction is not trusted alone:
// the file is whichever of the two states the tool left, and the session's state is judged by both (isHandedOver).
function registerHandoffWrite(handoffFile, sessionId, state, toolName, toolInput) {
  try {
    const path = resolve(String(toolInput?.file_path ?? toolInput?.path ?? ''));
    const hash = hashAfterWrite(toolName, toolInput, path);
    if (!hash) return state;
    let before = '';
    try { before = hashContent(readRegularFile(path)); } catch { before = ''; } // a file that does not exist yet has no hash
    writeHandoffState(handoffFile, sessionId, { ...state, handoff_path: path, handoff_hash: hash, handoff_before_hash: before });
    return readHandoffState(handoffFile);
  } catch { return state; }
}

// The value of an argument `--name` or `--name=value` of the command (quotes removed).
function argumentValue(command, name) {
  const m = String(command || '').match(new RegExp(`(?:^|\\s)--${name}(?:[ =]\\s*)("([^"]*)"|'([^']*)'|[^\\s]+)`));
  return m ? (m[2] ?? m[3] ?? m[1]).trim() : '';
}

// The outcome of the last launcher call of this handoff, from the launcher's own journal (sessions.jsonl in the Jev log directory, with
// its rotated archives): the hook sees a launcher call only before it runs, so the journal is the only evidence whether a session was
// started. 'started': a row for this brief since the call whose starter exited 0; 'failed': a row for this brief since the call that is
// not a start (refused by the session pool, the start failed; a dry run does not count); 'pending': no row yet.
function launcherOutcome({ state, logDir }) {
  const since = Number(state?.launcher_attempt_ts) || 0;
  const path = state?.handoff_path ? resolve(String(state.handoff_path)) : '';
  if (!since || !path || !logDir) return 'pending';
  // A row names the brief as the launcher logged it: the path, the path through the secret mask, or, where a listed private path hides it,
  // brief_sha256, the digest of the full path.
  const digest = hashContent(path);
  const sameBrief = (row) => row?.brief_sha256 === digest || (typeof row?.brief === 'string' && (resolve(row.brief) === path || row.brief === maskSecrets(path)));
  let failed = false;
  try {
    for (const file of jevLogFiles(logDir, 'sessions', since)) {
      const rows = readRegularFile(file).split('\n');
      for (let i = rows.length - 1; i >= 0; i--) {
        if (!rows[i].trim()) continue;
        let row;
        try { row = JSON.parse(rows[i]); } catch { continue; }
        const at = Date.parse(row?.ts);
        if (Number.isFinite(at) && at < since) break; // the rows are in time order: older rows belong to earlier calls
        if (!sameBrief(row) || row.result === 'dry-run') continue;
        if (row.starter_exit === 0) return 'started';
        failed = true;
      }
    }
  } catch { /* an unreadable journal is no evidence */ }
  return failed ? 'failed' : 'pending';
}

// Whether the launcher may run now: { allow, status } with status 'first' (no call yet), 'retry' (the last call did not start a session:
// a failure row in the journal, or no row and the call is older than launcherInFlightMs), 'started' (a start is confirmed: once per
// handoff), 'in-flight' (the last call has no row yet and is younger than launcherInFlightMs) or 'exhausted' (LAUNCHER_ATTEMPT_LIMIT
// calls without a start). The state keeps launcher_attempts and launcher_attempt_ts (set when a launcher call is let through) and
// successor_started once a start was seen.
export function launcherGate({ state, logDir, now = Date.now(), env = process.env }) {
  if (state?.successor_started === true) return { allow: false, status: 'started' };
  const attempts = Number(state?.launcher_attempts) || 0;
  if (!attempts) return { allow: true, status: 'first' };
  const outcome = launcherOutcome({ state, logDir });
  if (outcome === 'started') return { allow: false, status: 'started' };
  if (outcome === 'pending' && now - (Number(state?.launcher_attempt_ts) || 0) < launcherInFlightMs(env)) return { allow: false, status: 'in-flight' };
  if (attempts >= LAUNCHER_ATTEMPT_LIMIT) return { allow: false, status: 'exhausted' };
  return { allow: true, status: 'retry' };
}

// The tools allowed in handoff mode: (a) Write/Edit on the handoff file, (b) Read/Grep/Glob (reading the brief and notes),
// (c) ToolSearch (SendMessage is a deferred tool), ListAgents, SendMessage, (d) Bash with one launcher command. Everything else: refused.
// Write/Edit only for the handoff file in the working directory of the session (cwd of the hook input) or in the session's
// state directory of .omc, and only for a file that does not exist or was written earlier by this session (the path in the state);
// Bash only with --brief equal to the registered handoff_path, and only until a start is confirmed (launcherGate: the launcher's
// journal says whether a session was started; a call that did not start one can be repeated, up to LAUNCHER_ATTEMPT_LIMIT calls).
export function handoffModeTools(toolName, toolInput, { cwd = '', sessionStateDir = '', state = null, logDir = '', now = Date.now(), env = process.env } = {}) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Write' || toolName === 'Edit') {
    const path = String(input.file_path ?? input.path ?? '');
    if (!isHandoffFileName(path, env)) return false;
    const resolved = resolve(path);
    const dir = dirname(resolved);
    const allowedDir = (cwd && dir === resolve(String(cwd))) || (sessionStateDir && dir === resolve(String(sessionStateDir)));
    if (!allowedDir) return false;
    const exists = existsSync(resolved);
    const writtenBySession = Boolean(state?.handoff_path) && resolve(String(state.handoff_path)) === resolved;
    return !exists || writtenBySession;
  }
  if (toolName === 'Read' || toolName === 'Grep' || toolName === 'Glob') return true;
  if (toolName === 'ToolSearch' || toolName === 'ListAgents' || toolName === 'SendMessage') return true;
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = input.command ?? '';
    const handoffState = state && typeof state === 'object' ? state : null;
    const brief = handoffStrict(env)
      ? launcherArgs(command, env, { cwd, shell: toolName === 'PowerShell' ? 'powershell' : 'bash' })?.brief
      : isLauncherCommand(command, env) ? argumentValue(command, 'brief') : '';
    if (!handoffState?.handoff_path || !brief) return false;
    if (resolve(brief) !== resolve(String(handoffState.handoff_path))) return false;
    return launcherGate({ state: handoffState, logDir, now, env }).allow;
  }
  return false;
}

// The model id of the transcript to the alias of the `use` marker (claude-opus-* to opus and so on).
export function modelAlias(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (/^claude-opus/.test(m)) return 'opus';
  if (/^claude-sonnet/.test(m)) return 'sonnet';
  if (/^claude-haiku/.test(m)) return 'haiku';
  if (/^claude-fable/.test(m)) return 'fable';
  return '';
}

function buildUseLine(model, effort) { // the syntax is checked by parseUseMarker (jev-routing.mjs)
  if (!model) return '';
  const line = effort ? `use ${model} ${effort}` : `use ${model}`;
  const marker = parseUseMarker(`${line}\n`);
  return marker.active && marker.model === model && (marker.effort ?? '') === effort ? line : '';
}

// The row of one session among the files of one group of the launcher journal (jevLogGroups): the one with the latest time. The
// rows are compared by their `ts`, which the launcher writes as ISO UTC; a row without a readable time loses to a timed row, and
// among rows of equal time the one read later wins. The name of a file gives no order here.
function latestSessionRow(group, sessionId) {
  let best;
  let bestAt = -Infinity;
  for (const file of group) {
    for (const line of readRegularFile(file).split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.session_id !== sessionId) continue;
      const at = typeof row.ts === 'string' ? Date.parse(row.ts) : Number.NaN;
      const time = Number.isFinite(at) ? at : -Infinity;
      if (best === undefined || time >= bestAt) {
        best = row;
        bestAt = time;
      }
    }
  }
  return best;
}

// The `use` line of the successor. (i) the row of sessions.jsonl with this session_id (the log in the Jev log directory, a
// row written by jev-session.mjs): started_with.model, and when empty model.to; the effort of started_with.effort, then
// effort.to; unknown or `max` gives a line without the effort (parseUseMarker refuses max). (ii) fallback: the model field of
// the last assistant message at the end of the transcript (the last 256 KiB), the alias through modelAlias. (iii) no model:
// an empty string, and Jev chooses the model and effort of the successor at start.
export function successorUseLine({ sessionId, transcriptPath, stateDir, env = process.env }) {
  let model = '';
  let effort = '';
  try {
    if (typeof sessionId === 'string' && sessionId) {
      // The live journal of the launcher and its rotated archives, group by group, newest first: the last row of this session, by
      // its time, decides (a start or a fallback, both have started_with/model.to), and the first group that holds a row of it gives it.
      for (const group of jevLogGroups(denialLogDir(stateDir, env), 'sessions')) {
        const row = latestSessionRow(group, sessionId);
        if (!row) continue;
        model = String(row.started_with?.model || row.model?.to || '');
        const rawEffort = String(row.started_with?.effort || row.effort?.to || '');
        effort = USE_MARKER_EFFORTS.includes(rawEffort) ? rawEffort : '';
        break;
      }
    }
  } catch { /* reading the journal must not stop the hook */ }
  if (!model) {
    try {
      const path = typeof transcriptPath === 'string' && transcriptPath ? transcriptPath : '';
      if (path && lstatSync(path).isFile()) {
        const size = statSync(path).size;
        const from = Math.max(0, size - 256 * 1024);
        const fd = openRegularFile(path);
        try {
          const buffer = Buffer.allocUnsafe(size - from);
          let read = 0;
          while (read < buffer.length) {
            const n = readSync(fd, buffer, read, buffer.length - read, from + read);
            if (n <= 0) break;
            read += n;
          }
          const lines = buffer.toString('utf8', 0, read).split('\n');
          for (let i = lines.length - 1; i >= 0; i--) {
            let entry; // the model field of the last assistant message at the end of the transcript
            try { entry = JSON.parse(lines[i]); } catch { continue; }
            const alias = modelAlias(entry?.message?.model ?? entry?.model);
            if (alias) { model = alias; break; }
            if (entry?.type === 'assistant' || entry?.role === 'assistant') break; // the last assistant message has no model field: no fallback
            continue;
          }
        } finally { closeSync(fd); }
      }
    } catch { /* reading the transcript must not stop the hook */ }
  }
  return buildUseLine(model, effort);
}

// The handoff steps, common to the warning and the refusal. The role, the coordinator and the name come from sessionRoleFacts
// (the env of the launcher); a session without a role gets `--role worker` without `--coordinator`.
export function handoffSteps({ useLine = '', facts = null, env = process.env } = {}) {
  const role = facts?.role || 'worker';
  const coordinator = facts?.coordinator ? ` --coordinator ${facts.coordinator}` : '';
  const name = facts?.name || 'session';
  const file = handoffFileName(env);
  const marker = takeoverMarker(env);
  const first = useLine ? useLine : '(no use line: Jev chooses the model and effort of the successor at start)';
  return [
    'HANDOFF STEPS:',
    `1. Write the file ${file} in the directory of your brief or notes (Write/Edit on this file are allowed): the first line is \`${first}\`; then the brief to carry out, the state, notes, what is left, full file paths, and the first step for the successor: append at the end of this file a line \`${marker} <successor name> <ISO time>\` and send SendMessage to this session and to the coordinator.`,
    `2. Start the successor (Bash, exactly one command): ${launcherCommand(env)} --role ${role}${coordinator} --brief <path of ${file}> --name "${name} (successor)"`,
    '3. Send SendMessage to the coordinator: the name and id of the new session.',
    `4. Wait for the confirmation of the takeover (the ${marker} line in the file), doing no other work.`,
  ].join('\n');
}

export function warningText({ sizeBytes, useLine = '', facts = null, env = process.env } = {}) {
  const mib = sizeBytes / MIB;
  return `[OMC HANDOFF] The transcript of this session is ${mib.toFixed(1)} MiB. From ${HANDOFF_BLOCK_BYTES / MIB} MiB with an active ultragoal the /goal guard lets only the handoff tools through (writing ${handoffFileName(env)}, reads, ${launcherCommand(env)}, SendMessage), and after the ${takeoverMarker(env)} line it refuses everything. Consider handing the session over now.\n${handoffSteps({ useLine, facts, env })}`;
}

export function refusalText({ useLine = '', facts = null, launcherStatus = '', env = process.env } = {}) {
  const launcherNotes = {
    started: `The successor has already been started: ${launcherCommand(env)} can be run only once per handoff.`,
    'in-flight': `The last ${launcherCommand(env)} call has left no row in the launcher journal yet and may still be running: wait for its result before running it again.`,
    exhausted: `${launcherCommand(env)} has been called ${LAUNCHER_ATTEMPT_LIMIT} times without starting a session: do not run it again.`,
  };
  const notes = [
    `[OMC HANDOFF] Transcript over ${HANDOFF_BLOCK_BYTES / MIB} MiB with an active ultragoal: hand the session over. Only the handoff tools are allowed: Write and Edit on a file whose base name is ${handoffFileName(env)} in the working directory of the session or in the session's .omc state directory, for a file that does not exist or was written earlier by this session; Read, Grep, Glob; ToolSearch, ListAgents, SendMessage; Bash with one ${launcherCommand(env)} command with --brief equal to the registered handoff path, once per handoff (a call that did not start a session can be repeated, up to ${LAUNCHER_ATTEMPT_LIMIT} calls). Other tools are refused.`,
    launcherNotes[launcherStatus] || '',
    'If you cannot hand the session over, end your turn with a line `BLOCKED: <reason, at least 20 characters>`.',
  ].filter(Boolean);
  return `${notes.join(' ')}\n${handoffSteps({ useLine, facts, env })}`;
}

export function handedOverText(successorName) {
  const name = String(successorName || '').trim() || 'the successor';
  return `[OMC HANDOFF] The session was handed over to ${name}, end your turn; the coordinator will close the session (claude stop).`;
}

// The state of the session, the file handoff.json of the session's state directory (an atomic write). The hook resolves its path with the
// canonical session path helper (resolveSessionStatePathsForHook of lib/state-root.mjs, fileName handoff.json) and passes it in as
// handoffFile; this module builds no session path itself. Fields: last_warning_bytes (the frequency of warnings: the first above the
// warning threshold, the next after growth by the step; set when the warning is delivered, see handoffBeforeGuard), handoff_path,
// handoff_hash and handoff_before_hash (the path, the hash of the content an allowed write of the handoff file is expected to leave and
// the hash of the content it found, for the check of the takeover line), launcher_attempts and launcher_attempt_ts (the launcher calls
// let through; whether one started a session is read from the launcher's journal) and successor_started (a start confirmed by that journal).
export function readHandoffState(handoffFile) {
  try {
    if (!handoffFile || typeof handoffFile !== 'string' || !existsSync(handoffFile)) return {};
    return JSON.parse(readRegularFile(handoffFile)) || {};
  } catch { return {}; }
}

export function writeHandoffState(handoffFile, sessionId, state) {
  try {
    if (!handoffFile || typeof handoffFile !== 'string' || typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
    atomicWriteFileSync(
      handoffFile,
      JSON.stringify({ version: 1, ...state, session_id: sessionId, updated: new Date().toISOString() }, null, 2),
    );
  } catch { /* the state does not stop the hook */ }
}

// Runs fn under the session's handoff lock (a lock file beside the state file). The launcher admission and every other
// read-modify-write of the state run under it, so parallel calls of one session cannot all read the state before any of them
// recorded its change. The wait is synchronous and ends well inside the hook timeout. Returns true when fn ran, false when the
// lock was not obtained in time or could not be taken at all (fn did not run). An error thrown by fn propagates after the release.
const LOCK_BUDGET_MS = 700;
function underHandoffLock(handoffFile, fn) {
  let lock = null;
  try {
    lock = acquireStateFileLockAtPathSync(`${handoffFile}.lock`, Math.ceil(LOCK_BUDGET_MS / 8), true, false, 300, 300, LOCK_BUDGET_MS);
  } catch { lock = null; }
  if (!lock) return false;
  try { fn(); } finally { releaseStateFileLockSync(lock); }
  return true;
}

// A read-modify-write of the state that is not an admission: under the lock when it is obtained, otherwise as before.
function updateHandoffState(handoffFile, fn) {
  if (!underHandoffLock(handoffFile, fn)) fn();
}

// The first line of the handoff file that starts with the takeover marker; the successor's name is the line without the ISO time.
export function readTakeoverLine(path, env = process.env) {
  try {
    const marker = takeoverMarker(env);
    const content = readRegularFile(path);
    const line = content.split('\n').find((l) => l.trimStart().startsWith(marker));
    if (!line) return { found: false, name: '' };
    const parts = line.trimStart().slice(marker.length).trim().split(/\s+/).filter(Boolean);
    parts.pop(); // the ISO time
    return { found: true, name: parts.join(' ') };
  } catch { return { found: false, name: '' }; }
}

// The mode of a main session (testable without the hook): handed over (after the takeover line) > handoff (the /goal guard
// refuses and the transcript is over 25 MiB) > warning (over the warning threshold) > none.
export function assessMode({ sessionId, sizeBytes = null, ultragoalDenial = false, state = null, takeover = null, env = process.env } = {}) {
  if (!sessionId) return 'none';
  if (state?.handoff_path && takeover?.found) return 'handed-over';
  if (ultragoalDenial && typeof sizeBytes === 'number' && sizeBytes > HANDOFF_BLOCK_BYTES) return 'handoff';
  if (typeof sizeBytes === 'number' && sizeBytes > handoffWarnBytes(env)) return 'warning';
  return 'none';
}

// The entry point of the hook before the /goal guard (a main session): (c) after the takeover line every tool is refused
// with a handed-over-refused row; the path of an allowed write of the handoff file goes to the state; (b) the warning from the
// warning threshold, returned as a context that the hook attaches to the calls that pass, with a `deliver` function that records it
// (the frequency in the state, a warning row): the hook calls it only when the context is attached, so a call that a later guard
// refuses does not use up the warning.
export function handoffBeforeGuard({ stateDir, handoffFile, sessionId, data, sizeBytes = null, env = process.env }) {
  const none = { output: null, context: '', deliver: null };
  if (!stateDir || !handoffFile || !sessionId || (data.agent_id || data.agentId)) return none; // subagents: no state and none of the main session's warnings
  let state = readHandoffState(handoffFile);
  if (state.handoff_path) {
    // The takeover line counts only when it appeared after a write of the handoff file by another session (the session has its
    // own registered hash and the file content differs from its last write); the session's own line does not close it.
    if (isHandedOver(state, state.handoff_path, env)) {
      const takeover = readTakeoverLine(state.handoff_path, env);
      writeHandoffRow(stateDir, env, data, 'handed-over-refused', sizeBytes);
      return {
        output: {
          continue: true,
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: handedOverText(takeover.name) },
        },
        context: '',
      };
    }
  }
  const toolName = data.tool_name || data.toolName || '';
  const toolInput = data.toolInput || data.tool_input || {};
  // The path (and hash) of the handoff file is registered here only in warning mode (a size between the warning threshold and
  // 25 MiB); over 25 MiB overrideUltragoalDenial registers it, after the conditions of Write/Edit (the working directory or the
  // session state, a file that does not exist or was written by this session), so a refused write does not register the path.
  // An ordinary session (a size below the warning threshold) registers nothing.
  if ((toolName === 'Write' || toolName === 'Edit') && typeof sizeBytes === 'number' && sizeBytes > handoffWarnBytes(env)
    && sizeBytes <= HANDOFF_BLOCK_BYTES && isHandoffFileName(toolInput.file_path ?? toolInput.path ?? '', env)) {
    updateHandoffState(handoffFile, () => { state = registerHandoffWrite(handoffFile, sessionId, readHandoffState(handoffFile), toolName, toolInput); });
  }
  if (typeof sizeBytes === 'number' && sizeBytes > handoffWarnBytes(env)) {
    const last = typeof state.last_warning_bytes === 'number' ? state.last_warning_bytes : null;
    if (last === null || sizeBytes - last >= handoffStepBytes(env)) {
      const useLine = successorUseLine({ sessionId, transcriptPath: data.transcript_path ?? data.transcriptPath, stateDir, env });
      const deliver = () => {
        updateHandoffState(handoffFile, () => writeHandoffState(handoffFile, sessionId, { ...readHandoffState(handoffFile), last_warning_bytes: sizeBytes }));
        writeHandoffRow(stateDir, env, data, 'warning', sizeBytes);
      };
      return { output: null, context: warningText({ sizeBytes, useLine, facts: sessionFacts(env), env }), deliver };
    }
  }
  return none;
}

// The entry point of the hook in the branch of the /goal guard's denial (only when readBoundedTranscript recognised the size
// overflow): a subagent passes with a row; a main session in handoff mode: the handoff tools pass (handoff-allowed), the rest
// is refused with the "hand the session over" text (handoff-refused). Null: today's denial, unchanged.
export function overrideUltragoalDenial({ stateDir, handoffFile, sessionId, data, sizeBytes = null, overLimit = false, env = process.env }) {
  if (!overLimit || !sessionId || !stateDir) return null;
  const toolName = data.tool_name || data.toolName || '';
  const toolInput = data.toolInput || data.tool_input || {};
  if (data.agent_id || data.agentId) { // subagents pass at a transcript over the limit
    writeHandoffRow(stateDir, env, data, 'handoff-subagent', sizeBytes);
    return { continue: true, suppressOutput: true };
  }
  if (!handoffFile) return null; // no state path for this session: today's denial, unchanged
  // The admission of a launcher call (the read of the state, the check of the gate and the record of the attempt) runs under the
  // session's handoff lock: parallel launcher calls of one session are let through one at a time, and each sees the attempt of
  // the one before it. When the lock is not obtained in time the launcher call is refused as still in flight (a duplicate
  // successor is worse than a call the session repeats), and any other call is judged without the lock as before.
  let result;
  const decide = (locked) => {
    let state = readHandoffState(handoffFile);
    if (isHandedOver(state, state.handoff_path, env)) return null; // handed over (the hash of another session's write): handoffBeforeGuard issued the denial
    const mode = assessMode({ sessionId, sizeBytes, ultragoalDenial: true, state, env });
    if (mode !== 'handoff') return null;
    // The context of the restrictions on Write/Edit and Bash in handoff mode.
    const logDir = denialLogDir(stateDir, env);
    const context = { cwd: String(data.cwd ?? ''), sessionStateDir: dirname(handoffFile), state, logDir, env };
    const gate = launcherGate({ state, logDir, env });
    if (gate.status === 'started' && state.successor_started !== true) {
      state = { ...state, successor_started: true }; // a start seen in the launcher's journal is kept in the state
      writeHandoffState(handoffFile, sessionId, state);
    }
    const launcherCall = (toolName === 'Bash' || toolName === 'PowerShell') && isLauncherCommand(toolInput.command ?? '', env, { cwd: String(data.cwd ?? ''), shell: toolName === 'PowerShell' ? 'powershell' : 'bash' });
    const permitted = handoffModeTools(toolName, toolInput, context);
    const unlockedLauncher = permitted && launcherCall && !locked;
    if (permitted && !unlockedLauncher) {
      writeHandoffRow(stateDir, env, data, 'handoff-allowed', sizeBytes);
      if (toolName === 'Write' || toolName === 'Edit') state = registerHandoffWrite(handoffFile, sessionId, state, toolName, toolInput);
      if (launcherCall) {
        // The launcher call is let through; whether it started a session is read from the launcher's journal at the next call.
        writeHandoffState(handoffFile, sessionId, { ...state, launcher_attempts: (Number(state.launcher_attempts) || 0) + 1, launcher_attempt_ts: Date.now() });
      }
      return { continue: true, suppressOutput: true };
    }
    writeHandoffRow(stateDir, env, data, 'handoff-refused', sizeBytes);
    const useLine = successorUseLine({ sessionId, transcriptPath: data.transcript_path ?? data.transcriptPath, stateDir, env });
    return {
      continue: true,
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusalText({ useLine, facts: sessionFacts(env), launcherStatus: unlockedLauncher ? 'in-flight' : gate.status, env }) },
    };
  };
  const ran = underHandoffLock(handoffFile, () => { result = decide(true); });
  return ran ? result : decide(false);
}
