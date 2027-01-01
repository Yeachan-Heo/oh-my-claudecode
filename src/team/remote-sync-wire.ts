/**
 * The wire format of worker_sync between the leader and the host: one JSON object per line, and the bytes of a message or a file
 * in base64 parts. A line holds at most WIRE_LINE_MAX_CHARS characters without its line end. A part holds at most
 * WIRE_PART_BYTES bytes before base64. Errors are RemoteError values with a code the caller can report.
 */
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import type { RemoteWorkerState } from './remote-protocol.js';
import { sha256Of } from './remote-files.js';

/** The most characters of one line, without its line end. */
export const WIRE_LINE_MAX_CHARS = 64 * 1024;
/** The most bytes of data in one part, before base64. */
export const WIRE_PART_BYTES = 32 * 1024;
/** The most bytes of one assembled api request. */
export const API_MAX_BYTES = 256 * 1024;
/** The most bytes of one JSON file the host sends. */
export const HOST_JSON_MAX_BYTES = 64 * 1024;
/** The most bytes of provider-state.json the host sends. */
export const PROVIDER_STATE_MAX_BYTES = 16 * 1024;

const LINE_END = 0x0a;
/** A character takes at least a third of its UTF-8 bytes in UTF-16 units, so a line over this many bytes is too long. */
const LINE_MAX_BYTES = 3 * WIRE_LINE_MAX_CHARS;
const EVENTS: ReadonlySet<string> = new Set([
  'state',
  'api',
  'file',
  'gone',
  'out',
  'ping',
  'reply',
  'nudge',
  'stored',
  'replied',
  'superseded',
]);
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One part of a message or a file. `part` counts from 0; `data` is base64 of at most WIRE_PART_BYTES bytes. */
export interface PartFields {
  part: number;
  parts: number;
  data: string;
}

/** The host's state line: sent when it changes and every 15 seconds. `error` is the last error on the host side. */
export interface WireState {
  alive: boolean;
  run: number;
  launch_attempt_id: string;
  head: string;
  dirty: boolean;
  drained: boolean;
  /** True once the agent has passed its startup screens and received the leader's command. Absent before that. */
  started?: true;
  /** The host clock as an ISO 8601 string. */
  now: string;
  exit?: NonNullable<RemoteWorkerState['exit']>;
  error?: string;
}

/** Every line of the wire. Lines that carry data have the fields of PartFields. */
export type WireLine =
  | ({ event: 'state' } & WireState)
  | ({ event: 'api'; seq: number; id: string; op: string } & PartFields)
  | ({ event: 'file'; path: string; sha256: string } & PartFields)
  | { event: 'gone'; path: string }
  | { event: 'out'; path: string; size: number; sha256: string }
  | { event: 'ping' }
  | ({ event: 'reply'; id: string } & PartFields)
  | { event: 'nudge'; text: string }
  | { event: 'stored'; path: string; sha256?: string; rejected?: string }
  | { event: 'replied'; id: string }
  | { event: 'superseded' };

export interface PartJoinerOptions {
  /** The most bytes the whole message or file may hold. */
  maxBytes: number;
  /** The sha256 of the whole content, checked when the last part arrives. Omitted for a message, which has none. */
  sha256?: string;
}

/** Returns the line for `line`, with its line end. Throws when the line would pass WIRE_LINE_MAX_CHARS characters. */
export function encodeLine(line: WireLine): string {
  const text = JSON.stringify(line);
  if (text.length > WIRE_LINE_MAX_CHARS) {
    throw new RemoteError('line_too_long', `a line is longer than ${WIRE_LINE_MAX_CHARS} characters`);
  }
  return `${text}\n`;
}

/** Splits bytes into base64 parts of WIRE_PART_BYTES. Empty bytes make one empty part, so every message has a part. */
export function encodeParts(bytes: Buffer): PartFields[] {
  const parts = Math.max(1, Math.ceil(bytes.length / WIRE_PART_BYTES));
  const fields: PartFields[] = [];
  for (let part = 0; part < parts; part += 1) {
    const slice = bytes.subarray(part * WIRE_PART_BYTES, (part + 1) * WIRE_PART_BYTES);
    fields.push({ part, parts, data: slice.toString('base64') });
  }
  return fields;
}

/**
 * Splits bytes from a stream into lines. A line is decoded only when it is complete, so a UTF-8 character cut between two
 * chunks comes out whole. A line that is too long or is not UTF-8 throws a RemoteError. After a throw the reader is not reused.
 */
export class LineReader {
  private pieces: Buffer[] = [];
  private pendingBytes = 0;

  /** Returns the lines that `chunk` completes, without their line ends. */
  push(chunk: Buffer): string[] {
    const lines: string[] = [];
    let from = 0;
    for (let end = chunk.indexOf(LINE_END, from); end !== -1; end = chunk.indexOf(LINE_END, from)) {
      this.add(chunk.subarray(from, end));
      lines.push(this.take());
      from = end + 1;
    }
    this.add(chunk.subarray(from));
    return lines;
  }

  private add(bytes: Buffer): void {
    this.pieces.push(bytes);
    this.pendingBytes += bytes.length;
    if (this.pendingBytes > LINE_MAX_BYTES) {
      throw new RemoteError('line_too_long', `a line is longer than ${WIRE_LINE_MAX_CHARS} characters`);
    }
  }

  private take(): string {
    const bytes = this.pieces.length === 1 ? this.pieces[0] : Buffer.concat(this.pieces, this.pendingBytes);
    this.pieces = [];
    this.pendingBytes = 0;
    let text: string;
    try {
      text = UTF8.decode(bytes);
    } catch {
      throw new RemoteError('bad_line', 'a line is not valid UTF-8');
    }
    if (text.length > WIRE_LINE_MAX_CHARS) {
      throw new RemoteError('line_too_long', `a line is longer than ${WIRE_LINE_MAX_CHARS} characters`);
    }
    return text;
  }
}

/** Parses one line of the wire. It checks that the line is a JSON object of a known kind; the fields of each kind are checked by the reader that takes them. */
export function parseWireLine(text: string): WireLine {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RemoteError('bad_line', 'a line is not valid JSON');
  }
  const event = typeof value === 'object' && value !== null ? (value as { event?: unknown }).event : undefined;
  if (typeof event !== 'string' || !EVENTS.has(event)) throw new RemoteError('bad_line', 'a line has no known event');
  return value as WireLine;
}

/**
 * Joins the parts of one message or file. The parts must arrive from 0 to parts - 1 with the same part count. `add` returns the whole
 * content with its last part, after it checks the sha256 when one is given. A part out of order or missing, a changed part count,
 * data that is not canonical base64, a part of the wrong size and content over maxBytes each throw a RemoteError.
 */
export class PartJoiner {
  private readonly options: PartJoinerOptions;
  private pieces: Buffer[] = [];
  private size = 0;
  private parts = 0;
  private next = 0;

  constructor(options: PartJoinerOptions) {
    this.options = options;
  }

  add(fields: PartFields): Buffer | undefined {
    const { part, parts, data } = fields;
    if (!Number.isInteger(parts) || parts < 1 || !Number.isInteger(part) || part < 0 || part >= parts) {
      throw new RemoteError('bad_part', `part ${String(part)} of ${String(parts)} is not a valid part`);
    }
    if (this.parts === 0) this.parts = parts;
    else if (parts !== this.parts) throw new RemoteError('bad_part', 'the part count changed within one message');
    if (part > this.next) throw new RemoteError('part_missing', `part ${this.next} is missing before part ${part}`);
    if (part < this.next) throw new RemoteError('part_out_of_order', `part ${part} arrived again`);
    const bytes = decodePart(data);
    if (bytes.length > WIRE_PART_BYTES || (part < parts - 1 && bytes.length !== WIRE_PART_BYTES)) {
      throw new RemoteError('bad_part', `part ${part} holds ${bytes.length} bytes`);
    }
    this.size += bytes.length;
    if (this.size > this.options.maxBytes) {
      throw new RemoteError('too_large', `the content is larger than ${this.options.maxBytes} bytes`);
    }
    this.pieces.push(bytes);
    this.next += 1;
    if (this.next < parts) return undefined;
    const joined = Buffer.concat(this.pieces, this.size);
    this.pieces = [];
    if (this.options.sha256 !== undefined && sha256Of(joined) !== this.options.sha256) {
      throw new RemoteError('hash_mismatch', 'the content does not match its sha256');
    }
    return joined;
  }

  /** Throws when the stream of the message ends before its last part. */
  end(): void {
    if (this.parts === 0 || this.next < this.parts) {
      throw new RemoteError('part_missing', `the message ends at part ${this.next} of ${this.parts}`);
    }
  }
}

function decodePart(data: unknown): Buffer {
  if (typeof data !== 'string') throw new RemoteError('bad_part', 'part data is not a string');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new RemoteError('bad_part', 'part data is not canonical base64');
  return bytes;
}
