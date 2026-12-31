// Rules for the owner's own prompts, shared by the owner-goals scripts. Ported from the owner-goals export of claude-mem
// (plugin/skills/owner-goals/scripts/export_owner_prompts.py, Apache-2.0): the owner-typed test, the provenance check that drops prompts an
// agent wrote first, and the stripping of memory tags before anything is stored.

import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { offRecordEverSync } from '../../../../scripts/lib/off-record-gate.mjs';
import { readTranscript } from '../../../../scripts/lib/transcript-reader.mjs';

export const DAY_MS = 86_400_000;
// Agent text written this many days before a window can still be the source of a prompt inside it.
const PROVENANCE_DAYS = 9;
export const OWNER_ENTRYPOINTS = ['cli', 'claude-desktop', 'claude-vscode'];
// Codex sources a person starts a session from. Other sources (exec, subagents, MCP servers) write their prompts as an agent does.
const CODEX_INTERACTIVE_SOURCES = ['cli', 'vscode'];
// Codex writes the markers of an attached picture as input_text blocks of their own; the user_message event carries the typed text alone.
const CODEX_IMAGE_MARKER = /^<\/?image[\s>]/;
export const CODEX_INJECTED_PREFIXES = ['# AGENTS.md', '<environment_context', '<user_instructions', '<permissions', '<INSTRUCTIONS', '<turn_aborted', '<user_shell_command', '<skill', '<subagent_notification'];
export const MINIMUM_CHECKABLE_LENGTH = 160;
export const FINGERPRINT_LENGTH = 120;
export const LONG_ROLE_PROMPT_LENGTH = 400;
export const MAXIMUM_PROMPT_CHARACTERS = 3000;
const INDEX_KEY_LENGTH = 24;

const ROLE_ASSIGNMENT_OPENING = /^(You are (the|a|an|one|on|in) |Task: |Branch: )/;
const MEMORY_TAG_BLOCK = /<(private|claude-mem-context|system_instruction|system-instruction|persisted-output|system-reminder)>[\s\S]*?<\/\1>/g;
// Records the host, the desktop app or another agent writes as user text, not the owner: task and teammate messages, interrupts, local command
// output, side-session, CI and scheduled-task events, and the shell-command and editor-context blocks the host writes as user text without isMeta.
const HOST_RECORD_PREFIXES = ['<task-notification', '<teammate-message', '<agent-message', '<cross-session-message', '<system-reminder', '<local-command-stdout', '<local-command-stderr', '<bash-input', '<bash-stdout', '<bash-stderr', '<ide_opened_file', '<ide_selection', '[Request interrupted by user', 'Another Claude session sent a message:', '<side-sessions-event', '<ci-monitor-event', '<scheduled-task'];
const COMMAND_RECORD_PREFIXES = ['<command-name>', '<command-message>'];
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

export function stripMemoryTags(text) {
  return text.replace(MEMORY_TAG_BLOCK, '').trim();
}

// Tool inputs and function arguments are stored as JSON text; the text the owner would have seen has the escapes of that text undone.
export function unescapeJsonText(text) {
  return text.replace(/\\n/g, '\n').replace(/\\"/g, '"');
}

// Unicode letters and numbers in lower case, separated by single spaces: the form in which provenance is compared.
export function normalizeText(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// A user entry the owner typed: the host labels it a human prompt (when it carries the label), it comes from an interactive entrypoint
// (when it carries one), it is neither a subagent nor a meta record, and its text is not host or agent text (see ownerTextOf). A record
// without the label or the entrypoint is judged by the other rules alone.
export function isOwnerTyped(entry, entrypoints = OWNER_ENTRYPOINTS) {
  if (entry.kind !== 'user' || entry.isSidechain || entry.isMeta) return false;
  if (entry.origin && typeof entry.origin.kind === 'string' && entry.origin.kind !== 'human') return false;
  if (entry.entrypoint !== null && !entrypoints.includes(entry.entrypoint)) return false;
  return ownerTextOf(stripMemoryTags(entry.text ?? '')) !== null;
}

// The text of a user record the owner typed, or null when the record is host or agent text. A slash command carries the owner's text only in
// its arguments, so it yields those, and null when it has none.
export function ownerTextOf(text) {
  const trimmed = text.trimStart();
  if (COMMAND_RECORD_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    const args = COMMAND_ARGS.exec(trimmed);
    const argText = args ? args[1].trim() : '';
    return argText === '' ? null : argText;
  }
  return HOST_RECORD_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ? null : text;
}

// The fingerprint a prompt is checked by: the first FINGERPRINT_LENGTH characters of its normalized text. Null when the prompt is too short
// to check or opens in lower case (agents do not write that way).
function fingerprintOf(prompt) {
  const normalized = normalizeText(prompt.text);
  const first = prompt.text.charAt(0);
  const lowercaseOpening = first === first.toLowerCase() && first !== first.toUpperCase();
  return normalized.length >= MINIMUM_CHECKABLE_LENGTH && !lowercaseOpening ? normalized.slice(0, FINGERPRINT_LENGTH) : null;
}

// The prompts an agent wrote first, as a Set of the prompt objects. A prompt is agent-written when its fingerprint appears in an agent chunk
// written before it, or when it opens with a role assignment and is long. `prompts` are { epoch, text }; `agentChunks` are [{ epoch, text }]
// with the text normalized. The chunks are scanned once: each position of a chunk is looked up by its first INDEX_KEY_LENGTH characters, so
// the work follows the size of the text, not the number of prompts times the text.
export function agentWrittenPrompts(prompts, agentChunks) {
  const written = new Set(prompts.filter((prompt) => ROLE_ASSIGNMENT_OPENING.test(prompt.text) && prompt.text.length > LONG_ROLE_PROMPT_LENGTH));
  const byKey = new Map();
  for (const prompt of prompts) {
    const fingerprint = fingerprintOf(prompt);
    if (fingerprint === null || written.has(prompt)) continue;
    const key = fingerprint.slice(0, INDEX_KEY_LENGTH);
    byKey.set(key, [...(byKey.get(key) ?? []), { prompt, fingerprint }]);
  }
  for (const chunk of agentChunks) {
    for (let at = 0; at + INDEX_KEY_LENGTH <= chunk.text.length; at += 1) {
      const candidates = byKey.get(chunk.text.slice(at, at + INDEX_KEY_LENGTH));
      if (candidates === undefined) continue;
      for (const { prompt, fingerprint } of candidates) {
        if (!written.has(prompt) && chunk.epoch < prompt.epoch && chunk.text.startsWith(fingerprint, at)) written.add(prompt);
      }
    }
  }
  return written;
}

// Local time as YYYY-MM-DD HH:MM, the form of the prompt headers and of --since.
export function localMinute(epochMs) {
  const date = new Date(epochMs);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Where the agent text for the provenance check starts, for prompts from `lower` on.
export const provenanceStartOf = (lower) => lower - PROVENANCE_DAYS * DAY_MS;

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// One Codex session: its owner prompts when it is interactive, and the text its agent wrote (every session counts for provenance).
function readCodexSession(file) {
  const lines = readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim());
  const meta = parseLine(lines[0] ?? '')?.payload ?? {};
  const interactive = CODEX_INTERACTIVE_SOURCES.includes(meta.source) && meta.originator !== 'codex_exec';
  const records = lines.slice(1).map(parseLine).filter((record) => record && record.timestamp);
  // The owner's messages are the user_message events and the user response items. A response item that repeats an event's text is the event's
  // mirror and counts once: each event consumes one matching response item. Injected context among the response items is dropped by prefix.
  const eventCounts = new Map();
  for (const record of records) {
    if (record.type !== 'event_msg' || record.payload?.type !== 'user_message' || typeof record.payload.message !== 'string') continue;
    const key = stripMemoryTags(record.payload.message);
    eventCounts.set(key, (eventCounts.get(key) ?? 0) + 1);
  }
  const prompts = [];
  const chunks = [];
  const addPrompt = (epoch, text) => {
    const kept = stripMemoryTags(text);
    if (!interactive || !kept || CODEX_INJECTED_PREFIXES.some((prefix) => kept.startsWith(prefix))) return;
    prompts.push({ epoch, tool: 'codex', project: basename(meta.cwd || '?'), cwd: meta.cwd || null, session: String(meta.id ?? basename(file, '.jsonl')), text: kept });
  };
  for (const record of records) {
    const epoch = Date.parse(record.timestamp);
    const payload = record.payload ?? {};
    if (record.type === 'event_msg') {
      if (payload.type === 'user_message') addPrompt(epoch, typeof payload.message === 'string' ? payload.message : '');
    } else if (record.type === 'response_item') {
      if (payload.role === 'user') {
        const text = (Array.isArray(payload.content) ? payload.content : [])
          .filter((block) => block && block.type === 'input_text' && typeof block.text === 'string' && !CODEX_IMAGE_MARKER.test(block.text.trimStart()))
          .map((block) => block.text)
          .join('\n');
        const key = stripMemoryTags(text);
        if ((eventCounts.get(key) ?? 0) > 0) eventCounts.set(key, eventCounts.get(key) - 1);
        else addPrompt(epoch, text);
      } else if (payload.type === 'message' && payload.role === 'assistant') {
        const text = (Array.isArray(payload.content) ? payload.content : []).map((block) => (block && block.text) || '').join(' ');
        chunks.push({ epoch, text: normalizeText(text) });
      } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const text = String(payload.arguments || payload.input || '');
        chunks.push({ epoch, text: normalizeText(unescapeJsonText(text)) });
      }
    }
  }
  return { prompts, chunks };
}

// One Claude Code transcript: the owner-typed user entries, and the text of its assistant records (text blocks and tool inputs) joined per
// record, so a fingerprint that spans blocks of one record is found.
async function readClaudeTranscript(file) {
  const { entries } = await readTranscript(file, { dedupeUserPrompts: true, withInput: true });
  // A session switched off-record is read by no part of the owner-goals export: its file is skipped whole, as the autonomous memory skips it.
  const sessionId = entries.find((entry) => entry.sessionId)?.sessionId ?? basename(file, '.jsonl');
  if (offRecordEverSync(sessionId)) return { prompts: [], chunks: [] };
  const prompts = [];
  const records = new Map();
  const project = basename(dirname(file));
  const cwd = entries.find((entry) => entry.cwd)?.cwd ?? null;
  for (const entry of entries) {
    const epoch = Date.parse(entry.ts ?? '');
    if (!Number.isFinite(epoch)) continue;
    if (entry.kind === 'user' && isOwnerTyped(entry)) {
      const text = ownerTextOf(stripMemoryTags(entry.text ?? '')) ?? '';
      if (text) prompts.push({ epoch, tool: 'claude', project, cwd, session: entry.sessionId ?? basename(file, '.jsonl'), text });
    } else if (entry.role === 'assistant' && (entry.kind === 'text' || entry.kind === 'tool_use')) {
      const piece = entry.kind === 'text' ? entry.text ?? '' : unescapeJsonText(entry.inputJson ?? '');
      const record = records.get(entry.ts) ?? { epoch, parts: [] };
      record.parts.push(piece);
      records.set(entry.ts, record);
    }
  }
  const chunks = [...records.values()].map((record) => ({ epoch: record.epoch, text: normalizeText(record.parts.join(' ')) }));
  return { prompts, chunks };
}

// Owner prompts and agent text of the transcripts listed by listTranscripts. Prompts are kept inside the window, oldest first; agent text from
// provenanceStartOf(window.lower) on. A forked or branched session copies its earlier turns, with the same timestamps, into a transcript of its
// own: one copy counts, the first listed.
export async function readOwnerTranscripts(items, window) {
  const provenanceStart = provenanceStartOf(window.lower);
  const prompts = [];
  const seen = new Set();
  const chunks = [];
  for (const item of items) {
    const part = item.source === 'codex' ? readCodexSession(item.file) : await readClaudeTranscript(item.file);
    for (const prompt of part.prompts) {
      const key = `${prompt.tool}\u0000${prompt.epoch}\u0000${prompt.text}`;
      if (prompt.epoch >= window.lower && prompt.epoch < window.upper && !seen.has(key)) {
        seen.add(key);
        prompts.push(prompt);
      }
    }
    for (const chunk of part.chunks) if (chunk.epoch >= provenanceStart) chunks.push(chunk);
  }
  return { prompts: prompts.sort((a, b) => a.epoch - b.epoch), chunks };
}
