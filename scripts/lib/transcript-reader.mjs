// Reader of Claude Code session transcripts (JSONL). Shared by the session audit bundle (scripts/session-audit-bundle.mjs),
// the session history commands, autonomous memory and the owner-goals skill.
//
// The file is streamed line by line. A line that is not a JSON object is counted in `skipped` and left out.
// Each record gives one entry per content block:
//   { ts, role, kind, tool, toolUseId, target, input, text, chars, usage, messageId, isSidechain, agent,
//     origin, entrypoint, isMeta, sessionId, cwd }
// kind: 'user' (user text), 'text' (assistant text), 'thinking', 'tool_use', 'tool_result', 'image', 'compaction'.
// `usage` is set on the first entry of a record only, so a sum over entries counts a record once.
// `input` is the serialized input of a tool call. `origin` is the object the host writes for a message (or null), `entrypoint` the host
// entrypoint string (or null), `isMeta` the record's meta flag, `sessionId` and `cwd` the record's session and working directory.
// `agent` is the subagent file name (agent-<id>) for entries read from a subagent transcript, otherwise null.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Input fields that name what a tool call acts on; the first one present is the target.
const TARGET_KEYS = ['file_path', 'path', 'notebook_path', 'command', 'pattern', 'url', 'description'];

function targetOf(input) {
  if (!isObject(input)) return null;
  for (const key of TARGET_KEYS) if (typeof input[key] === 'string') return input[key];
  return null;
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
  const host = {
    origin: isObject(record.origin) ? record.origin : null,
    entrypoint: typeof record.entrypoint === 'string' ? record.entrypoint : null,
    isMeta: record.isMeta === true,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
    cwd: typeof record.cwd === 'string' ? record.cwd : null,
  };
  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    return [{ ts, role: 'system', kind: 'compaction', tool: null, toolUseId: null, target: null, input: null, text: null, chars: 0, usage: null, messageId: null, isSidechain, agent, ...host }];
  }
  const message = isObject(record.message) ? record.message : {};
  const role = typeof message.role === 'string' ? message.role : (typeof record.type === 'string' ? record.type : null);
  const messageId = typeof message.id === 'string' ? message.id : null;
  const usage = isObject(message.usage) ? message.usage : null;
  const blocks = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : (Array.isArray(message.content) ? message.content : []);
  const entries = [];
  for (const block of blocks) {
    if (!isObject(block)) continue;
    const base = { ts, role, tool: null, toolUseId: null, target: null, input: null, text: null, chars: 0, messageId, isSidechain, agent, ...host };
    if (block.type === 'text' && typeof block.text === 'string') {
      entries.push({ ...base, kind: role === 'user' ? 'user' : 'text', text: block.text, chars: block.text.length });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      entries.push({ ...base, kind: 'thinking' });
    } else if (block.type === 'tool_use') {
      const serialized = JSON.stringify(block.input ?? null) ?? '';
      entries.push({ ...base, kind: 'tool_use', tool: typeof block.name === 'string' ? block.name : null, toolUseId: typeof block.id === 'string' ? block.id : null, target: targetOf(block.input), input: serialized, chars: serialized.length });
    } else if (block.type === 'tool_result') {
      const text = resultText(block.content);
      entries.push({ ...base, kind: 'tool_result', toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : null, text, chars: text.length });
    } else if (block.type === 'image') {
      entries.push({ ...base, kind: 'image' });
    }
  }
  if (entries.length > 0) entries[0].usage = usage;
  return entries;
}

// Reads a transcript file. Throws the file system error when the file cannot be read (ENOENT for a missing file).
export async function readTranscript(file, { agent = null } = {}) {
  await stat(file);
  const entries = [];
  let skipped = 0;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    let record;
    try { record = JSON.parse(raw); } catch { skipped += 1; continue; }
    if (!isObject(record)) { skipped += 1; continue; }
    entries.push(...entriesOf(record, agent));
  }
  return { entries, skipped };
}

/**
 * Counts of the user records of one transcript by the host's origin kind and entrypoint: the probe that shows whether the host writes
 * `origin.kind` and `entrypoint` on the owner's prompts (`absent` where the field is missing).
 */
export async function ownerStats(file) {
  const { entries, skipped } = await readTranscript(file);
  const stats = { file, skipped, users: 0, origin: {}, entrypoints: {}, isMeta: 0, isSidechain: 0 };
  for (const entry of entries) {
    if (entry.kind !== 'user') continue;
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
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--owner-stats') {
    try {
      process.stdout.write(`${JSON.stringify(await ownerStats(args[1]))}\n`);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  } else {
    process.stderr.write('usage: transcript-reader.mjs --owner-stats <transcript.jsonl>\n');
    process.exitCode = 2;
  }
}
