/**
 * What a team worker has done, read from the conversation it runs in: its Claude or Codex transcript, or, when no
 * conversation is recorded for the current launch, the panel of its pane. A read returns the entries after a cursor.
 * For a transcript the cursor is the byte offset after the last whole record read, so a record that is still being
 * written is read once it is complete. For a panel the cursor is the hash of the text last shown.
 */
import { createHash } from 'crypto';
import { existsSync, readdirSync } from 'fs';
import { open, type FileHandle } from 'fs/promises';
import { join } from 'path';
import { entriesOf } from '../../scripts/lib/transcript-reader.mjs';
import { isRecord } from '../features/session-import/builder.js';
import {
  eventMessage,
  messageKey,
  responseMessage,
  summarizeArguments,
  type RolloutMessage,
} from '../features/session-import/codex.js';
import { redactImportedText } from '../features/session-import/redact.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';
import { configuredPaneOwnership } from './runtime-v2.js';
import { readOwnedTeamPane } from './tmux-session.js';
import type { TeamConfig, WorkerInfo } from './types.js';
import {
  locateTranscript,
  readWorkerConversation,
  resolveWorkerConversation,
  type WorkerConversation,
} from './worker-conversation.js';

export type WorkerReadSource = 'claude' | 'codex' | 'terminal';

export interface WorkerReadEntry {
  ts: string | null;
  kind: 'prompt' | 'answer' | 'tool' | 'tool_error';
  text: string;
}

export interface WorkerReadResult {
  source: WorkerReadSource;
  source_note: string | null;
  session_id: string | null;
  entries: WorkerReadEntry[];
  last_answer: WorkerReadEntry | null;
  last_entry_at: string | null;
  cursor: string;
  more: boolean;
  restarted: boolean;
}

/** The bytes a transcript read takes from its end, and the longest record read whole. */
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
/** The text a forward read returns at most; it stops at a record boundary once this much text is read. */
const READ_TEXT_BYTES = 32 * 1024;
const TEXT_MAX_CHARS = 2000;
const DEFAULT_LIMIT = 40;
/** The unpaired Codex messages a cursor keeps, so a copy of a message that is still pending is recognised. */
const PENDING_MAX = 8;
const SCAN_CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;
const OVERSIZED_RECORD_TEXT = '(record larger than 2 MiB skipped)';
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** A Codex message awaiting its copy: `f` is `r` for a response item, `e` for an event message; `h` is a short message hash. */
interface PendingMessage {
  f: 'r' | 'e';
  h: string;
}

interface FileCursor {
  v: 1;
  source: 'claude' | 'codex';
  session: string;
  offset: number;
  pending: PendingMessage[];
}

interface PanelCursor {
  v: 1;
  source: 'terminal';
  session: string;
  sha: string;
}

type Cursor = FileCursor | PanelCursor;

/** A line of a transcript: `end` is the offset after its newline; `text` is null for a record too long to keep. */
interface RawLine {
  end: number;
  text: string | null;
}

type Mapper = (record: Record<string, unknown>) => WorkerReadEntry[];

/** The fields of an entriesOf entry (scripts/lib/transcript-reader.mjs) that the read uses. */
interface ClaudeEntry {
  ts: string | null;
  kind: string;
  text: string | null;
  tool: string | null;
  target: string | null;
  isError?: boolean;
  isSidechain: boolean;
}

interface Consumed {
  entries: WorkerReadEntry[];
  end: number;
}

/** The conversation a read follows: the recorded one, or the one a parked worker was parked with. */
export type ReadConversation = Pick<WorkerConversation, 'provider' | 'session_id' | 'transcript_path' | 'cwd'>;

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function isPendingMessage(value: unknown): value is PendingMessage {
  return isRecord(value) && (value.f === 'r' || value.f === 'e') && typeof value.h === 'string';
}

function decodeCursor(text: string): Cursor {
  const invalid = new Error('Invalid cursor');
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw invalid;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw invalid;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.session !== 'string') throw invalid;
  const session = parsed.session;
  const source = parsed.source;
  if (source === 'terminal') {
    if (typeof parsed.sha !== 'string') throw invalid;
    return { v: 1, source, session, sha: parsed.sha };
  }
  const offset = parsed.offset;
  const pending = parsed.pending;
  if (source !== 'claude' && source !== 'codex') throw invalid;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw invalid;
  if (!Array.isArray(pending) || pending.length > PENDING_MAX || !pending.every(isPendingMessage)) throw invalid;
  return { v: 1, source, session, offset, pending };
}

/** Clipped text of an entry: redacted, then cut to TEXT_MAX_CHARS. */
function clip(text: string): string {
  return truncate(redactImportedText(text).value);
}

function truncate(text: string): string {
  return text.length > TEXT_MAX_CHARS ? `${text.slice(0, TEXT_MAX_CHARS - 3)}...` : text;
}

/** The end of `text` clipped to TEXT_MAX_CHARS: the newest lines of a panel are at its end. */
function tailText(text: string): string {
  return text.length > TEXT_MAX_CHARS ? `...${text.slice(-(TEXT_MAX_CHARS - 3))}` : text;
}

/** One entry of `text`, or none when the text is blank. */
function textEntry(ts: string | null, kind: WorkerReadEntry['kind'], text: string): WorkerReadEntry[] {
  if (text.trim() === '') return [];
  return [{ ts, kind, text: clip(text) }];
}

function toolText(name: string, target: string): string {
  return target.trim() === '' ? name : `${name}: ${target}`;
}

function timestampOf(record: Record<string, unknown>): string | null {
  return typeof record.timestamp === 'string' ? record.timestamp : null;
}

/** Claude entries: prompts, answers, tool calls and failed tool results. Thinking, successful results and sidechains are left out. */
function claudeEntries(record: Record<string, unknown>): WorkerReadEntry[] {
  const found: ClaudeEntry[] = entriesOf(record);
  const out: WorkerReadEntry[] = [];
  for (const entry of found) {
    if (entry.isSidechain) continue;
    if (entry.kind === 'user') out.push(...textEntry(entry.ts, 'prompt', entry.text ?? ''));
    else if (entry.kind === 'text') out.push(...textEntry(entry.ts, 'answer', entry.text ?? ''));
    else if (entry.kind === 'tool_use') out.push(...textEntry(entry.ts, 'tool', toolText(entry.tool ?? 'tool', entry.target ?? '')));
    else if (entry.kind === 'tool_result' && entry.isError) out.push(...textEntry(entry.ts, 'tool_error', entry.text ?? ''));
  }
  return out;
}

/**
 * A message once per copy. The first of a pair is shown and kept as pending; the second, in the other record family,
 * is its copy: the pending entry is dropped and nothing is shown.
 */
function mirroredMessage(message: RolloutMessage, family: 'r' | 'e', pending: PendingMessage[], ts: string | null): WorkerReadEntry[] {
  if (message.text.trim() === '') return [];
  const h = createHash('sha256').update(messageKey(message)).digest('hex').slice(0, 16);
  const copy = pending.findIndex((item) => item.h === h && item.f !== family);
  if (copy !== -1) {
    pending.splice(copy, 1);
    return [];
  }
  pending.push({ f: family, h });
  if (pending.length > PENDING_MAX) pending.shift();
  return textEntry(ts, message.role === 'user' ? 'prompt' : 'answer', message.text);
}

function codexToolEntries(payload: Record<string, unknown>, ts: string | null): WorkerReadEntry[] {
  const name = typeof payload.name === 'string' ? payload.name : 'tool';
  switch (payload.type) {
    case 'function_call':
      return textEntry(ts, 'tool', toolText(name, summarizeArguments(payload.arguments, (text) => redactImportedText(text).value)));
    case 'custom_tool_call':
      return textEntry(ts, 'tool', toolText(name, typeof payload.input === 'string' ? payload.input : ''));
    case 'local_shell_call': {
      const action = payload.action;
      const command = isRecord(action) && Array.isArray(action.command) ? action.command.join(' ') : '';
      return textEntry(ts, 'tool', toolText('shell', command));
    }
    default:
      return [];
  }
}

/** Codex entries: messages of both record families (each once), and tool calls. */
function codexEntries(record: Record<string, unknown>, pending: PendingMessage[]): WorkerReadEntry[] {
  const payload = record.payload;
  if (!isRecord(payload)) return [];
  const ts = timestampOf(record);
  if (record.type === 'event_msg') {
    const message = eventMessage(payload);
    return message ? mirroredMessage(message, 'e', pending, ts) : [];
  }
  if (record.type !== 'response_item') return [];
  if (payload.type === 'message') {
    const message = responseMessage(record);
    return message ? mirroredMessage(message, 'r', pending, ts) : [];
  }
  return codexToolEntries(payload, ts);
}

function mapLine(text: string, mapper: Mapper): WorkerReadEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  return isRecord(value) ? mapper(value) : [];
}

/**
 * The line that holds the byte at `from` or starts after it and ends before `limit`, read in chunks. A line longer than
 * TRANSCRIPT_TAIL_BYTES is scanned without being kept and comes back with null text. Null when no line end lies before
 * `limit`: the line is still being written.
 */
async function findLine(file: FileHandle, from: number, limit: number): Promise<RawLine | null> {
  const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
  const parts: Buffer[] = [];
  let length = 0;
  for (let at = from; at < limit; ) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(SCAN_CHUNK_BYTES, limit - at), at);
    if (bytesRead === 0) return null;
    const newline = buffer.subarray(0, bytesRead).indexOf(NEWLINE);
    const take = newline === -1 ? bytesRead : newline;
    length += take;
    if (length <= TRANSCRIPT_TAIL_BYTES) parts.push(Buffer.from(buffer.subarray(0, take)));
    if (newline !== -1) {
      return {
        end: at + newline + 1,
        text: length <= TRANSCRIPT_TAIL_BYTES ? Buffer.concat(parts).toString('utf8') : null,
      };
    }
    at += bytesRead;
  }
  return null;
}

/** The bytes from `from` to `to`, read by one call where the file allows it; fewer only at the end of the file. */
async function readBytes(file: FileHandle, from: number, to: number): Promise<Buffer> {
  const bytes = Buffer.alloc(to - from);
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, from + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled === bytes.length ? bytes : bytes.subarray(0, filled);
}

/**
 * The whole lines from `from` on that end within TRANSCRIPT_TAIL_BYTES of it, taken from one window read. When no line
 * end lies in the window, the first line runs past it: that line alone is read in chunks (findLine), so only a line too
 * long to keep comes back with null text.
 */
async function readLines(file: FileHandle, size: number, from: number): Promise<RawLine[]> {
  const bytes = await readBytes(file, from, Math.min(size, from + TRANSCRIPT_TAIL_BYTES));
  const lines: RawLine[] = [];
  let at = 0;
  let newline = bytes.indexOf(NEWLINE);
  while (newline !== -1) {
    lines.push({ end: from + newline + 1, text: bytes.toString('utf8', at, newline) });
    at = newline + 1;
    newline = bytes.indexOf(NEWLINE, at);
  }
  if (lines.length === 0 && from < size) {
    const line = await findLine(file, from, size);
    if (line !== null) lines.push(line);
  }
  return lines;
}

/** The offset just after the last line end before `before`, or 0 when there is none. */
async function lineStartBefore(file: FileHandle, before: number): Promise<number> {
  const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
  for (let end = before; end > 0; ) {
    const start = Math.max(0, end - SCAN_CHUNK_BYTES);
    const { bytesRead } = await file.read(buffer, 0, end - start, start);
    const newline = buffer.subarray(0, bytesRead).lastIndexOf(NEWLINE);
    if (newline !== -1) return start + newline + 1;
    end = start;
  }
  return 0;
}

/** Maps the lines in order. With `cutAt`, stops after the record that brings the entries to `cutAt` or the text to READ_TEXT_BYTES. */
function consume(lines: RawLine[], from: number, mapper: Mapper, cutAt: number | null): Consumed {
  const entries: WorkerReadEntry[] = [];
  let bytes = 0;
  let end = from;
  for (const line of lines) {
    const mapped: WorkerReadEntry[] = line.text === null
      ? [{ ts: null, kind: 'tool', text: OVERSIZED_RECORD_TEXT }]
      : mapLine(line.text, mapper);
    for (const entry of mapped) bytes += Buffer.byteLength(entry.text);
    entries.push(...mapped);
    end = line.end;
    if (cutAt !== null && (entries.length >= cutAt || bytes >= READ_TEXT_BYTES)) break;
  }
  return { entries, end };
}

function lastAnswer(entries: WorkerReadEntry[]): WorkerReadEntry | null {
  return entries.findLast((entry) => entry.kind === 'answer') ?? null;
}

function lastEntryAt(entries: WorkerReadEntry[]): string | null {
  return entries.findLast((entry) => entry.ts !== null)?.ts ?? null;
}

/** The cursor as a forward position in this transcript, or null when it belongs to another source, session or length. */
function resumableCursor(cursor: Cursor | null, provider: 'claude' | 'codex', session: string, size: number): FileCursor | null {
  if (cursor === null || cursor.source === 'terminal') return null;
  return cursor.source === provider && cursor.session === session && cursor.offset <= size ? cursor : null;
}

/**
 * A transcript read. Without a usable cursor it takes the last TRANSCRIPT_TAIL_BYTES and the last `limit` entries of
 * that. With one it reads forward from the cursor, up to `limit` entries or READ_TEXT_BYTES of text.
 */
async function readTranscriptFile(
  file: FileHandle,
  conversation: ReadConversation,
  cursor: Cursor | null,
  limit: number,
): Promise<WorkerReadResult> {
  const { size } = await file.stat();
  const provider = conversation.provider;
  const session = conversation.session_id;
  const resume = resumableCursor(cursor, provider, session, size);
  const pending: PendingMessage[] = resume ? [...resume.pending] : [];
  const mapper: Mapper = provider === 'codex' ? (record) => codexEntries(record, pending) : claudeEntries;

  let from = 0;
  let lines: RawLine[];
  if (resume) {
    from = resume.offset;
    lines = await readLines(file, size, from);
  } else {
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    if (start > 0) {
      // The line that holds the byte before `start` is cut at `start`; the first whole line starts after its end.
      const boundary = await findLine(file, start - 1, size);
      from = boundary ? boundary.end : await lineStartBefore(file, start);
      // A line cut at `start` that ends at the end of the file starts before the tail, so it is longer than the tail.
      lines = boundary?.end === size ? [{ end: size, text: null }] : await readLines(file, size, from);
    } else {
      lines = await readLines(file, size, 0);
    }
  }
  const consumed = consume(lines, from, mapper, resume ? limit : null);
  const chunk = consumed.entries;
  return {
    source: provider,
    source_note: null,
    session_id: session,
    entries: resume ? chunk : chunk.slice(-limit),
    last_answer: lastAnswer(chunk),
    last_entry_at: lastEntryAt(chunk),
    cursor: encodeCursor({ v: 1, source: provider, session, offset: consumed.end, pending }),
    more: (await findLine(file, consumed.end, size)) !== null,
    restarted: cursor !== null && resume === null,
  };
}

/**
 * The text of the worker's panel; null when it cannot be read: none is configured, the worker is parked, or the capture
 * failed. An empty pane is ''.
 */
async function panelText(config: TeamConfig, worker: WorkerInfo, paneText: string | undefined): Promise<string | null> {
  if (paneText !== undefined) return paneText;
  if (worker.parked !== undefined) return null;
  const ownership = configuredPaneOwnership(config, worker);
  return ownership ? readOwnedTeamPane(ownership) : null;
}

/**
 * The panel as one answer. The cursor holds the hash of the redacted text: the same text gives no entries again. A panel
 * that cannot be read shows nothing and keeps the hash the cursor holds.
 */
async function readPanel(
  config: TeamConfig,
  worker: WorkerInfo,
  paneText: string | undefined,
  cursor: Cursor | null,
  sourceNote: string,
  sessionId: string | null,
): Promise<WorkerReadResult> {
  const text = await panelText(config, worker, paneText);
  // Without a conversation, a panel that cannot be read is an error; an empty one is not. A parked worker has no panel by design.
  if (text === null && sessionId === null && worker.parked === undefined) {
    throw new Error(`The panel of ${worker.name} cannot be read and no conversation is recorded.`);
  }
  const value = text === null ? null : redactImportedText(text).value;
  const session = worker.pane_id ?? '';
  const resume = cursor?.source === 'terminal' && cursor.session === session ? cursor : null;
  const sha = value === null && resume !== null
    ? resume.sha
    : createHash('sha256').update(value ?? '').digest('hex');
  const unchanged = resume !== null && resume.sha === sha;
  const entries: WorkerReadEntry[] = value === null || unchanged || value === ''
    ? []
    : [{ ts: null, kind: 'answer', text: tailText(value) }];
  return {
    source: 'terminal',
    source_note: sourceNote,
    session_id: sessionId,
    entries,
    last_answer: lastAnswer(entries),
    last_entry_at: null,
    cursor: encodeCursor({ v: 1, source: 'terminal', session, sha }),
    more: false,
    restarted: cursor !== null && resume === null,
  };
}

/** The conversation a parked worker was parked with, or null when none was recorded or its provider has no transcript here. */
function parkedConversationOf(worker: WorkerInfo, cwd: string): ReadConversation | null {
  const parked = worker.parked?.conversation;
  if (!parked || (parked.provider !== 'claude' && parked.provider !== 'codex')) return null;
  return {
    provider: parked.provider,
    session_id: parked.session_id,
    transcript_path: parked.transcript_path,
    cwd: worker.working_dir ?? cwd,
  };
}

/**
 * The conversation a read follows. A parked worker with a recorded conversation follows the one it was parked with, whichever
 * launch recorded the current one. Otherwise it is the recorded conversation of the worker's launch attempt and provider. Discover never
 * applies to a parked worker; without discover nothing is looked up or written.
 */
export async function conversationOf(
  config: TeamConfig,
  worker: WorkerInfo,
  cwd: string,
  discover: boolean,
): Promise<{ conversation: ReadConversation | null; earlier: boolean }> {
  if (worker.parked?.conversation) return { conversation: parkedConversationOf(worker, cwd), earlier: false };
  const recorded = await readWorkerConversation(config.name, worker.name, cwd);
  const earlier = recorded !== null
    && recorded.launch_attempt_id !== null
    && recorded.launch_attempt_id !== worker.launch_attempt_id;
  if (discover && worker.parked === undefined) {
    return { conversation: await resolveWorkerConversation(config, worker, cwd), earlier };
  }
  const sameProvider = recorded?.provider === worker.worker_cli;
  return { conversation: earlier || !sameProvider ? null : recorded, earlier };
}

function transcriptOf(worker: WorkerInfo, conversation: ReadConversation): string | null {
  const located = locateTranscript(worker, conversation);
  if (located !== null || conversation.provider !== 'claude') return located;
  return claudeTranscriptPath(conversation.cwd, conversation.session_id);
}

function noConversationNote(worker: WorkerInfo, earlier: boolean): string {
  if (worker.worker_cli !== 'claude' && worker.worker_cli !== 'codex') return 'this provider has no readable transcript';
  return earlier ? 'the recorded conversation belongs to an earlier launch' : 'no recorded conversation';
}

/**
 * The Claude transcript of a session: under the projects directory of `cwd`, else under any other project directory.
 * Null when there is none.
 */
export function claudeTranscriptPath(cwd: string, sessionId: string): string | null {
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;
  const projects = join(getClaudeConfigDir(), 'projects');
  const file = `${sessionId}.jsonl`;
  const own = join(projects, encodeProjectPath(cwd), file);
  if (existsSync(own)) return own;
  let dirs: string[];
  try {
    dirs = readdirSync(projects);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const path = join(projects, dir, file);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * The entries of a worker since `cursor`. The conversation is the one recorded for the worker's current launch attempt and
 * provider, or, for a parked worker with one recorded, the one it was parked with. A conversation of an earlier launch is
 * not read. With `discover`, a worker that is not parked also has its conversation looked up: a Codex worker without a
 * record has its rollout found and recorded. Without a readable transcript the worker's panel is read. A cursor that does
 * not decode throws `Invalid cursor`. With no conversation and no panel to read, a worker that is not parked throws
 * `The panel of <worker> cannot be read and no conversation is recorded.`
 * A conversation of an earlier launch is never read. `conversationOf` reports that case as `earlier`; the panel is read
 * instead, and when no conversation of the current launch is found, the note names the earlier launch.
 */
export async function readWorkerEntries(options: {
  config: TeamConfig;
  cwd: string;
  worker: WorkerInfo;
  cursor?: string;
  limit?: number;
  discover?: boolean;
  paneText?: string;
}): Promise<WorkerReadResult> {
  const { config, cwd, worker, paneText, discover = false } = options;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
  const { conversation, earlier } = await conversationOf(config, worker, cwd, discover);
  if (conversation) {
    const path = transcriptOf(worker, conversation);
    const file = path === null ? null : await open(path, 'r').catch(() => null);
    if (file) {
      try {
        return await readTranscriptFile(file, conversation, cursor, limit);
      } finally {
        await file.close();
      }
    }
    return readPanel(config, worker, paneText, cursor, 'the transcript file is missing', conversation.session_id);
  }
  return readPanel(config, worker, paneText, cursor, noConversationNote(worker, earlier), null);
}
