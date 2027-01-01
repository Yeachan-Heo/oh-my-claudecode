/**
 * Tests of the worker_sync wire format: the lines, the base64 parts, the line reader and the part joiner. Each test runs with HOME,
 * USERPROFILE and OMC_HOME set to a temporary directory, and none of them depends on the speed of the machine.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import { REMOTE_FILE_MAX_BYTES } from '../remote-protocol.js';
import { sha256Of } from '../remote-files.js';
import {
  API_MAX_BYTES,
  LineReader,
  PartJoiner,
  WIRE_LINE_MAX_CHARS,
  WIRE_PART_BYTES,
  encodeLine,
  encodeParts,
  parseWireLine,
  type PartFields,
  type PartJoinerOptions,
  type WireLine,
} from '../remote-sync-wire.js';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
const MESSAGE_ID = '6f1e2c9a-5b3d-4e8f-9a7b-2c4d6e8f0a1b';
const KB = 1024;

let base: string;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-sync-wire-')));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    process.env[key] = base;
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

/** Bytes whose value changes along their length, so a swapped or shifted part changes the result. */
function patternBytes(length: number): Buffer {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
  return bytes;
}

const apiLine = (fields: PartFields): WireLine => ({ event: 'api', seq: 1, id: MESSAGE_ID, op: 'send-message', ...fields });
const replyLine = (fields: PartFields): WireLine => ({ event: 'reply', id: MESSAGE_ID, ...fields });

/** The encoded lines that carry `bytes`, one per part. */
function wireOf(bytes: Buffer, build: (fields: PartFields) => WireLine): string[] {
  return encodeParts(bytes).map((fields) => encodeLine(build(fields)));
}

/** Feeds the lines to a reader in pieces of `chunkSize` bytes, then joins the parts they carry. */
function receive(lines: string[], options: PartJoinerOptions, chunkSize = 1000): Buffer {
  const wire = Buffer.from(lines.join(''), 'utf8');
  const reader = new LineReader();
  const joiner = new PartJoiner(options);
  let whole: Buffer | undefined;
  for (let at = 0; at < wire.length; at += chunkSize) {
    for (const text of reader.push(wire.subarray(at, at + chunkSize))) {
      const line = parseWireLine(text);
      if (!('part' in line)) throw new Error(`unexpected line ${line.event}`);
      const joined = joiner.add({ part: line.part, parts: line.parts, data: line.data });
      if (joined !== undefined) whole = joined;
    }
  }
  joiner.end();
  if (whole === undefined) throw new Error('no complete message');
  return whole;
}

/** The code of the RemoteError that `operation` throws. */
function errorCodeOf(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    if (error instanceof RemoteError) return error.code;
    throw error;
  }
  throw new Error('the operation did not fail');
}

describe('encodeParts', () => {
  it('splits bytes into parts of WIRE_PART_BYTES, and an empty message is one empty part', () => {
    const parts = encodeParts(patternBytes(60 * KB));
    expect(parts.map((part) => part.parts)).toEqual([2, 2]);
    expect(parts.map((part) => part.part)).toEqual([0, 1]);
    expect(encodeParts(Buffer.alloc(0))).toEqual([{ part: 0, parts: 1, data: '' }]);
  });

  it('keeps every api line of a 256 KiB message within the line limit', () => {
    expect(() => wireOf(patternBytes(API_MAX_BYTES), apiLine)).not.toThrow();
  });
});

describe('message round trip', () => {
  for (const size of [60 * KB, API_MAX_BYTES]) {
    it(`moves ${size} bytes both ways unchanged`, () => {
      const bytes = patternBytes(size);
      const hostToLeader = receive(wireOf(bytes, apiLine), { maxBytes: API_MAX_BYTES });
      const leaderToHost = receive(wireOf(bytes, replyLine), { maxBytes: REMOTE_FILE_MAX_BYTES });
      expect(hostToLeader.equals(bytes)).toBe(true);
      expect(leaderToHost.equals(bytes)).toBe(true);
    });
  }

  it('passes an empty message', () => {
    expect(receive(wireOf(Buffer.alloc(0), apiLine), { maxBytes: API_MAX_BYTES }).length).toBe(0);
  });

  it('checks the sha256 of a file when its last part arrives', () => {
    const bytes = patternBytes(100 * KB);
    const fileLine = (fields: PartFields): WireLine => ({ event: 'file', path: 'files/out/report.bin', sha256: sha256Of(bytes), ...fields });
    const lines = wireOf(bytes, fileLine);
    expect(receive(lines, { maxBytes: REMOTE_FILE_MAX_BYTES, sha256: sha256Of(bytes) }).equals(bytes)).toBe(true);
    expect(errorCodeOf(() => receive(lines, { maxBytes: REMOTE_FILE_MAX_BYTES, sha256: sha256Of(Buffer.from('other')) }))).toBe('hash_mismatch');
  });

  it('joins a Japanese text whose part boundary falls inside a character', () => {
    const text = '日本語のテキスト'.repeat(3000);
    const bytes = Buffer.from(text, 'utf8');
    expect(bytes.subarray(0, WIRE_PART_BYTES).toString('utf8').endsWith('\uFFFD')).toBe(true);
    expect(receive(wireOf(bytes, apiLine), { maxBytes: API_MAX_BYTES }).toString('utf8')).toBe(text);
  });
});

describe('damaged messages', () => {
  it('refuses a message with a missing middle part', () => {
    const lines = wireOf(patternBytes(API_MAX_BYTES), apiLine);
    lines.splice(3, 1);
    expect(errorCodeOf(() => receive(lines, { maxBytes: API_MAX_BYTES }))).toBe('part_missing');
  });

  it('refuses a message that ends before its last part', () => {
    const lines = wireOf(patternBytes(API_MAX_BYTES), apiLine);
    lines.pop();
    expect(errorCodeOf(() => receive(lines, { maxBytes: API_MAX_BYTES }))).toBe('part_missing');
  });

  it('refuses a message with more data than its limit', () => {
    const lines = wireOf(patternBytes(API_MAX_BYTES + 1), apiLine);
    expect(errorCodeOf(() => receive(lines, { maxBytes: API_MAX_BYTES }))).toBe('too_large');
  });

  it('refuses a part that arrives again', () => {
    const joiner = new PartJoiner({ maxBytes: API_MAX_BYTES });
    joiner.add({ part: 0, parts: 2, data: patternBytes(WIRE_PART_BYTES).toString('base64') });
    expect(errorCodeOf(() => joiner.add({ part: 0, parts: 2, data: '' }))).toBe('part_out_of_order');
  });

  it('refuses a part number outside the part count', () => {
    const joiner = new PartJoiner({ maxBytes: API_MAX_BYTES });
    expect(errorCodeOf(() => joiner.add({ part: 2, parts: 2, data: '' }))).toBe('bad_part');
  });

  it('refuses a part count that changes within one message', () => {
    const joiner = new PartJoiner({ maxBytes: API_MAX_BYTES });
    joiner.add({ part: 0, parts: 2, data: patternBytes(WIRE_PART_BYTES).toString('base64') });
    expect(errorCodeOf(() => joiner.add({ part: 1, parts: 3, data: '' }))).toBe('bad_part');
  });

  it('refuses a part before the last that is shorter than a part', () => {
    const joiner = new PartJoiner({ maxBytes: API_MAX_BYTES });
    expect(errorCodeOf(() => joiner.add({ part: 0, parts: 2, data: Buffer.alloc(100).toString('base64') }))).toBe('bad_part');
  });

  it('refuses a part larger than WIRE_PART_BYTES', () => {
    const joiner = new PartJoiner({ maxBytes: API_MAX_BYTES });
    expect(errorCodeOf(() => joiner.add({ part: 0, parts: 1, data: Buffer.alloc(WIRE_PART_BYTES + 1).toString('base64') }))).toBe('bad_part');
  });

  it('refuses data that is not canonical base64', () => {
    const joiner = new PartJoiner({ maxBytes: API_MAX_BYTES });
    expect(errorCodeOf(() => joiner.add({ part: 0, parts: 1, data: 'AB' }))).toBe('bad_part');
  });
});

describe('line limit', () => {
  it('refuses a line longer than WIRE_LINE_MAX_CHARS characters when it is encoded', () => {
    expect(errorCodeOf(() => encodeLine({ event: 'nudge', text: 'a'.repeat(WIRE_LINE_MAX_CHARS) }))).toBe('line_too_long');
  });

  it('encodes a line of exactly WIRE_LINE_MAX_CHARS characters', () => {
    const empty = JSON.stringify({ event: 'nudge', text: '' }).length;
    const line = encodeLine({ event: 'nudge', text: 'a'.repeat(WIRE_LINE_MAX_CHARS - empty) });
    expect(line.length).toBe(WIRE_LINE_MAX_CHARS + 1);
  });

  it('reads a line of exactly WIRE_LINE_MAX_CHARS characters, including one of 3-byte characters', () => {
    const reader = new LineReader();
    expect(reader.push(Buffer.from(`${'a'.repeat(WIRE_LINE_MAX_CHARS)}\n`))).toEqual(['a'.repeat(WIRE_LINE_MAX_CHARS)]);
    expect(new LineReader().push(Buffer.from(`${'日'.repeat(WIRE_LINE_MAX_CHARS)}\n`))).toEqual(['日'.repeat(WIRE_LINE_MAX_CHARS)]);
  });

  it('refuses a terminated line one character over the limit', () => {
    expect(errorCodeOf(() => new LineReader().push(Buffer.from(`${'a'.repeat(WIRE_LINE_MAX_CHARS + 1)}\n`)))).toBe('line_too_long');
  });

  it('refuses a line of 3-byte characters one character over the limit', () => {
    expect(errorCodeOf(() => new LineReader().push(Buffer.from(`${'日'.repeat(WIRE_LINE_MAX_CHARS + 1)}\n`)))).toBe('line_too_long');
  });

  it('refuses an unterminated line that can no longer be within the limit, before its line end arrives', () => {
    const reader = new LineReader();
    expect(errorCodeOf(() => reader.push(Buffer.from('a'.repeat(3 * WIRE_LINE_MAX_CHARS + 1))))).toBe('line_too_long');
  });
});

describe('LineReader', () => {
  it('keeps Polish and Japanese characters whole when the bytes are cut at any point', () => {
    const line = { event: 'nudge', text: 'zażółć gęślą jaźń 日本語のテキスト' } as const;
    const wire = Buffer.from(encodeLine(line), 'utf8');
    for (let cut = 0; cut <= wire.length; cut += 1) {
      const reader = new LineReader();
      const lines = [...reader.push(wire.subarray(0, cut)), ...reader.push(wire.subarray(cut))];
      expect(lines).toEqual([JSON.stringify(line)]);
    }
  });

  it('keeps Polish and Japanese characters whole when the bytes come one at a time', () => {
    const line = { event: 'nudge', text: 'zażółć gęślą jaźń 日本語のテキスト' } as const;
    const reader = new LineReader();
    const lines: string[] = [];
    for (const byte of Buffer.from(encodeLine(line), 'utf8')) lines.push(...reader.push(Buffer.from([byte])));
    expect(lines).toEqual([JSON.stringify(line)]);
  });

  it('returns every complete line of a chunk, and keeps a tail until its line end arrives', () => {
    const reader = new LineReader();
    expect(reader.push(Buffer.from('{"event":"ping"}\n{"event":"replied",'))).toEqual(['{"event":"ping"}']);
    expect(reader.push(Buffer.from('"id":"x"}\n'))).toEqual(['{"event":"replied","id":"x"}']);
  });

  it('refuses bytes that are not UTF-8', () => {
    expect(errorCodeOf(() => new LineReader().push(Buffer.from([0xff, 0x0a])))).toBe('bad_line');
  });
});

describe('superseded line', () => {
  it('encodes as one JSON line and reads back as the same line through the line reader and the parser', () => {
    const text = encodeLine({ event: 'superseded' });
    expect(text).toBe('{"event":"superseded"}\n');
    expect(new LineReader().push(Buffer.from(text, 'utf8')).map(parseWireLine)).toEqual([{ event: 'superseded' }]);
  });
});

describe('parseWireLine', () => {
  it('reads a line of a known kind', () => {
    expect(parseWireLine('{"event":"replied","id":"x"}')).toEqual({ event: 'replied', id: 'x' });
  });

  it('reads the superseded line that a host writes when a newer connection takes over', () => {
    expect(parseWireLine('{"event":"superseded"}')).toEqual({ event: 'superseded' });
  });

  it('refuses a blank line, a line that is not an object, and an unknown kind', () => {
    expect(errorCodeOf(() => parseWireLine(''))).toBe('bad_line');
    expect(errorCodeOf(() => parseWireLine('[]'))).toBe('bad_line');
    expect(errorCodeOf(() => parseWireLine('{"event":"nope"}'))).toBe('bad_line');
  });
});
