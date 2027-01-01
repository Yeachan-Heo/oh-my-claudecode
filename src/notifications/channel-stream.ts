/**
 * Channel stream, daemon side. The hooks record each turn as rows in
 * the session's progress.jsonl and leave a pointer (scripts/lib/progress-draft.mjs).
 * This reads the pointers, follows each turn's rows and writes to every
 * configured chat: the progress draft (sent after the first tool call, edited
 * when it changes, deleted at end or after silence), the typing action, and the
 * text blocks of the assistant. Time is passed to tick(), so tests drive the clock.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { textOf } from '../features/session-history-search/slim.js';
import { getGlobalOmcStateRoot } from '../utils/paths.js';
import {
  ChannelApiError,
  type ChannelDestination,
  type ChannelPlatform,
  defaultChannelHttp,
  discordDestination,
  slackDestination,
  telegramDestination,
} from './channel-transports.js';
import { chatOutboxEnabled, enqueueChat, hasQueuedReplies } from './chat-outbox.js';
import { chunkBlock, formatProgressDraft, type ProgressRow } from './progress-draft.js';
import { registerMessage } from './session-registry.js';
import { redactTokens } from './redact.js';
import { SendNetworkError, type RetryHint } from './send-failure.js';
import { offRecordMarkerExists } from '../../scripts/lib/off-record-gate.mjs';
import { describeTurnFailure } from '../../scripts/lib/turn-failure.mjs';

/** How often the daemon checks the pointers and the rows. */
export const CHANNEL_TICK_MS = 500;
/** A draft is sent this long after the turn's first tool call. */
export const DRAFT_DELAY_MS = 1500;
/** A draft is edited at most this often. */
export const DRAFT_EDIT_INTERVAL_MS = 2000;
/** A draft is deleted after this long without a row of its turn. */
export const DRAFT_SILENCE_MS = 20000;
/** The typing action is repeated this often while a turn runs (Telegram's action lasts about 5 s). */
export const TYPING_INTERVAL_MS = 4000;
/** A turn's typing stops after this many failed actions in a row. */
const TYPING_FAILURES_MAX = 5;
/** Without a progress write for this long, a turn is left over from a dead session (see progressIdle). */
const TYPING_SILENCE_MS = 10 * 60 * 1000;
/** The transcript is read at most this often while a turn runs. */
const TRANSCRIPT_POLL_MS = 1000;
/** Completed text blocks wait this long for the next one, then go out together. */
const BLOCK_MERGE_MS = 1000;
/** Completed text blocks go out once they reach this many characters, even without silence. */
const BLOCK_MAX_CHARS = 800;
const BLOCK_JOIN = '\n\n';
/** A turn that ended while the daemon was down is answered up to this long after its end row (see answersLateTurn). */
const LATE_REPLY_MS = 60 * 60 * 1000;
/** A `.sent` file with no pointer is kept this long after its last write: a tool can run for hours (see progressIdle). */
const SENT_KEEP_MS = 24 * 60 * 60 * 1000;
/** A cut end row waits this long for its full text in the transcript; then its own text goes out (see waitsForFinalText). */
const FINAL_TEXT_WAIT_MS = 2000;
/** The start of a cut end text that identifies its full text in the transcript (see fullTextOf). */
const FINAL_MATCH_CHARS = 1000;

const RETRY_MS = 5000;
const TURN_ROWS_MAX = 200;
const READ_CHUNK_MAX = 1024 * 1024;
const FLAGS = ['progress', 'blocks', 'typing'];

/** The config fields the channel stream reads; the reply daemon config has them all. */
export interface ChannelStreamConfig {
  telegramBotToken?: string;
  telegramChatId?: string;
  discordBotToken?: string;
  discordChannelId?: string;
  slackBotToken?: string;
  slackChannelId?: string;
}

/** The turn a queued reply belongs to: its session, and the pane and project its hooks recorded. */
export interface ChannelReplyTurn {
  sessionId: string;
  tmuxPaneId: string | null;
  projectPath: string;
}

export interface ChannelStreamOptions {
  flags: ReadonlySet<string>;
  destinations: readonly ChannelDestination[];
  /** Called once per draft that was sent, with the id the chat gave it and the project path of its turn. */
  onDraftSent?: (platform: ChannelPlatform, messageId: string, sessionId: string, tmuxPaneId: string | null, projectPath: string) => void;
  /** Called once per text block that was sent, with the id the chat gave it and the project path of its turn. */
  onBlockSent?: (platform: ChannelPlatform, messageId: string, sessionId: string, tmuxPaneId: string | null, projectPath: string) => void;
  /**
   * Puts reply parts of a text block in the chat queue, which sends them later and in order. `failed` is the chat's refusal
   * of the first part when the chat says it was not delivered: the queue then waits as the chat asked. Returns false when
   * nothing was stored. Absent when the chat queue is off: the stream then sends as it did before.
   */
  queueReply?: (destination: ChannelDestination, parts: string[], turn: ChannelReplyTurn, failed?: RetryHint) => boolean;
  /** Directory of the pointers; default: the channel-stream directory under the global OMC state root. */
  pointerDir?: string;
  /** Repeat interval of the typing action; default TYPING_INTERVAL_MS. */
  typingIntervalMs?: number;
  /** When the stream started, in ms: an error row written before it is not answered (see answersLateTurn). Default: now. */
  startedAt?: number;
  log?: (message: string) => void;
}

interface Pointer {
  sessionId: string;
  projectPath: string;
  progressPath: string;
  tmuxPaneId: string | null;
  transcriptPath?: string | null;
  turnStartedAt: string;
}

/**
 * A turn's `.sent` file: its start time, the ids of the blocks sent, and `answeredEnd`, the time of the end or error row the turn
 * was last answered for. It stays until the session's next start row. A row after `answeredEnd` (another hook blocked Stop, so the
 * turn went on) is answered on its own, and the row before it is not answered again.
 */
interface SentRecord {
  turnStartedAt: string;
  blockIds: string[];
  answeredEnd?: string;
}

/** A completed text block of the transcript, with the id of its transcript entry. */
interface QueuedBlock {
  id: string;
  text: string;
}

interface Draft {
  messageId: string | null;
  text: string;
  editedAt: number;
  retryAt: number;
  closed: boolean;
}

interface Turn {
  sessionId: string;
  pointerPath: string;
  pointer: Pointer;
  /** Bytes of the progress file read so far; null until the first read. */
  offset: number | null;
  rows: ProgressRow[];
  ended: 'end' | 'error' | null;
  /** Text of the end row; a long text is cut there, so the transcript gives the full block. */
  endText: string | undefined;
  endCut: boolean;
  firstToolAt: number | null;
  lastRowAt: number;
  drafts: Map<ChannelDestination, Draft>;
  /** When the typing action is due next; null once the turn has ended or typing failed too often. */
  typingNextAt: number | null;
  typingFailures: number;
  transcriptPath: string | null;
  /** Bytes of the transcript read so far; only complete lines count. */
  transcriptOffset: number;
  nextTranscriptAt: number;
  /** Completed text blocks not sent yet; the newest one waits for the end row, which may be the last block. */
  queue: QueuedBlock[];
  queuedAt: number;
  /** Ids of the transcript entries read into the queue or sent in this turn. */
  blockIds: Set<string>;
  /** Start time of the turn: the start row's, or the `.sent` file's when the read holds no start row (see resumeSent). */
  turnStartedAt: string;
  /** Ids of the blocks sent in this turn, as the `.sent` file records them. */
  sentIds: string[];
  /** The end or error row the turn was last answered for (see SentRecord); a row before it is not answered again. */
  answeredEnd: string | null;
  /** Time of the end or error row being applied. */
  endAt: string;
  /** Transcript entries before this time belong to answered segments; the segment being read starts here. */
  textSince: string;
  /** When a cut end row began waiting for its full text in the transcript (see waitsForFinalText); null when none waits. */
  finalWaitSince: number | null;
  /** The sentence of the error row the segment ends with (see finishBlocks); null until an error row is applied. */
  failure: string | null;
  /** True when the error row is deferred: its outcome is decided elsewhere, so the turn gets no sentence. */
  deferred: boolean;
}

/** The sentence an error row gives its turn: the text the hook wrote, or the unknown-reason sentence for a row written without one. */
function failureSentence(failure: string | undefined): string {
  return failure !== undefined && failure.trim() !== '' ? failure : describeTurnFailure({}).sentence;
}

/** The message of a failure, with any token masked, for the log. */
function reasonOf(error: unknown): string {
  return redactTokens(error instanceof Error ? error.message : String(error));
}

/** The `.sent` file of a pointer: the same name with .sent, so discover does not take it for a pointer. */
function sentPathOf(pointerPath: string): string {
  return pointerPath.replace(/\.json$/, '.sent');
}

function readSent(path: string): SentRecord | null {
  try {
    const sent = JSON.parse(readFileSync(path, 'utf8')) as SentRecord;
    return typeof sent.turnStartedAt === 'string' && Array.isArray(sent.blockIds) ? sent : null;
  } catch {
    return null;
  }
}

/** Writes the `.sent` file through a temporary file, so a restart never reads half of it. */
function writeSent(path: string, sent: SentRecord): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(sent), { mode: 0o600 });
  renameSync(tmp, path);
}

/** Deletes a file; a file that is already gone is not an error. */
function unlinkIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function readPointer(pointerPath: string): Pointer | null {
  try {
    const pointer = JSON.parse(readFileSync(pointerPath, 'utf8')) as Pointer;
    return typeof pointer.progressPath === 'string' && typeof pointer.turnStartedAt === 'string' ? pointer : null;
  } catch {
    return null;
  }
}

/**
 * Byte offset of the last start row, so a turn that began before the daemon saw
 * its pointer is read from its beginning and an old turn is never replayed.
 * Without a start row the offset is the end of the file.
 */
function startOffset(path: string): number {
  const bytes = readFileSync(path);
  let offset = bytes.length;
  let position = 0;
  while (position < bytes.length) {
    const newline = bytes.indexOf(0x0a, position);
    const end = newline === -1 ? bytes.length : newline + 1;
    if (bytes.toString('utf8', position, end).includes('"kind":"start"')) offset = position;
    position = end;
  }
  return offset;
}

/** An end or error row: the row that closes a turn's segment. */
function isFinishRow(row: ProgressRow): boolean {
  return row.kind === 'end' || row.kind === 'error';
}

/**
 * The time the transcript is read up to for the segment that the finish row at `index` closes: the next start row when one follows in
 * the read, so the turn's text stays with it; otherwise the row itself, so the text written after it belongs to the next segment.
 */
function segmentEnd(rows: readonly ProgressRow[], index: number): number {
  const next = rows.slice(index + 1).find((later) => later.kind === 'start' || isFinishRow(later));
  return Date.parse((next?.kind === 'start' ? next.ts : undefined) ?? rows[index].ts ?? '');
}

/** The newest queued block that starts with the start of a cut end text: the full text of that end row. */
function fullTextOf(queue: readonly QueuedBlock[], endText: string): QueuedBlock | undefined {
  const head = endText.trim().slice(0, FINAL_MATCH_CHARS);
  return head === '' ? undefined : queue.filter((block) => block.text.startsWith(head)).pop();
}

/**
 * The rows after the end or error row a turn was last answered for: the rows before it were answered already. When that row is
 * not in the read, no row is taken.
 */
function rowsAfterAnswer(rows: ProgressRow[], answeredEnd: string | null): ProgressRow[] {
  if (answeredEnd === null) return rows;
  const index = rows.findIndex((row) => isFinishRow(row) && row.ts === answeredEnd);
  return index === -1 ? [] : rows.slice(index + 1);
}

/** True when the turn's progress file has not been written for TYPING_SILENCE_MS: the turn is left over from a dead session. */
function progressIdle(turn: Turn): boolean {
  try {
    // The file's mtime is wall-clock time, so the comparison uses the wall clock, not the time passed to tick().
    return Date.now() - statSync(turn.pointer.progressPath).mtimeMs >= TYPING_SILENCE_MS;
  } catch {
    return false;
  }
}

/** True when a complete row was written to the turn's progress file after its last read. */
function rowWrittenSince(turn: Turn): boolean {
  const path = turn.pointer.progressPath;
  const from = turn.offset ?? 0;
  try {
    const size = statSync(path).size;
    if (size <= from) return false;
    const chunk = Buffer.alloc(Math.min(size - from, READ_CHUNK_MAX));
    const fd = openSync(path, 'r');
    try {
      const read = readSync(fd, chunk, 0, chunk.length, from);
      return chunk.subarray(0, read).includes(0x0a);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** The rows written since the turn's last read, complete lines only. */
function readNewRows(turn: Turn): ProgressRow[] {
  const path = turn.pointer.progressPath;
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return [];
  }
  if (turn.offset === null) turn.offset = startOffset(path);
  if (size < turn.offset) turn.offset = 0; // the file was rotated
  if (size === turn.offset) return [];

  const chunk = Buffer.alloc(Math.min(size - turn.offset, READ_CHUNK_MAX));
  const fd = openSync(path, 'r');
  let read: number;
  try {
    read = readSync(fd, chunk, 0, chunk.length, turn.offset);
  } finally {
    closeSync(fd);
  }
  const lastNewline = chunk.subarray(0, read).lastIndexOf(0x0a);
  if (lastNewline === -1) return [];
  turn.offset += lastNewline + 1;

  const rows: ProgressRow[] = [];
  for (const line of chunk.subarray(0, lastNewline).toString('utf8').split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as ProgressRow;
      if (typeof row.kind === 'string') rows.push(row);
    } catch {
      // A malformed row is skipped; the rows around it still count.
    }
  }
  return rows;
}

/**
 * The assistant's text entries written to the transcript since the turn's last read, main thread only. The turn keeps
 * a byte offset, so each second reads only the new complete lines, not the whole transcript. An entry written after
 * `until` (the time of an end row, or of the next start row that follows it) is left unread, so the segment that owns it reads it.
 * An API error entry is left out: the turn's reason is the sentence the turn ends with (see finishBlocks).
 */
function readNewAssistantTexts(turn: Turn, path: string, since: string, until = Infinity): Array<{ id: string; text: string }> {
  const size = statSync(path).size;
  if (size < turn.transcriptOffset) turn.transcriptOffset = 0; // the transcript was rewritten
  if (size === turn.transcriptOffset) return [];

  const chunk = Buffer.alloc(size - turn.transcriptOffset);
  const fd = openSync(path, 'r');
  let read: number;
  try {
    read = readSync(fd, chunk, 0, chunk.length, turn.transcriptOffset);
  } finally {
    closeSync(fd);
  }
  const lastNewline = chunk.subarray(0, read).lastIndexOf(0x0a);
  if (lastNewline === -1) return [];

  const sinceMs = Date.parse(since);
  const texts: Array<{ id: string; text: string }> = [];
  let position = 0;
  while (position <= lastNewline) {
    const newline = chunk.indexOf(0x0a, position);
    let entry: Parameters<typeof textOf>[0] | undefined;
    try {
      entry = JSON.parse(chunk.toString('utf8', position, newline)) as Parameters<typeof textOf>[0];
    } catch {
      entry = undefined;
    }
    if (entry && typeof entry.timestamp === 'string' && Date.parse(entry.timestamp) > until) break;
    position = newline + 1;
    if (!entry) continue;
    if (entry.type !== 'assistant' || entry.isSidechain === true || entry.isMeta === true || entry.isApiErrorMessage === true) continue;
    if (typeof entry.timestamp !== 'string' || !(Date.parse(entry.timestamp) >= sinceMs)) continue;
    const text = redactTokens(textOf(entry).trim(), { keyShapes: true, tokenShapedAuthorization: true });
    if (!text) continue;
    texts.push({ id: typeof entry.uuid === 'string' ? entry.uuid : `${entry.timestamp}\n${text}`, text });
  }
  turn.transcriptOffset += position;
  return texts;
}

/** Parses the flags of OMC_CHANNEL_STREAM, keeping the known ones. */
export function parseChannelStreamFlags(raw: string | undefined): Set<string> {
  const flags = new Set<string>();
  for (const name of (raw ?? '').split(',')) {
    const flag = name.trim();
    if (FLAGS.includes(flag)) flags.add(flag);
  }
  return flags;
}

/** The typing repeat interval from OMC_CHANNEL_TYPING_INTERVAL_S (seconds); the default when unset or not positive. */
export function typingIntervalMs(env: NodeJS.ProcessEnv): number {
  const seconds = Number(env.OMC_CHANNEL_TYPING_INTERVAL_S);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : TYPING_INTERVAL_MS;
}

export class ChannelStream {
  private readonly turns = new Map<string, Turn>();
  private readonly pointerDir: string;
  private readonly log: (message: string) => void;
  private readonly typingInterval: number;
  private readonly startedAt: number;
  private running = false;

  constructor(private readonly options: ChannelStreamOptions) {
    this.pointerDir = options.pointerDir ?? join(getGlobalOmcStateRoot(), 'channel-stream');
    this.log = options.log ?? (() => undefined);
    this.typingInterval = options.typingIntervalMs ?? TYPING_INTERVAL_MS;
    this.startedAt = options.startedAt ?? Date.now();
  }

  /** Whether a pass is in progress. A handoff waits for it: the pass may send blocks whose ids are already recorded. */
  get busy(): boolean {
    return this.running;
  }

  /** One pass at time `now` (ms): new pointers, new rows, and the sends they are due. Never rejects. */
  async tick(now: number): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.discover(now);
      for (const turn of [...this.turns.values()]) await this.advance(turn, now);
    } catch (error) {
      this.log(`channel stream: ${reasonOf(error)}`);
    } finally {
      this.running = false;
    }
  }

  private discover(now: number): void {
    if (!existsSync(this.pointerDir)) return;
    const names = readdirSync(this.pointerDir);
    this.sweepSent(names);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const sessionId = name.slice(0, -'.json'.length);
      if (this.turns.has(sessionId)) continue;
      const pointerPath = join(this.pointerDir, name);
      const pointer = readPointer(pointerPath);
      if (!pointer) continue;
      this.turns.set(sessionId, {
        sessionId,
        pointerPath,
        pointer,
        offset: null,
        rows: [],
        ended: null,
        endText: undefined,
        endCut: false,
        firstToolAt: null,
        lastRowAt: now,
        drafts: new Map(),
        typingNextAt: null,
        typingFailures: 0,
        transcriptPath: pointer.transcriptPath ?? null,
        transcriptOffset: 0,
        nextTranscriptAt: now,
        queue: [],
        queuedAt: now,
        blockIds: new Set(),
        turnStartedAt: pointer.turnStartedAt,
        textSince: pointer.turnStartedAt,
        sentIds: [],
        answeredEnd: null,
        endAt: '',
        finalWaitSince: null,
        failure: null,
        deferred: false,
      });
    }
  }

  /**
   * Deletes the `.sent` files of sessions with no pointer, SENT_KEEP_MS after their last write, since nothing reads them after that.
   * A session with a turn in memory keeps its file.
   */
  private sweepSent(names: readonly string[]): void {
    const pointed = new Set(names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length)));
    for (const name of names) {
      if (!name.endsWith('.sent')) continue;
      const sessionId = name.slice(0, -'.sent'.length);
      if (pointed.has(sessionId) || this.turns.has(sessionId)) continue;
      const path = join(this.pointerDir, name);
      try {
        if (Date.now() - statSync(path).mtimeMs >= SENT_KEEP_MS) unlinkSync(path);
      } catch {
        // Removed by someone else meanwhile.
      }
    }
  }

  /**
   * Takes the `.sent` file of the turn the first read begins with. The turn is the one its start row names: the pointer's time is
   * not used, since a tool row written after the turn ended gives the pointer a time of its own. A read with no start row takes
   * the file as it is.
   */
  private resumeSent(turn: Turn, rows: readonly ProgressRow[]): void {
    const sent = readSent(sentPathOf(turn.pointerPath));
    const start = rows.find((row) => row.kind === 'start');
    if (sent === null || (start !== undefined && sent.turnStartedAt !== (start.ts ?? ''))) return;
    turn.turnStartedAt = sent.turnStartedAt;
    turn.blockIds = new Set(sent.blockIds);
    turn.sentIds = [...sent.blockIds];
    turn.answeredEnd = sent.answeredEnd ?? null;
    turn.textSince = turn.answeredEnd ?? turn.turnStartedAt;
  }

  private async advance(turn: Turn, now: number): Promise<void> {
    const first = turn.offset === null;
    const offsetBefore = turn.offset;
    // The marker alone decides: a daemon started without the switch must still keep an off-record session silent.
    if (offRecordMarkerExists(turn.sessionId, process.env)) {
      // An off-record session sends nothing: its draft is deleted, and its rows and pointer are dropped unread.
      // The pointer goes whichever turn wrote it: no hook writes one for this session any more, so the one on disk
      // is an older turn's, and removePointer would keep it because the turn's start time no longer matches.
      await this.closeDrafts(turn);
      this.turns.delete(turn.sessionId);
      this.dropPointer(turn.pointerPath);
      return;
    }
    let rows = readNewRows(turn);
    if (first) {
      this.resumeSent(turn, rows);
      rows = rowsAfterAnswer(rows, turn.answeredEnd);
    }
    const finishIndex = first ? rows.findIndex(isFinishRow) : -1;
    if (finishIndex !== -1) {
      // The turn ended before the daemon first saw it (the daemon was down, or the turn was short), or its end is not answered yet.
      // It is answered only when answersLateTurn says so; otherwise only its pointer is cleared, and nothing is sent.
      if (!this.answersLateTurn(turn, rows[finishIndex], rows.slice(0, finishIndex))) {
        this.endTurn(turn);
        return;
      }
    } else if (first && turn.answeredEnd !== null && rows.length === 0) {
      // Answered, and nothing came after its end row: the pointer is left over from the answer. A later row writes a new one.
      this.endTurn(turn);
      return;
    } else if (first && progressIdle(turn)) {
      // No progress write for TYPING_SILENCE_MS: a turn left over from a dead session, or a long tool. Its pointer is cleared and its
      // `.sent` file stays, so when the turn goes on the blocks already sent are not sent again; nothing is sent now.
      this.endTurn(turn);
      return;
    }
    // A cut end row whose full text the transcript does not hold yet waits here, without holding the other turns.
    if (this.waitsForFinalText(turn, rows, now)) {
      turn.offset = offsetBefore;
      return;
    }
    let ended = false;
    for (const [index, row] of rows.entries()) {
      if (row.kind === 'start' && turn.drafts.size > 0) await this.closeDrafts(turn);
      this.apply(turn, row, now);
      ended = isFinishRow(row);
      if (ended) {
        // The segment ends at this row: its transcript is read up to segmentEnd.
        await this.finishSegment(turn, now, segmentEnd(rows, index));
      }
    }
    if (ended) {
      // The last row ended the turn and nothing after it in this read goes on: the turn is over, and its pointer goes.
      this.endTurn(turn);
      return;
    }
    await this.syncDrafts(turn, now);
    await this.syncTyping(turn, now);
    await this.syncBlocks(turn, now);
  }

  /**
   * Whether this read waits for the full text of a cut end row, which the transcript may write after the end row. The turn is read again
   * on the next tick, so no other turn waits; the wait ends FINAL_TEXT_WAIT_MS after it began, and the row's text goes out then.
   */
  private waitsForFinalText(turn: Turn, rows: readonly ProgressRow[], now: number): boolean {
    if (!this.options.flags.has('blocks') || turn.transcriptPath === null) return false;
    let missing = false;
    // The text of each segment starts where the rows before it leave it, as apply and finishSegment set it.
    let since = turn.textSince;
    for (const [index, row] of rows.entries()) {
      if (row.kind === 'end' && row.cut === true) {
        this.readBlocks(turn, now, segmentEnd(rows, index), since);
        if (fullTextOf(turn.queue, row.text ?? '') === undefined) missing = true;
      }
      if (row.kind === 'start' || isFinishRow(row)) since = row.ts ?? '';
    }
    if (!missing) {
      turn.finalWaitSince = null;
      return false;
    }
    const began = turn.finalWaitSince ?? now;
    turn.finalWaitSince = began;
    if (now - began < FINAL_TEXT_WAIT_MS) return true;
    turn.finalWaitSince = null;
    return false;
  }

  /**
   * Forgets a turn whose rows are all read. Its pointer goes too, unless a row was written after the read: the pointer then stays, so the
   * next discovery reads that row, and the `.sent` file carries on the answers already given.
   */
  private endTurn(turn: Turn): void {
    this.turns.delete(turn.sessionId);
    if (rowWrittenSince(turn)) return;
    this.removePointer(turn);
  }

  private apply(turn: Turn, row: ProgressRow, now: number): void {
    switch (row.kind) {
      case 'start': {
        const turnStartedAt = row.ts ?? '';
        // The `.sent` file of this same turn, read after a restart, keeps the blocks already sent; any other start is a new turn.
        if (readSent(sentPathOf(turn.pointerPath))?.turnStartedAt !== turnStartedAt) {
          turn.blockIds = new Set();
          turn.sentIds = [];
          turn.answeredEnd = null;
          writeSent(sentPathOf(turn.pointerPath), { turnStartedAt, blockIds: [] });
        }
        turn.turnStartedAt = turnStartedAt;
        turn.textSince = turnStartedAt;
        turn.rows = [];
        turn.ended = null;
        turn.endText = undefined;
        turn.endCut = false;
        turn.failure = null;
        turn.deferred = false;
        turn.firstToolAt = null;
        turn.drafts.clear();
        turn.typingNextAt = now;
        turn.typingFailures = 0;
        turn.queue = [];
        turn.nextTranscriptAt = now;
        break;
      }
      case 'tool':
        turn.rows.push(row);
        if (turn.rows.length > TURN_ROWS_MAX) turn.rows.splice(0, turn.rows.length - TURN_ROWS_MAX);
        turn.firstToolAt ??= now;
        if (turn.ended === null) {
          // A tool row after a silence stop brings the typing action and the draft back.
          if (turn.typingNextAt === null && turn.typingFailures < TYPING_FAILURES_MAX) turn.typingNextAt = now;
          for (const draft of turn.drafts.values()) {
            if (!draft.closed) continue;
            draft.messageId = null;
            draft.text = '';
            draft.editedAt = 0;
            draft.retryAt = 0;
            draft.closed = false;
          }
        }
        break;
      case 'end':
        turn.ended = 'end';
        turn.endAt = row.ts ?? '';
        turn.endText = row.text;
        turn.endCut = row.cut === true;
        turn.typingNextAt = null;
        break;
      case 'error':
        turn.ended = 'error';
        turn.endAt = row.ts ?? '';
        turn.failure = failureSentence(row.failure);
        turn.deferred = row.deferred === true;
        turn.typingNextAt = null;
        break;
      default:
        return;
    }
    turn.lastRowAt = now;
  }

  /** Sends, edits and silence-deletes the draft of each destination while the turn runs. */
  private async syncDrafts(turn: Turn, now: number): Promise<void> {
    if (!this.options.flags.has('progress')) return;
    const text = formatProgressDraft(turn.rows);
    for (const destination of this.options.destinations) {
      const draft = turn.drafts.get(destination) ?? { messageId: null, text: '', editedAt: 0, retryAt: 0, closed: false };
      if (draft.closed) continue;
      turn.drafts.set(destination, draft);

      if (draft.messageId === null) {
        if (text === '' || turn.firstToolAt === null || now - turn.firstToolAt < DRAFT_DELAY_MS || now < draft.retryAt) continue;
        try {
          draft.messageId = await destination.sendText(text, true);
          draft.text = text;
          draft.editedAt = now;
          this.options.onDraftSent?.(destination.platform, draft.messageId, turn.sessionId, turn.pointer.tmuxPaneId, turn.pointer.projectPath);
        } catch (error) {
          draft.retryAt = now + RETRY_MS;
          this.log(`channel draft ${destination.platform}: ${reasonOf(error)}`);
        }
        continue;
      }

      if (text !== draft.text && now - draft.editedAt >= DRAFT_EDIT_INTERVAL_MS) {
        draft.editedAt = now;
        try {
          await destination.editText(draft.messageId, text);
          draft.text = text;
        } catch (error) {
          this.log(`channel draft edit ${destination.platform}: ${reasonOf(error)}`);
        }
      }
      if (now - turn.lastRowAt >= DRAFT_SILENCE_MS) await this.deleteDraft(destination, draft);
    }
  }

  /** Sends the typing action when it is due, while the turn runs and the platform has the action. Stops after DRAFT_SILENCE_MS without a row. */
  private async syncTyping(turn: Turn, now: number): Promise<void> {
    if (!this.options.flags.has('typing') || turn.typingNextAt === null || now < turn.typingNextAt) return;
    if (now - turn.lastRowAt >= DRAFT_SILENCE_MS) {
      turn.typingNextAt = null;
      return;
    }
    turn.typingNextAt = now + this.typingInterval;
    for (const destination of this.options.destinations) {
      if (!destination.typing) continue;
      try {
        await destination.typing();
        turn.typingFailures = 0;
      } catch (error) {
        turn.typingFailures += 1;
        this.log(`channel typing ${destination.platform}: ${reasonOf(error)}`);
        if (turn.typingFailures >= TYPING_FAILURES_MAX) turn.typingNextAt = null;
      }
    }
  }

  /**
   * Sends the completed text blocks of the transcript while the turn runs. The newest block is held, since it
   * may be the last one; the end row settles it. Completed blocks go out after a second of silence, or sooner
   * once they reach BLOCK_MAX_CHARS.
   */
  private async syncBlocks(turn: Turn, now: number): Promise<void> {
    if (!this.options.flags.has('blocks')) return;
    if (now >= turn.nextTranscriptAt) {
      turn.nextTranscriptAt = now + TRANSCRIPT_POLL_MS;
      this.readBlocks(turn, now);
    }
    const ready = turn.queue.slice(0, -1);
    if (ready.length === 0) return;
    const joined = ready.map((block) => block.text).join(BLOCK_JOIN);
    if (now - turn.queuedAt < BLOCK_MERGE_MS && joined.length < BLOCK_MAX_CHARS) return;
    turn.queue = turn.queue.slice(-1);
    await this.sendBlock(turn, joined, ready.map((block) => block.id));
  }

  /**
   * Last step of a segment, at its end or error row: the transcript is read once more, then the blocks not sent go out, then the
   * last block. The last block is the end row's text, except that a long text cut in the row is replaced by the transcript block
   * that starts with it. A block the transcript already gave is not sent twice. The transcript is read only up to `until` (see
   * advance), so the text after it stays unread for the segment that owns it. An error row's last text is its failure sentence, sent
   * after the blocks, unless the row is deferred: its outcome is decided elsewhere.
   */
  private async finishBlocks(turn: Turn, now: number, until: number): Promise<void> {
    if (!this.options.flags.has('blocks')) return;
    this.readBlocks(turn, now, until);
    let finalText: string | undefined;
    let finalIds: string[] = [];
    if (turn.ended === 'end') {
      const endText = turn.endText?.trim() ?? '';
      if (turn.endCut) {
        // The end row keeps only the start of its text: the full text is the newest transcript block that starts with it. When the
        // transcript never has it (see waitsForFinalText), the row's text goes out and the queued blocks stay queued.
        const full = fullTextOf(turn.queue, endText);
        if (full) {
          turn.queue = turn.queue.filter((block) => block !== full);
          finalIds = [full.id];
          finalText = full.text;
        } else {
          finalText = endText || undefined;
        }
      } else if (endText) {
        const newest = turn.queue[turn.queue.length - 1];
        if (newest?.text === endText) {
          turn.queue.pop();
          finalIds = [newest.id];
        }
        finalText = endText;
      }
    } else if (turn.ended === 'error' && turn.failure !== null && !turn.deferred) {
      finalText = turn.failure;
    }
    if (turn.queue.length > 0) {
      const rest = turn.queue;
      turn.queue = [];
      await this.sendBlock(turn, rest.map((block) => block.text).join(BLOCK_JOIN), rest.map((block) => block.id));
    }
    if (finalText) await this.sendBlock(turn, finalText, finalIds, true);
  }

  /** Adds the transcript's new assistant text blocks to the queue. A missing or unreadable transcript adds none. */
  private readBlocks(turn: Turn, now: number, until?: number, since = turn.textSince): void {
    if (turn.transcriptPath === null || !existsSync(turn.transcriptPath)) return;
    let texts: Array<{ id: string; text: string }>;
    try {
      texts = readNewAssistantTexts(turn, turn.transcriptPath, since, until);
    } catch {
      return;
    }
    for (const entry of texts) {
      if (turn.blockIds.has(entry.id)) continue;
      turn.blockIds.add(entry.id);
      turn.queue.push({ id: entry.id, text: entry.text });
      turn.queuedAt = now;
    }
  }

  /**
   * Sends one text block to each destination, cut to the platform's limit. The ids of its transcript entries, and for the
   * turn's last text the answered end row, are recorded before anything goes out, so a restart does not send the block again. While the
   * chat queue holds a reply to the same chat, the block goes to the queue whole, so it stays behind the queued text. A chunk
   * the chat refuses is not sent again here: see blockFailed.
   */
  private async sendBlock(turn: Turn, text: string, ids: string[], final = false): Promise<void> {
    // Checked before anything is recorded or sent: the session may have turned off-record since the rows were read.
    if (offRecordMarkerExists(turn.sessionId, process.env)) return;
    this.recordSent(turn, ids, final);
    const queueReply = this.options.queueReply;
    for (const destination of this.options.destinations) {
      const chunks = chunkBlock(text, destination.textLimit);
      if (queueReply !== undefined && hasQueuedReplies(destination.platform, destination.target)) {
        // Checked just before the write: the session may have turned off-record while the chat was being sent to.
        if (offRecordMarkerExists(turn.sessionId, process.env)) return;
        if (queueReply(destination, chunks, replyTurnOf(turn))) continue;
        // A block the queue does not take goes out directly, as it would without the queue, ahead of the queued replies.
        this.log(`channel block ${destination.platform}: chat queue refused the block; it goes out ahead of queued replies`);
      }
      for (const [index, chunk] of chunks.entries()) {
        try {
          const messageId = await destination.sendText(chunk, false);
          this.options.onBlockSent?.(destination.platform, messageId, turn.sessionId, turn.pointer.tmuxPaneId, turn.pointer.projectPath);
        } catch (error) {
          this.blockFailed(turn, destination, chunks, index, error);
          break;
        }
      }
    }
  }

  /**
   * Settles a chunk the chat refused. With the chat queue on, the chunks that may still go out are queued, in order: from
   * the refused chunk when the chat says it was not delivered, after it when the outcome is unknown, since the refused
   * chunk may already be in the chat. Only a refusal that was not delivered is queued as failed: the queue then waits the
   * chat's wait. A session that turned off-record meanwhile drops the block. A refusal with no retry hint, or a block the
   * queue does not take, is only logged, with the count of characters that did not go out.
   */
  private blockFailed(turn: Turn, destination: ChannelDestination, chunks: string[], index: number, error: unknown): void {
    const reason = reasonOf(error);
    const retry = error instanceof ChannelApiError || error instanceof SendNetworkError ? error.retry : undefined;
    const queueReply = this.options.queueReply;
    if (retry !== undefined && queueReply !== undefined) {
      const parts = chunks.slice(retry.delivered === 'no' ? index : index + 1);
      if (parts.length === 0) {
        this.log(`channel block ${destination.platform}: ${reason}; ${queuedOutcome(retry, 0)}`);
        return;
      }
      if (offRecordMarkerExists(turn.sessionId, process.env)) return;
      if (queueReply(destination, parts, replyTurnOf(turn), retry.delivered === 'no' ? retry : undefined)) {
        this.log(`channel block ${destination.platform}: ${reason}; ${queuedOutcome(retry, parts.length)}`);
        return;
      }
    }
    const unsent = chunks.slice(index).join('').length;
    this.log(`channel block ${destination.platform}: ${reason}; ${unsent} characters not sent`);
  }

  /**
   * Records the ids of a block in the turn's `.sent` file before the block goes out, so that a restart does not send it again.
   * With `answered`, the turn's end row is recorded as answered before its last text goes out, so a restart does not answer it again.
   */
  private recordSent(turn: Turn, ids: string[], answered: boolean): void {
    turn.sentIds.push(...ids);
    if (answered) turn.answeredEnd = turn.endAt;
    const record: SentRecord = { turnStartedAt: turn.turnStartedAt, blockIds: turn.sentIds };
    if (turn.answeredEnd !== null) record.answeredEnd = turn.answeredEnd;
    writeSent(sentPathOf(turn.pointerPath), record);
  }

  /** Answers the segment that an end or error row closed: its drafts, its text blocks and its final text; then the row is recorded. */
  private async finishSegment(turn: Turn, now: number, until: number): Promise<void> {
    // An error keeps the draft in the chat; a reply to it still reaches the pane.
    if (turn.ended !== 'error') await this.closeDrafts(turn);
    await this.finishBlocks(turn, now, until);
    this.recordSent(turn, [], true);
    turn.textSince = turn.endAt;
    turn.ended = null;
    turn.endText = undefined;
    turn.endCut = false;
    turn.failure = null;
    turn.deferred = false;
  }

  /**
   * Whether the first end or error row that a turn's first read finds is answered. A row older than LATE_REPLY_MS is not. A turn with
   * an `answeredEnd` answers its next row without the chat queue switch, since the chat already had the turn's answer, unless a start
   * row comes before that row. An error row written after this stream started is answered with or without OMC_NOTIFY_OUTBOX, so a turn
   * that failed before the first read still gets its sentence; an error row written before it is left to its alert. Any other end row
   * is answered only with OMC_NOTIFY_OUTBOX.
   */
  private answersLateTurn(turn: Turn, finish: ProgressRow, before: readonly ProgressRow[]): boolean {
    const at = Date.parse(finish.ts ?? '');
    if (Number.isNaN(at) || Date.now() - at > LATE_REPLY_MS) return false;
    if (turn.answeredEnd !== null && !before.some((row) => row.kind === 'start')) return true;
    if (finish.kind === 'error') return at >= this.startedAt;
    return chatOutboxEnabled(process.env);
  }

  /** Deletes the sent drafts of a turn that ended or was cut off. */
  private async closeDrafts(turn: Turn): Promise<void> {
    for (const [destination, draft] of turn.drafts) {
      if (!draft.closed) await this.deleteDraft(destination, draft);
    }
  }

  private async deleteDraft(destination: ChannelDestination, draft: Draft): Promise<void> {
    draft.closed = true;
    if (draft.messageId === null) return;
    try {
      await destination.deleteText(draft.messageId);
    } catch (error) {
      this.log(`channel draft delete ${destination.platform}: ${reasonOf(error)}`);
    }
  }

  /**
   * Removes the pointer only while it still names this turn: the start time of its start row, or the time the pointer had when
   * the turn was found. A newer turn writes its own time, so its pointer stays. The `.sent` file stays (see recordSent).
   */
  private removePointer(turn: Turn): void {
    const current = readPointer(turn.pointerPath);
    if (current === null) return;
    if (current.turnStartedAt !== turn.turnStartedAt && current.turnStartedAt !== turn.pointer.turnStartedAt) return;
    unlinkIfExists(turn.pointerPath);
  }

  /** Deletes a pointer file and the turn's `.sent` file, for a session that turned off-record. */
  private dropPointer(pointerPath: string): void {
    unlinkIfExists(pointerPath);
    unlinkIfExists(sentPathOf(pointerPath));
  }
}

/** Registers a message the stream sent, so a chat reply to it reaches the pane and the project inbox of its turn. */
function registerChannelMessage(event: 'channel-draft' | 'channel-block') {
  return (platform: ChannelPlatform, messageId: string, sessionId: string, tmuxPaneId: string | null, projectPath: string): void => {
    // Only a message shown in a pane can take replies; without a pane there is nowhere to route them.
    if (!tmuxPaneId) return;
    registerMessage({
      platform,
      messageId,
      sessionId,
      tmuxPaneId,
      tmuxSessionName: '',
      event,
      createdAt: new Date().toISOString(),
      projectPath,
    });
  };
}

/** The turn a queued reply is recorded for: the same session, pane and project as the block's registration. */
function replyTurnOf(turn: Turn): ChannelReplyTurn {
  return { sessionId: turn.sessionId, tmuxPaneId: turn.pointer.tmuxPaneId, projectPath: turn.pointer.projectPath };
}

/**
 * Stores the parts of a text block in the chat queue for the chat's reply worker. A message without a pane takes no reply,
 * as in registerChannelMessage, so it gets no mapping either. Returns false when the queue did not take the parts.
 */
function queueChannelReply(destination: ChannelDestination, parts: string[], turn: ChannelReplyTurn, failed?: RetryHint): boolean {
  const pane = turn.tmuxPaneId;
  return enqueueChat({
    purpose: 'reply',
    platform: destination.platform,
    target: destination.target,
    event: 'channel-block',
    ownerSessionId: turn.sessionId,
    sessionIds: [turn.sessionId],
    parts,
    failed,
    mapping: pane ? { sessionId: turn.sessionId, tmuxPaneId: pane, tmuxSessionName: '', event: 'channel-block', projectPath: turn.projectPath } : undefined,
    tmuxPaneId: pane ?? undefined,
  });
}

/**
 * The end of a block's log line for the parts the queue took: how many go out later. An unknown outcome names the one part
 * that is not repeated, and the parts after it that the queue takes.
 */
function queuedOutcome(retry: RetryHint, queued: number): string {
  const count = `${queued} part${queued === 1 ? '' : 's'}`;
  if (retry.delivered === 'no') return `${count} queued for retry`;
  const note = '1 part not repeated, outcome unknown';
  return queued === 0 ? note : `${note}; ${count} queued for retry`;
}

/** The stream the reply daemon runs, or null when no flag is set or no chat is configured. */
export function createDaemonChannelStream(
  config: ChannelStreamConfig,
  env: NodeJS.ProcessEnv = process.env,
  log?: (message: string) => void,
): ChannelStream | null {
  const flags = parseChannelStreamFlags(env.OMC_CHANNEL_STREAM);
  if (flags.size === 0) return null;
  const destinations: ChannelDestination[] = [];
  if (config.telegramBotToken && config.telegramChatId) {
    destinations.push(telegramDestination({ botToken: config.telegramBotToken, chatId: config.telegramChatId }, defaultChannelHttp));
  }
  if (config.discordBotToken && config.discordChannelId) {
    destinations.push(discordDestination({ botToken: config.discordBotToken, channelId: config.discordChannelId }, defaultChannelHttp));
  }
  if (config.slackBotToken && config.slackChannelId) {
    destinations.push(slackDestination({ botToken: config.slackBotToken, channelId: config.slackChannelId }, defaultChannelHttp));
  }
  if (destinations.length === 0) return null;
  return new ChannelStream({
    flags,
    destinations,
    typingIntervalMs: typingIntervalMs(env),
    onDraftSent: registerChannelMessage('channel-draft'),
    onBlockSent: registerChannelMessage('channel-block'),
    queueReply: chatOutboxEnabled(env) ? queueChannelReply : undefined,
    log,
  });
}
