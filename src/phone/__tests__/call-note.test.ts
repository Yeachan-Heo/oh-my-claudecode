import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CallNoteSettings, writeCallNote } from '../call-note.js';
import { phonePaths } from '../paths.js';

const ON: CallNoteSettings = { enabled: true, storeText: true };
const NO_TEXT_SENTENCE = 'The text of the call is not saved (phone.storeText is off)';
const OWNER_WORDS = 'Sample owner words';
const AGENT_WORDS = 'Sample agent words';

/** One turn record as scripts/phone/metrics.py writes it: the turn starts at `start` and the agent speaks a second later. */
function turnLine(call: string, turn: number, start: number, heard = OWNER_WORDS, answer = AGENT_WORDS): string {
  return JSON.stringify({
    call,
    turn,
    end_of_speech: start,
    first_sound: start + 1,
    silence_ms: 1000,
    stt_ms: 200,
    llm_ttft_ms: 400,
    tts_ttfb_ms: 300,
    heard,
    answer,
    interrupted: false,
  });
}

describe('call note', () => {
  let root: string;
  let savedOmcHome: string | undefined;
  const notesDir = (): string => join(phonePaths().root, 'calls', 'notes');
  const turnsFile = (): string => phonePaths().turnsFile;

  const writeTurns = (lines: string[]): void => {
    mkdirSync(dirname(turnsFile()), { recursive: true });
    writeFileSync(turnsFile(), `${lines.join('\n')}\n`);
  };

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-call-note-')));
    process.env.OMC_HOME = join(root, 'omc');
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    rmSync(root, { recursive: true, force: true });
  });

  it('writes nothing while the setting is off', () => {
    writeTurns([turnLine('AJ_call_a', 1, 10), turnLine('AJ_call_a', 2, 20)]);

    expect(writeCallNote('AJ_call_a', { enabled: false, storeText: true })).toEqual({ written: false, reason: 'disabled' });
    expect(existsSync(notesDir())).toBe(false);
  });

  it('writes one note file for a call while the setting is on', () => {
    writeTurns([turnLine('AJ_call_a', 1, 10), turnLine('AJ_call_a', 2, 20)]);

    const result = writeCallNote('AJ_call_a', ON);

    expect(result).toEqual({ written: true, path: join(notesDir(), 'AJ_call_a.md') });
    expect(readdirSync(notesDir())).toEqual(['AJ_call_a.md']);
    const note = readFileSync(join(notesDir(), 'AJ_call_a.md'), 'utf8');
    expect(note).toContain('Call: AJ_call_a\n');
    expect(note).toContain(`Started: ${new Date(10_000).toISOString()}\n`);
    expect(note).toContain(`Ended: ${new Date(21_000).toISOString()}\n`);
    expect(note).toContain('Duration: 11 s\n');
    expect(note).toContain('Turns: 2\n');
    expect(note).toContain(`1. Owner: "${OWNER_WORDS}"\n   Agent: "${AGENT_WORDS}"\n`);
    expect(note).toContain('## Decisions and open items');
  });

  it.skipIf(process.platform === 'win32')('makes the note file 0600 from its first write', () => {
    writeTurns([turnLine('AJ_call_a', 1, 10)]);

    writeCallNote('AJ_call_a', ON);

    expect(statSync(join(notesDir(), 'AJ_call_a.md')).mode & 0o777).toBe(0o600);
  });

  it('does not write a second note for the same call, and keeps the first one', () => {
    writeTurns([turnLine('AJ_call_a', 1, 10)]);
    writeCallNote('AJ_call_a', ON);
    const first = readFileSync(join(notesDir(), 'AJ_call_a.md'), 'utf8');
    writeTurns([turnLine('AJ_call_a', 1, 10), turnLine('AJ_call_a', 2, 30, 'Later owner words')]);

    expect(writeCallNote('AJ_call_a', ON)).toEqual({ written: false, reason: 'exists' });
    expect(readdirSync(notesDir())).toEqual(['AJ_call_a.md']);
    expect(readFileSync(join(notesDir(), 'AJ_call_a.md'), 'utf8')).toBe(first);
  });

  it('writes a separate note for each call', () => {
    writeTurns([turnLine('AJ_call_a', 1, 10), turnLine('AJ_call_b', 1, 100)]);

    writeCallNote('AJ_call_a', ON);
    writeCallNote('AJ_call_b', ON);

    expect(readdirSync(notesDir()).sort()).toEqual(['AJ_call_a.md', 'AJ_call_b.md']);
    expect(readFileSync(join(notesDir(), 'AJ_call_b.md'), 'utf8')).toContain('Turns: 1\n');
  });

  it('leaves the words of the call out when storeText is off, and says so in one sentence', () => {
    writeTurns([turnLine('AJ_call_a', 1, 10)]);

    writeCallNote('AJ_call_a', { enabled: true, storeText: false });

    const note = readFileSync(join(notesDir(), 'AJ_call_a.md'), 'utf8');
    expect(note).not.toContain(OWNER_WORDS);
    expect(note).not.toContain(AGENT_WORDS);
    expect(note).toContain(`${NO_TEXT_SENTENCE}, so this note has no words from the call.\n`);
    expect(note).toContain('Turns: 1\n');
  });

  it('writes no file for a call without turns', () => {
    writeTurns([turnLine('AJ_call_other', 1, 10)]);

    expect(writeCallNote('AJ_call_a', ON)).toEqual({ written: false, reason: 'no_turns' });
    expect(existsSync(notesDir())).toBe(false);
  });

  it('writes no file when there is no turns file at all', () => {
    expect(writeCallNote('AJ_call_a', ON)).toEqual({ written: false, reason: 'no_turns' });
    expect(existsSync(notesDir())).toBe(false);
  });

  it('skips a torn last line of the turns file', () => {
    writeTurns([turnLine('AJ_call_a', 1, 10)]);
    writeFileSync(turnsFile(), `${readFileSync(turnsFile(), 'utf8')}{"call":"AJ_call_a","turn":2`);

    writeCallNote('AJ_call_a', ON);

    expect(readFileSync(join(notesDir(), 'AJ_call_a.md'), 'utf8')).toContain('Turns: 1\n');
  });

  it('rejects a call id that is not a plain name', () => {
    expect(() => writeCallNote('../AJ_call_a', ON)).toThrow(RangeError);
    expect(existsSync(notesDir())).toBe(false);
  });
});
