// Reader of Claude Code session transcripts (JSONL) and the list of transcripts to read. Shared by the session audit bundle (scripts/session-audit-bundle.mjs),
// the omc session commands (src/features/session-history-search/transcript.ts), autonomous memory and the owner-goals skill.
//
// The file is streamed line by line. A line that is not a JSON object is counted in `skipped` and left out.
// Each record gives one entry per content block:
//   { ts, role, model, kind, tool, toolUseId, target, targetKey, input, inputJson, command, text, chars, isError, usage, messageId, isSidechain, agent, line,
//     origin, entrypoint, isMeta, sessionId, cwd }
// A tool_result entry also has `isError`: the is_error flag of its block (a failed tool call).
// kind: 'user' (text the user typed), 'meta' (user-role text that the transcript marks as not typed by the user: isMeta,
// such as command caveats and injected context, or isCompactSummary, the summary written by /compact; the summary is
// written by the assistant; or a system notice: promptSource system, or the interruption marker unless promptSource is typed),
// 'notification' (task-notification envelopes in user-role text: origin task-notification, a bare envelope, or an envelope in
// a system notice, wherever it sits in the text), 'text' (assistant text), 'thinking', 'tool_use',
// 'tool_result', 'image', 'compaction', 'hook' (the text a hook added to the context: a hook_success or hook_additional_context
// attachment; `text` is that text and `chars` its length; only with `withHooks`, see readTranscript).
// `target` of a tool_use entry is the first target field of its input, and `targetKey` names that field (file_path, path,
// notebook_path, command, pattern, url or description); both are null for other entries.
// `input` is the input object of a tool call; it is null on other kinds, and when the input of a call is not an object.
// `command` is the input command of a tool_use (null for other tools).
// `usage` is set on the first entry of a record only, so a sum over entries counts a record once. A record with no entry (only
// unknown content blocks, or none) has no entry to carry it: `forEachTranscriptUsage` reads the usage of each record instead.
// `inputJson` is the serialized input of a tool call, kept only when the read asks for it (`withInput`), otherwise null. `origin` is the object the host writes for a message (or null), `entrypoint` the host
// entrypoint string (or null), `isMeta` the record's meta flag, `sessionId` and `cwd` the record's session and working directory.
// `line` numbers the records of one file from 1 (lines that are not JSON objects are not numbered), so the entries
// of one record share it. `agent` is the subagent file name (agent-<id>) for entries read from a subagent transcript, otherwise null.
//
// readTranscript also returns `lastAssistantText` (the last assistant text of the main session) and `filesTouched`
// (the unique paths of Write, Edit and NotebookEdit calls that did not fail, in order of first use).
//
// Format probe: `node scripts/lib/transcript-reader.mjs --stats <file>` prints the counts of usage rows, repeated
// message ids, sidechain rows and compaction rows as JSON. `--owner-stats <file>` prints the origin kinds and entrypoints of the user records.
import { accessSync, constants as fsConstants, createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { getClaudeConfigDir } from './config-dir.mjs';
import { hardenWindowsExeSearch } from './windows-search.mjs';

const DAY_MS = 86_400_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// User-role text that Claude Code writes for the system: background task notifications and the interruption marker.
// A row marks a system notice with its prompt source; the text starts with the marker otherwise. A typed prompt is the
// user's text, whatever it starts with.
const SYSTEM_NOTICE_PREFIXES = ['<task-notification>', '[SYSTEM NOTIFICATION - NOT USER INPUT]', '[Request interrupted by user'];

function isSystemNotice(record, text) {
  if (record.promptSource === 'system') return true;
  if (record.promptSource === 'typed') return false;
  const body = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trimStart();
  return SYSTEM_NOTICE_PREFIXES.some((prefix) => body.startsWith(prefix));
}

// Input fields that name what a tool call acts on; the first one present is the target.
const TARGET_KEYS = ['file_path', 'path', 'notebook_path', 'command', 'pattern', 'url', 'description'];

function targetOf(input) {
  if (!isObject(input)) return null;
  for (const key of TARGET_KEYS) if (typeof input[key] === 'string') return { key, value: input[key] };
  return null;
}

// Background task notifications arrive as user-role text without isMeta; they are evidence, not user requests. The envelope
// is a notification by itself, or it sits in a system notice (under a system header, possibly after a long preface, or in a
// row with promptSource system). A typed prompt that holds an envelope is not a notification unless it is a bare envelope.
const TASK_NOTIFICATION_ENVELOPE = /<task-notification(?:\s[^>]*)?>[\s\S]*<\/task-notification>/;
const SYSTEM_NOTIFICATION_HEADER = /\[(?:SYSTEM NOTIFICATION|Background task)/i;

function isTaskNotification(record, text) {
  if (isObject(record.origin) && record.origin.kind === 'task-notification') return true;
  const trimmed = text.trim();
  if (/^<task-notification(?:\s[^>]*)?>[\s\S]*<\/task-notification>$/.test(trimmed)) return true;
  if (/^<(?:task[-_]id)>[^<]+<\/(?:task[-_]id)>[\s\S]*<status>/i.test(trimmed)) return true;
  if (!TASK_NOTIFICATION_ENVELOPE.test(trimmed)) return false;
  return record.promptSource === 'system' || (record.promptSource !== 'typed' && SYSTEM_NOTIFICATION_HEADER.test(trimmed));
}
// Tools whose target is a file the session changed.
const WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);

// Text of a tool result: a plain string, or the text blocks of a content array.
function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Attachments the host writes for hook output that enters the context.
const HOOK_ATTACHMENT_TYPES = new Set(['hook_additional_context', 'hook_success']);

export function isHookAttachment(record) {
  return record.type === 'attachment' && isObject(record.attachment) && HOOK_ATTACHMENT_TYPES.has(record.attachment.type);
}

// Text of one element of a hook_additional_context content: a plain string, or an object with a string `text` (a text block).
// The same shapes hook-context-dedup.mjs reads.
function hookElementText(element) {
  if (typeof element === 'string') return element;
  if (element && typeof element.text === 'string') return element.text;
  return '';
}

// The text of a hook attachment that entered the context: the `content` string of a hook_success, the joined text of the
// content of a hook_additional_context (a string, a list of strings, or a list of text blocks). '' when the field is missing.
// The stdout of a hook_success is the hook's own output (often JSON for the host) and is not context text.
function hookAttachmentText(record) {
  const attachment = record.attachment;
  if (attachment.type === 'hook_success') return typeof attachment.content === 'string' ? attachment.content : '';
  const elements = Array.isArray(attachment.content) ? attachment.content : [attachment.content];
  return elements.map(hookElementText).join('');
}

// Entries of one record (one JSONL line). The serialized tool input (`inputJson`) is kept only with `withInput`; hook attachments
// give 'hook' entries only with `withHooks`, and without it a hook attachment gives no entry, as before they were read.
export function entriesOf(record, agent = null, withInput = false, withHooks = false) {
  const ts = typeof record.timestamp === 'string' ? record.timestamp : null;
  const isSidechain = record.isSidechain === true;
  const host = {
    origin: isObject(record.origin) ? record.origin : null,
    entrypoint: typeof record.entrypoint === 'string' ? record.entrypoint : null,
    isMeta: record.isMeta === true,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
    cwd: typeof record.cwd === 'string' ? record.cwd : null,
  };
  if (withHooks && isHookAttachment(record)) {
    const text = hookAttachmentText(record);
    return [{ ts, role: 'system', model: null, kind: 'hook', tool: null, toolUseId: null, target: null, targetKey: null, input: null, inputJson: null, command: null, text, chars: text.length, usage: null, messageId: null, isSidechain, agent, ...host }];
  }
  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    return [{ ts, role: 'system', model: null, kind: 'compaction', tool: null, toolUseId: null, target: null, targetKey: null, input: null, inputJson: null, command: null, text: null, chars: 0, usage: null, messageId: null, isSidechain, agent, ...host }];
  }
  const message = isObject(record.message) ? record.message : {};
  const role = typeof message.role === 'string' ? message.role : (typeof record.type === 'string' ? record.type : null);
  const model = typeof message.model === 'string' ? message.model : null;
  const messageId = typeof message.id === 'string' ? message.id : null;
  const usage = isObject(message.usage) ? message.usage : null;
  const meta = record.isMeta === true || record.isCompactSummary === true;
  const blocks = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : (Array.isArray(message.content) ? message.content : []);
  const entries = [];
  for (const block of blocks) {
    if (!isObject(block)) continue;
    const base = { ts, role, model, tool: null, toolUseId: null, target: null, targetKey: null, input: null, inputJson: null, command: null, text: null, chars: 0, messageId, isSidechain, agent, ...host };
    if (block.type === 'text' && typeof block.text === 'string') {
      const kind = role === 'user' ? (meta ? 'meta' : isTaskNotification(record, block.text) ? 'notification' : isSystemNotice(record, block.text) ? 'meta' : 'user') : 'text';
      entries.push({ ...base, kind, text: block.text, chars: block.text.length });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      entries.push({ ...base, kind: 'thinking' });
    } else if (block.type === 'tool_use') {
      const serialized = JSON.stringify(block.input ?? null) ?? '';
      const command = isObject(block.input) && typeof block.input.command === 'string' ? block.input.command : null;
      const named = targetOf(block.input);
      entries.push({ ...base, kind: 'tool_use', tool: typeof block.name === 'string' ? block.name : null, toolUseId: typeof block.id === 'string' ? block.id : null, target: named?.value ?? null, targetKey: named?.key ?? null, input: isObject(block.input) ? block.input : null, inputJson: withInput ? serialized : null, command, chars: serialized.length });
    } else if (block.type === 'tool_result') {
      const text = resultText(block.content);
      entries.push({ ...base, kind: 'tool_result', toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : null, isError: block.is_error === true, text, chars: text.length });
    } else if (block.type === 'image') {
      entries.push({ ...base, kind: 'image' });
    }
  }
  if (entries.length > 0) entries[0].usage = usage;
  return entries;
}

// Text of the last assistant text entry of the main session; sidechain rows are left out.
function lastAssistantTextOf(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind === 'text' && !entry.isSidechain) return entry.text;
  }
  return null;
}

// Unique paths of the Write, Edit and NotebookEdit calls that did not fail, in order of first use.
function filesTouchedOf(entries) {
  const failed = new Set(entries.filter((entry) => entry.kind === 'tool_result' && entry.isError).map((entry) => entry.toolUseId));
  const paths = new Set();
  for (const entry of entries) {
    if (entry.kind === 'tool_use' && WRITE_TOOLS.has(entry.tool) && entry.target && !failed.has(entry.toolUseId)) paths.add(entry.target);
  }
  return [...paths];
}

// Calls `visit(record, line)` for each JSON object line of a file, in order; `line` numbers the records from 1. Returns the counts
// of records and of skipped lines. Throws the file system error when the file cannot be read (ENOENT for a missing file).
async function forEachRecord(file, visit) {
  await stat(file);
  let skipped = 0;
  let records = 0;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    let record;
    try { record = JSON.parse(raw); } catch { skipped += 1; continue; }
    if (!isObject(record)) { skipped += 1; continue; }
    records += 1;
    visit(record, records);
  }
  return { skipped, records };
}

// Calls `visit(entry)` for each entry of a transcript file, in order, without keeping the entries. Each entry carries `line`, the
// number of its record. Returns the counts of records and of skipped lines. Throws the file system error when the file cannot be read
// (ENOENT for a missing file).
export function forEachTranscriptEntry(file, visit, { agent = null, withInput = false, withHooks = false } = {}) {
  return forEachRecord(file, (record, line) => {
    for (const entry of entriesOf(record, agent, withInput, withHooks)) visit({ ...entry, line });
  });
}

// Calls `visit(row)` for the usage of each record of a transcript file that has a message usage, in order. The usage is kept whatever
// the content blocks of the record are. `line` and the other fields name the record as the entries of forEachTranscriptEntry do.
// Returns the counts of records and of skipped lines.
export function forEachTranscriptUsage(file, visit, { agent = null } = {}) {
  return forEachRecord(file, (record, line) => {
    const message = isObject(record.message) ? record.message : null;
    if (!message || !isObject(message.usage)) return;
    visit({
      usage: message.usage,
      ts: typeof record.timestamp === 'string' ? record.timestamp : null,
      model: typeof message.model === 'string' ? message.model : null,
      messageId: typeof message.id === 'string' ? message.id : null,
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
      cwd: typeof record.cwd === 'string' ? record.cwd : null,
      agent,
      line,
    });
  });
}

// Reads a transcript file. Throws the file system error when the file cannot be read (ENOENT for a missing file).
// With `dedupeUserPrompts`, a user entry with the same timestamp and text as an earlier one is left out and counted in `duplicates`:
// host compaction rewrites the user rows of a session, so the same prompt can appear twice. With `withInput`, tool entries also keep their
// serialized input in `inputJson`. With `withHooks`, the hook text that entered the context is read as 'hook' entries.
export async function readTranscript(file, { agent = null, dedupeUserPrompts = false, withInput = false, withHooks = false } = {}) {
  const entries = [];
  const seen = new Set();
  let duplicates = 0;
  const { skipped, records } = await forEachTranscriptEntry(file, (entry) => {
    if (dedupeUserPrompts && entry.kind === 'user') {
      const key = `${entry.ts}\n${entry.text}`;
      if (seen.has(key)) { duplicates += 1; return; }
      seen.add(key);
    }
    entries.push(entry);
  }, { agent, withInput, withHooks });
  return { entries, skipped, records, duplicates, lastAssistantText: lastAssistantTextOf(entries), filesTouched: filesTouchedOf(entries) };
}

function toEpochMs(value) {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new TypeError(`not a date: ${value}`);
  return ms;
}

// Names of the entries of a directory of the given kind ('file' or 'dir'); a missing or unreadable directory has none.
async function namesIn(dir, kind) {
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') return [];
    throw error;
  }
  return dirents.filter((dirent) => (kind === 'dir' ? dirent.isDirectory() : dirent.isFile())).map((dirent) => dirent.name);
}

// A subagent transcript is agent-<id>.jsonl (the name the usage ledger and the subagent hooks use); other files beside it are not transcripts.
const SUBAGENT_TRANSCRIPT = /^agent-[A-Za-z0-9_-]{1,128}\.jsonl$/;
// How many folders below a `subagents` folder the walk goes. Real layouts are shallow; the cap only bounds a tree that loops.
const SUBAGENT_DEPTH_LIMIT = 16;

// The agent transcripts in a `subagents` folder and in every folder below it, down to SUBAGENT_DEPTH_LIMIT. Links are not followed:
// namesIn lists real folders and files only, so a link into the tree cannot make the walk loop, and the cap ends any loop that remains.
async function subagentFiles(folder, depth = 0) {
  const files = (await namesIn(folder, 'file')).filter((name) => SUBAGENT_TRANSCRIPT.test(name)).map((name) => join(folder, name));
  if (depth === SUBAGENT_DEPTH_LIMIT) return files;
  for (const name of await namesIn(folder, 'dir')) files.push(...await subagentFiles(join(folder, name), depth + 1));
  return files;
}

// Claude Code transcripts: projects/<folder>/<session>.jsonl, and with `includeSubagents` the agent transcripts under
// projects/<folder>/<session>/subagents/, at any depth (see subagentFiles).
async function claudeFiles(claudeDir, includeSubagents) {
  const files = [];
  const projects = join(claudeDir, 'projects');
  for (const folder of await namesIn(projects, 'dir')) {
    const projectDir = join(projects, folder);
    for (const name of await namesIn(projectDir, 'file')) if (name.endsWith('.jsonl')) files.push(join(projectDir, name));
    if (!includeSubagents) continue;
    for (const session of await namesIn(projectDir, 'dir')) files.push(...await subagentFiles(join(projectDir, session, 'subagents')));
  }
  return files.map((file) => ({ file, source: 'claude' }));
}

// Codex sessions: <codexDir>/YYYY/MM/DD/<rollout>.jsonl.
async function codexFiles(codexDir) {
  const files = [];
  for (const year of await namesIn(codexDir, 'dir')) {
    for (const month of await namesIn(join(codexDir, year), 'dir')) {
      for (const day of await namesIn(join(codexDir, year, month), 'dir')) {
        const dayDir = join(codexDir, year, month, day);
        for (const name of await namesIn(dayDir, 'file')) if (name.endsWith('.jsonl')) files.push(join(dayDir, name));
      }
    }
  }
  return files.map((file) => ({ file, source: 'codex' }));
}

/**
 * Transcripts modified inside the window, oldest first. The window starts `days` back, or at `since` when given; it ends at `until`
 * when given (by file modification time). `claudeDir` defaults to the Claude config directory, `codexDir` to the sessions under CODEX_HOME,
 * or ~/.codex when it is unset; pass
 * null to leave a source out. With `includeSubagents`, the agent transcripts under each session's subagents/ folder are listed too, at any depth.
 * Transcripts are not opened here: a caller reads the ones it needs.
 */
export async function listTranscripts({
  days = 31,
  since,
  until,
  claudeDir = getClaudeConfigDir(),
  codexDir = join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'sessions'),
  includeSubagents = false,
  now = Date.now(),
} = {}) {
  const lower = since === undefined ? now - days * DAY_MS : toEpochMs(since);
  const upper = until === undefined ? Infinity : toEpochMs(until);
  const candidates = [];
  if (claudeDir) candidates.push(...await claudeFiles(claudeDir, includeSubagents));
  if (codexDir) candidates.push(...await codexFiles(codexDir));
  const listed = [];
  for (const candidate of candidates) {
    let mtimeMs;
    try {
      ({ mtimeMs } = await stat(candidate.file));
    } catch (error) {
      if (error.code === 'ENOENT') continue; // removed after it was listed
      throw error;
    }
    if (mtimeMs >= lower && mtimeMs <= upper) listed.push({ ...candidate, mtimeMs });
  }
  return listed.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

// A subagent writes its own transcript, <session>/subagents/agent-<agent_id>.jsonl, while transcript_path names the main session's
// transcript. A subagent never reads the main transcript: when its own file cannot be read, the history is '' (no transcript).
// Without an agent id the main transcript is the history.
export function historyPathOf(transcriptPath, sessionId, agentId) {
  if (!agentId) return transcriptPath;
  const file = join(dirname(transcriptPath), sessionId, 'subagents', `agent-${agentId}.jsonl`);
  try {
    accessSync(file, fsConstants.R_OK);
    return file;
  } catch {
    return '';
  }
}

/** The bytes a tail read takes from the end of a transcript: the last user message and the last tool calls of a session. */
export const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

/**
 * Reads the entries of the last `maxBytes` of a transcript, for the keys that need only its end. The line the cut falls in is
 * dropped. A transcript smaller than the cap is read whole. Throws the file system error when the file cannot be read.
 */
export async function readTranscriptTail(file, { maxBytes = TRANSCRIPT_TAIL_BYTES } = {}) {
  const { size } = await stat(file);
  const start = Math.max(0, size - maxBytes);
  const entries = [];
  let skipped = 0;
  let records = 0;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8', start }), crlfDelay: Infinity });
  let cut = start > 0;
  for await (const raw of lines) {
    if (cut) {
      cut = false;
      continue;
    }
    if (!raw.trim()) continue;
    let record;
    try { record = JSON.parse(raw); } catch { skipped += 1; continue; }
    if (!isObject(record)) { skipped += 1; continue; }
    records += 1;
    for (const entry of entriesOf(record, null)) entries.push({ ...entry, line: records });
  }
  return { entries, skipped, records, truncated: start > 0 };
}

// Bash calls of one transcript file in file order: { command, resultBytes, isError, agent, ts }. resultBytes is the UTF-8 size of the
// paired tool_result (0 when there is none). A call is counted once per tool_use id, so a row repeated after a compaction boundary
// (or written again under the same message id) adds nothing, while two calls of one message keep their own ids and both count.
export async function readBashCalls(file, { agent = null } = {}) {
  const { entries } = await readTranscript(file, { agent });
  const results = new Map();
  for (const entry of entries) {
    if (entry.kind === 'tool_result' && entry.toolUseId !== null && !results.has(entry.toolUseId)) results.set(entry.toolUseId, entry);
  }
  const counted = new Set();
  const calls = [];
  for (const entry of entries) {
    if (entry.kind !== 'tool_use' || entry.tool !== 'Bash' || entry.command === null) continue;
    if (entry.toolUseId !== null) {
      if (counted.has(entry.toolUseId)) continue;
      counted.add(entry.toolUseId);
    }
    const result = entry.toolUseId === null ? undefined : results.get(entry.toolUseId);
    calls.push({
      command: entry.command,
      resultBytes: result ? Buffer.byteLength(result.text ?? '', 'utf8') : 0,
      isError: result ? result.isError : false,
      agent: entry.agent,
      ts: entry.ts,
    });
  }
  return calls;
}

// Counts for the format probe. Each count is per record, not per entry.
export async function transcriptStats(file) {
  const { entries, skipped, records } = await readTranscript(file);
  const usageLines = new Set();
  const sidechainLines = new Set();
  const usageKeys = new Set();
  const linesByMessage = new Map();
  let compactBoundaries = 0;
  for (const entry of entries) {
    if (entry.usage) {
      usageLines.add(entry.line);
      for (const [key, value] of Object.entries(entry.usage)) if (typeof value === 'number') usageKeys.add(key);
    }
    if (entry.isSidechain) sidechainLines.add(entry.line);
    if (entry.kind === 'compaction') compactBoundaries += 1;
    if (entry.messageId) {
      const lines = linesByMessage.get(entry.messageId) ?? new Set();
      lines.add(entry.line);
      linesByMessage.set(entry.messageId, lines);
    }
  }
  let repeatedMessageIds = 0;
  for (const lines of linesByMessage.values()) if (lines.size > 1) repeatedMessageIds += 1;
  return {
    lines: records,
    skipped,
    usageRows: usageLines.size,
    repeatedMessageIds,
    sidechainRows: sidechainLines.size,
    compactBoundaries,
    usageKeys: [...usageKeys].sort(),
  };
}

/**
 * Counts of the user-role records of one transcript (kind 'user', and the isMeta records of kind 'meta') by the host's origin kind and
 * entrypoint: the probe that shows whether the host writes `origin.kind` and `entrypoint` on the owner's prompts (`absent` where the field is missing).
 */
export async function ownerStats(file) {
  const { entries, skipped } = await readTranscript(file);
  const stats = { file, skipped, users: 0, origin: {}, entrypoints: {}, isMeta: 0, isSidechain: 0 };
  for (const entry of entries) {
    if (entry.kind !== 'user' && !(entry.kind === 'meta' && entry.isMeta)) continue;
    stats.users += 1;
    const origin = entry.origin && typeof entry.origin.kind === 'string' ? entry.origin.kind : 'absent';
    stats.origin[origin] = (stats.origin[origin] ?? 0) + 1;
    const entrypoint = entry.entrypoint ?? 'absent';
    stats.entrypoints[entrypoint] = (stats.entrypoints[entrypoint] ?? 0) + 1;
    if (entry.isMeta) stats.isMeta += 1;
    if (entry.isSidechain) stats.isSidechain += 1;
  }
  return stats;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  hardenWindowsExeSearch();
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--stats') {
    transcriptStats(args[1]).then(
      (stats) => { process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`); },
      (error) => { process.stderr.write(`transcript-reader: ${error.message}\n`); process.exitCode = 1; },
    );
  } else if (args.length === 2 && args[0] === '--owner-stats') {
    ownerStats(args[1]).then(
      (stats) => { process.stdout.write(`${JSON.stringify(stats)}\n`); },
      (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; },
    );
  } else {
    process.stderr.write('usage: transcript-reader.mjs --stats <file.jsonl> | --owner-stats <transcript.jsonl>\n');
    process.exitCode = 2;
  }
}
