// Reader of Claude Code session transcripts (JSONL). Shared by the session audit bundle (scripts/session-audit-bundle.mjs)
// and the session history commands and autonomous memory that come after it.
//
// The file is streamed line by line. A line that is not a JSON object is counted in `skipped` and left out.
// Each record gives one entry per content block:
//   { ts, role, kind, tool, toolUseId, target, targetKey, text, chars, usage, messageId, isSidechain, agent }
// A tool_result entry also has `isError`: the is_error flag of its block (a failed tool call).
// kind: 'user' (text the user typed), 'meta' (user-role text that the transcript marks as not typed by the user: isMeta,
// such as command caveats and injected context, or isCompactSummary, the summary written by /compact; the summary is
// written by the assistant), 'notification' (native task-notification envelopes in user-role text), 'text' (assistant
// text), 'thinking', 'tool_use', 'tool_result', 'image', 'compaction'.
// `target` of a tool_use entry is the first target field of its input, and `targetKey` names that field (file_path, path,
// notebook_path, command, pattern, url or description); both are null for other entries.
// `usage` is set on the first entry of a record only, so a sum over entries counts a record once.
// `agent` is the subagent file name (agent-<id>) for entries read from a subagent transcript, otherwise null.
// A `tool_use` entry of the Bash tool also carries `command`, the command text (null for every other entry).
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Input fields that name what a tool call acts on; the first one present is the target.
const TARGET_KEYS = ['file_path', 'path', 'notebook_path', 'command', 'pattern', 'url', 'description'];

function targetOf(input) {
  if (!isObject(input)) return null;
  for (const key of TARGET_KEYS) if (typeof input[key] === 'string') return { key, value: input[key] };
  return null;
}

// Native background-task notification envelopes arrive as user-role text without isMeta; they are evidence, not user requests.
function isTaskNotificationText(text) {
  const trimmed = text.trim();
  if (/^<task-notification(?:\s[^>]*)?>[\s\S]*<\/task-notification>$/.test(trimmed)) return true;
  if (/^<(?:task[-_]id)>[^<]+<\/(?:task[-_]id)>[\s\S]*<status>/i.test(trimmed)) return true;
  const nativeAt = trimmed.indexOf('<task-notification');
  return nativeAt > 0 && nativeAt <= 100
    && /^\[(?:SYSTEM NOTIFICATION|Background task)/i.test(trimmed)
    && /<\/task-notification>\s*$/.test(trimmed);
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
    return [{ ts, role: 'system', kind: 'compaction', tool: null, toolUseId: null, target: null, text: null, chars: 0, usage: null, messageId: null, isSidechain, agent }];
  }
  const message = isObject(record.message) ? record.message : {};
  const role = typeof message.role === 'string' ? message.role : (typeof record.type === 'string' ? record.type : null);
  const messageId = typeof message.id === 'string' ? message.id : null;
  const usage = isObject(message.usage) ? message.usage : null;
  const meta = record.isMeta === true || record.isCompactSummary === true;
  const blocks = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : (Array.isArray(message.content) ? message.content : []);
  const entries = [];
  for (const block of blocks) {
    if (!isObject(block)) continue;
    const base = { ts, role, tool: null, toolUseId: null, target: null, targetKey: null, text: null, chars: 0, messageId, isSidechain, agent };
    if (block.type === 'text' && typeof block.text === 'string') {
      const kind = role === 'user' ? (meta ? 'meta' : isTaskNotificationText(block.text) ? 'notification' : 'user') : 'text';
      entries.push({ ...base, kind, text: block.text, chars: block.text.length });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      entries.push({ ...base, kind: 'thinking' });
    } else if (block.type === 'tool_use') {
      const serialized = JSON.stringify(block.input ?? null) ?? '';
      const command = block.name === 'Bash' && isObject(block.input) && typeof block.input.command === 'string' ? block.input.command : null;
      const named = targetOf(block.input);
      entries.push({ ...base, kind: 'tool_use', tool: typeof block.name === 'string' ? block.name : null, toolUseId: typeof block.id === 'string' ? block.id : null, target: named?.value ?? null, targetKey: named?.key ?? null, chars: serialized.length, command });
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

// Calls `visit(entry)` for each entry of a transcript file, in order, without keeping the entries. Returns the number of skipped
// lines. Throws the file system error when the file cannot be read (ENOENT for a missing file).
export async function forEachTranscriptEntry(file, visit, { agent = null } = {}) {
  await stat(file);
  let skipped = 0;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    let record;
    try { record = JSON.parse(raw); } catch { skipped += 1; continue; }
    if (!isObject(record)) { skipped += 1; continue; }
    for (const entry of entriesOf(record, agent)) visit(entry);
  }
  return skipped;
}

// Reads a transcript file into its entries and the count of skipped lines (see forEachTranscriptEntry).
export async function readTranscript(file, { agent = null } = {}) {
  const entries = [];
  const skipped = await forEachTranscriptEntry(file, (entry) => entries.push(entry), { agent });
  return { entries, skipped };
}
