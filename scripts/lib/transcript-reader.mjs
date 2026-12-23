// Reader of Claude Code session transcripts (JSONL). Shared by the session audit bundle (scripts/session-audit-bundle.mjs)
// and the omc session commands (src/features/session-history-search/transcript.ts).
//
// The file is streamed line by line. A line that is not a JSON object is counted in `skipped` and left out.
// Each record gives one entry per content block:
//   { ts, role, model, kind, tool, toolUseId, target, targetKey, command, input, isError, text, chars, usage, messageId, isSidechain, agent, line }
// A tool_result entry also has `isError`: the is_error flag of its block (a failed tool call).
// kind: 'user' (text the user typed), 'meta' (user-role text that the transcript marks as not typed by the user: isMeta,
// such as command caveats and injected context, or isCompactSummary, the summary written by /compact; the summary is
// written by the assistant; or a system notice: promptSource system, or the interruption marker unless promptSource is typed),
// 'notification' (task-notification envelopes in user-role text: origin task-notification, a bare envelope, or an envelope in
// a system notice, wherever it sits in the text), 'text' (assistant text), 'thinking', 'tool_use',
// 'tool_result', 'image', 'compaction'.
// `target` of a tool_use entry is the first target field of its input, and `targetKey` names that field (file_path, path,
// notebook_path, command, pattern, url or description); both are null for other entries.
// written by the assistant), 'text' (assistant text), 'thinking', 'tool_use', 'tool_result', 'image', 'compaction'.
// `command` is the input command of a tool_use (null for other tools) and `input` the whole input object of a tool call;
// `isError` is the is_error flag of a tool result. `input` and `isError` are null on other kinds.
// `usage` is set on the first entry of a record only, so a sum over entries counts a record once.
// `line` numbers the records of one file from 1 (lines that are not JSON objects are not numbered), so the entries
// of one record share it. `agent` is the subagent file name (agent-<id>) for entries read from a subagent transcript.
//
// readTranscript also returns `lastAssistantText` (the last assistant text of the main session) and `filesTouched`
// (the unique paths of Write and Edit calls, in order of first use).
//
// Format probe: `node scripts/lib/transcript-reader.mjs --stats <file>` prints the counts of usage rows, repeated
// message ids, sidechain rows and compaction rows as JSON.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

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

// Tools whose target is a file the session changed.
const WRITE_TOOLS = new Set(['Write', 'Edit']);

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

// Text of a tool result: a plain string, or the text blocks of a content array.
function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Entries of one record (one JSONL line).
export function entriesOf(record, agent = null) {
  const ts = typeof record.timestamp === 'string' ? record.timestamp : null;
  const isSidechain = record.isSidechain === true;
  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    return [{ ts, role: 'system', model: null, kind: 'compaction', tool: null, toolUseId: null, target: null, command: null, input: null, isError: null, text: null, chars: 0, usage: null, messageId: null, isSidechain, agent }];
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
    const base = { ts, role, model, tool: null, toolUseId: null, target: null, targetKey: null, command: null, input: null, isError: null, text: null, chars: 0, messageId, isSidechain, agent };
    if (block.type === 'text' && typeof block.text === 'string') {
      const kind = role === 'user' ? (meta ? 'meta' : isTaskNotification(record, block.text) ? 'notification' : isSystemNotice(record, block.text) ? 'meta' : 'user') : 'text';
      entries.push({ ...base, kind, text: block.text, chars: block.text.length });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      entries.push({ ...base, kind: 'thinking' });
    } else if (block.type === 'tool_use') {
      const serialized = JSON.stringify(block.input ?? null) ?? '';
      const command = isObject(block.input) && typeof block.input.command === 'string' ? block.input.command : null;
      const named = targetOf(block.input);
      entries.push({ ...base, kind: 'tool_use', tool: typeof block.name === 'string' ? block.name : null, toolUseId: typeof block.id === 'string' ? block.id : null, target: named?.value ?? null, targetKey: named?.key ?? null, command, input: isObject(block.input) ? block.input : null, chars: serialized.length });
    } else if (block.type === 'tool_result') {
      const text = resultText(block.content);
      entries.push({ ...base, kind: 'tool_result', toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : null, text, chars: text.length, isError: block.is_error === true });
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

// Unique paths of the Write and Edit calls, in order of first use.
function filesTouchedOf(entries) {
  const paths = new Set();
  for (const entry of entries) {
    if (entry.kind === 'tool_use' && WRITE_TOOLS.has(entry.tool) && entry.target) paths.add(entry.target);
  }
  return [...paths];
}

// Reads a transcript file. Throws the file system error when the file cannot be read (ENOENT for a missing file).
export async function readTranscript(file, { agent = null } = {}) {
  await stat(file);
  const entries = [];
  let skipped = 0;
  let records = 0;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    let record;
    try { record = JSON.parse(raw); } catch { skipped += 1; continue; }
    if (!isObject(record)) { skipped += 1; continue; }
    records += 1;
    for (const entry of entriesOf(record, agent)) entries.push({ ...entry, line: records });
  }
  return { entries, skipped, records, lastAssistantText: lastAssistantTextOf(entries), filesTouched: filesTouchedOf(entries) };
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

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [flag, file] = process.argv.slice(2);
  if (flag !== '--stats' || !file) {
    process.stderr.write('usage: transcript-reader.mjs --stats <file.jsonl>\n');
    process.exitCode = 2;
  } else {
    transcriptStats(file).then(
      (stats) => { process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`); },
      (error) => { process.stderr.write(`transcript-reader: ${error.message}\n`); process.exitCode = 1; },
    );
  }
}
