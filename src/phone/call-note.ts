/**
 * The note of one call: a short Markdown file in the phone folder, written once when the call has ended. It is built only
 * from the turn records the voice process already writes to calls/turns.jsonl, so no model is called. The words of the
 * call are in the note only when phone.storeText is on. The records hold no decisions or open items, and the note says so.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PhoneConfig } from './config.js';
import { phonePaths } from './paths.js';

export interface CallNoteSettings extends Pick<PhoneConfig, 'storeText'> {
  /** Whether a note is written for each call. Off unless the phone object sets it to true. */
  enabled: boolean;
}

export type CallNoteResult =
  | { written: true; path: string }
  | { written: false; reason: 'disabled' | 'exists' | 'no_turns' };

/** One line of calls/turns.jsonl, as scripts/phone/metrics.py writes it. Times are epoch seconds. */
export interface TurnRecord {
  call: string;
  end_of_speech: number | undefined;
  first_sound: number | undefined;
  heard: string | undefined;
  answer: string | undefined;
}

const CALL_ID = /^[A-Za-z0-9_-]{1,128}$/;
const NO_TEXT = 'The text of the call is not saved (phone.storeText is off), so this note has no words from the call.';
const NOT_RECORDED = 'Not recorded. The phone keeps no record of decisions or open items, and no model is called to find them.';

/**
 * Writes the note of the call when the setting is on, the call has turns and no note exists yet. A second call for the
 * same call id leaves the first note as it is.
 */
export function writeCallNote(callId: string, settings: CallNoteSettings): CallNoteResult {
  if (!settings.enabled) return { written: false, reason: 'disabled' };
  if (!CALL_ID.test(callId)) throw new RangeError('call id must be 1 to 128 letters, digits, _ or -');

  const paths = phonePaths();
  const dir = join(paths.root, 'calls', 'notes');
  const file = join(dir, `${callId}.md`);
  if (existsSync(file)) return { written: false, reason: 'exists' };

  const turns = readTurns(paths.turnsFile, callId);
  if (turns.length === 0) return { written: false, reason: 'no_turns' };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    // The words can be in the note, so the file is 0600 from its first write. 'wx' keeps an earlier note whole.
    writeFileSync(file, renderCallNote(callId, turns, settings.storeText), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (hasErrorCode(error, 'EEXIST')) return { written: false, reason: 'exists' };
    rmSync(file, { force: true });
    throw error;
  }
  return { written: true, path: file };
}

/** The turn records of one call, in file order. A line that is not a turn record, such as a torn last line, is skipped. */
function readTurns(file: string, callId: string): TurnRecord[] {
  if (!existsSync(file)) return [];
  const turns: TurnRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const record = parseTurn(line);
    if (record !== null && record.call === callId) turns.push(record);
  }
  return turns;
}

function parseTurn(line: string): TurnRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.call !== 'string') return null;
  return {
    call: raw.call,
    end_of_speech: timeOf(raw.end_of_speech),
    first_sound: timeOf(raw.first_sound),
    heard: typeof raw.heard === 'string' ? raw.heard : undefined,
    answer: typeof raw.answer === 'string' ? raw.answer : undefined,
  };
}

/** An epoch-seconds time that a Date can show; anything else is read as no time. */
function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Number.isNaN(new Date(value * 1000).getTime()) ? undefined : value;
}

/** The note text. The words come from the records only when storeText is on. */
export function renderCallNote(callId: string, turns: TurnRecord[], storeText: boolean): string {
  const times = turns
    .flatMap((turn) => [turn.end_of_speech, turn.first_sound])
    .filter((time): time is number => time !== undefined);
  const started = times.length === 0 ? undefined : Math.min(...times);
  const ended = times.length === 0 ? undefined : Math.max(...times);

  const lines = [
    '# Call note',
    '',
    `Call: ${callId}`,
    `Started: ${started === undefined ? 'unknown' : isoOf(started)}`,
    `Ended: ${ended === undefined ? 'unknown' : isoOf(ended)}`,
    `Duration: ${started === undefined || ended === undefined ? 'unknown' : `${Math.round(ended - started)} s`}`,
    `Turns: ${turns.length}`,
    '',
    '## Conversation',
    '',
  ];
  if (storeText) {
    turns.forEach((turn, index) => {
      lines.push(`${index + 1}. Owner: ${quoteOf(turn.heard)}`, `   Agent: ${quoteOf(turn.answer)}`);
    });
  } else {
    lines.push(NO_TEXT);
  }
  lines.push('', '## Decisions and open items', '', NOT_RECORDED, '');
  return lines.join('\n');
}

function isoOf(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

/** One line per turn side: JSON quoting keeps a line break inside the words from splitting the note. */
function quoteOf(text: string | undefined): string {
  return text === undefined ? '(not saved)' : JSON.stringify(text);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code;
}
