import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isolatedClaudeArgs } from '../../lib/isolated-claude.js';
import {
  MEETING_ID_PATTERN,
  SPEAKER_MAX_CHARS,
  appendUtterance,
  ensureMeetingsSubdir,
  isEnded,
  markEnded,
  meetingsDir,
  notesPath,
  readUtterances,
  renderTranscript,
  runTranscriptLoop,
  transcriptPath,
  writeNotes,
} from '../transcript.js';

const NOTES = [
  '## Participants',
  'Ana and Bo.',
  '',
  '## Decisions',
  'Ship on Friday.',
  '',
  '## Tasks',
  '- Bo: write the test.',
  '',
  '## Risks',
  'None named.',
].join('\n');

let root: string;
let callsFile: string;
let argvFile: string;
let stdinFile: string;
const saved = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-meet-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  callsFile = join(root, 'calls.txt');
  argvFile = join(root, 'argv.txt');
  stdinFile = join(root, 'stdin.txt');
  // Fake `claude`: records each run (arguments, stdin) and prints a fixed notes document.
  const script = [
    '#!/bin/sh',
    `printf 'run\\n' >> '${callsFile}'`,
    `printf '%s\\n' "$@" > '${argvFile}'`,
    `cat > '${stdinFile}'`,
    "cat <<'EOF'",
    NOTES,
    'EOF',
    '',
  ].join('\n');
  writeFileSync(join(bin, 'claude'), script);
  chmodSync(join(bin, 'claude'), 0o755);
  process.env.PATH = `${bin}:${saved.PATH ?? ''}`;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
});

afterEach(() => {
  process.env.PATH = saved.PATH;
  if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
});

const at = (second: number) => new Date(Date.UTC(2026, 11, 19, 10, 0, second));

describe('meeting transcript store', () => {
  it('appends utterances and reads them back in order', () => {
    appendUtterance('m1', 'Ana', 'first', at(0));
    appendUtterance('m1', 'Bo', 'second', at(1));
    expect(readUtterances('m1')).toEqual([
      { ts: at(0).toISOString(), speaker: 'Ana', text: 'first' },
      { ts: at(1).toISOString(), speaker: 'Bo', text: 'second' },
    ]);
  });

  it('accepts only plain meeting ids, so an id never names a path', () => {
    expect(MEETING_ID_PATTERN.test('m1')).toBe(true);
    expect(MEETING_ID_PATTERN.test('../etc')).toBe(false);
    expect(() => appendUtterance('../escape', 'Ana', 'x')).toThrow(/meeting id/);
  });

  it('refuses utterances after stop and keeps the end marker', () => {
    appendUtterance('m2', 'Ana', 'before stop');
    markEnded('m2', at(5));
    expect(isEnded('m2')).toBe(true);
    expect(() => appendUtterance('m2', 'Ana', 'after stop')).toThrow(/ended/);
    expect(readUtterances('m2')).toHaveLength(1);
  });

  it('skips a torn line and keeps the lines around it', () => {
    appendUtterance('m4', 'Ana', 'before');
    appendFileSync(transcriptPath('m4'), '{"ts":"2026-12-1\n');
    appendUtterance('m4', 'Bo', 'after');
    expect(readUtterances('m4').map((u) => u.text)).toEqual(['before', 'after']);
  });

  it('skips JSON lines that are not utterance objects', () => {
    appendUtterance('m4', 'Ana', 'kept');
    appendFileSync(
      transcriptPath('m4'),
      ['null', '"text"', '{"ts":"x","speaker":"Ana"}', '{"ts":1,"speaker":"Ana","text":"hi"}', '{}'].join('\n') + '\n',
    );
    expect(readUtterances('m4').map((u) => u.text)).toEqual(['kept']);
  });

  it('keeps the meetings directory and its files owner-only', () => {
    appendUtterance('m6', 'Ana', 'private');
    expect(statSync(meetingsDir()).mode & 0o777).toBe(0o700);
    expect(statSync(transcriptPath('m6')).mode & 0o777).toBe(0o600);
  });

  it('repairs an existing meetings directory and subdirectory with a wider mode', () => {
    mkdirSync(meetingsDir(), { recursive: true, mode: 0o755 });
    chmodSync(meetingsDir(), 0o755);
    const sub = ensureMeetingsSubdir('browser-profile');
    chmodSync(sub, 0o755);
    const nested = ensureMeetingsSubdir('browser-profile', 'teams');
    expect(statSync(meetingsDir()).mode & 0o777).toBe(0o700);
    expect(statSync(sub).mode & 0o777).toBe(0o700);
    expect(statSync(nested).mode & 0o777).toBe(0o700);
  });

  it('truncates an overlong speaker and refuses an empty one', () => {
    appendUtterance('m5', 'x'.repeat(SPEAKER_MAX_CHARS + 20), 'hi');
    expect(readUtterances('m5')[0].speaker).toHaveLength(SPEAKER_MAX_CHARS);
    expect(() => appendUtterance('m5', '   ', 'hi')).toThrow(/speaker is empty/);
  });
});

describe('transcript rendering', () => {
  it('keeps the newest lines that fit and says how many were left out', () => {
    const line = (text: string, second: number) => ({ ts: at(second).toISOString(), speaker: 'Ana', text });
    const out = renderTranscript([line('one', 0), line('two', 1), line('three', 2)], 40);
    expect(out.startsWith('[2 earlier utterances left out]\n')).toBe(true);
    expect(out).toContain('three');
    expect(out).not.toContain('one');
  });
});

describe('notes', () => {
  it('writes nothing when the transcript is empty', async () => {
    let runs = 0;
    const written = await writeNotes('empty', async () => {
      runs++;
      return NOTES;
    });
    expect(written).toBe(false);
    expect(runs).toBe(0);
    expect(existsSync(notesPath('empty'))).toBe(false);
  });

  it('says in the notes file when the oldest utterances are not in them', async () => {
    for (let i = 0; i < 35; i++) appendUtterance('m9', 'Ana', `${i} ${'x'.repeat(1990)}`, at(i));
    expect(await writeNotes('m9', async () => NOTES)).toBe(true);
    const notes = readFileSync(notesPath('m9'), 'utf8');
    expect(notes).toMatch(/^_Notes cover the newest utterances only; \d+ earlier utterances/);
    expect(notes.match(/^## /gm)).toHaveLength(4);
  });

  it('rejects model output without the four sections and keeps no notes file', async () => {
    appendUtterance('m3', 'Ana', 'only one line');
    await expect(writeNotes('m3', async () => 'free text, no sections')).rejects.toThrow(/sections/);
    expect(existsSync(notesPath('m3'))).toBe(false);
  });

  it('builds the isolated claude argv: print mode, no tools, no MCP, no skipped permissions', () => {
    const args = isolatedClaudeArgs('system', 'haiku');
    expect(args).toEqual(expect.arrayContaining(['-p', '--tools', '', '--disallowedTools', 'mcp__*', '--strict-mcp-config']));
    expect(args).toEqual(expect.arrayContaining(['--no-session-persistence', '--permission-prompts', 'none', '--max-turns']));
    expect(args).toEqual(expect.arrayContaining(['--setting-sources', 'user']));
    expect(args).not.toContain('--dangerously-skip-permissions');
  });
});

describe('transcript loop with a test clock', () => {
  it('skips a notes pass when no line was added since the last one, and still runs the last pass', async () => {
    appendUtterance('m7', 'Ana', 'one', at(0));
    appendUtterance('m7', 'Bo', 'two', at(1));
    let clock = 0;
    await runTranscriptLoop('m7', {
      notesIntervalMs: 60_000,
      pollMs: 1000,
      wait: async (ms) => {
        clock += ms;
        if (clock >= 180_000) markEnded('m7', at(0));
      },
    });
    // The 60 s tick runs; the 120 s tick sees no new line and is skipped; the last pass after stop runs.
    expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('rejects when the last notes pass fails, so the command exits with an error', async () => {
    appendUtterance('m10', 'Ana', 'one', at(0));
    markEnded('m10', at(1));
    await expect(
      runTranscriptLoop('m10', {
        notesIntervalMs: 60_000,
        pollMs: 1000,
        wait: async () => {},
        runner: async () => {
          throw new Error('model unavailable');
        },
      }),
    ).rejects.toThrow('model unavailable');
  });

  it('resolves false when the meeting ended with no lines', async () => {
    markEnded('m11', at(0));
    const written = await runTranscriptLoop('m11', {
      notesIntervalMs: 60_000,
      pollMs: 1000,
      wait: async () => {},
      runner: async () => NOTES,
    });
    expect(written).toBe(false);
    expect(existsSync(notesPath('m11'))).toBe(false);
  });

  it('goes on after a notes pass fails and writes notes on a later pass', async () => {
    appendUtterance('m8', 'Ana', 'one', at(0));
    let runs = 0;
    let clock = 0;
    await runTranscriptLoop('m8', {
      notesIntervalMs: 60_000,
      pollMs: 1000,
      wait: async (ms) => {
        clock += ms;
        if (clock >= 120_000) markEnded('m8', at(0));
      },
      runner: async () => {
        runs++;
        if (runs === 1) throw new Error('model unavailable');
        return NOTES;
      },
    });
    expect(runs).toBeGreaterThanOrEqual(2);
    expect(existsSync(notesPath('m8'))).toBe(true);
  });

  it('ten utterances from two speakers and five minutes: notes have four sections, stop writes the end marker', async () => {
    for (let i = 0; i < 10; i++) {
      appendUtterance('m1', i % 2 ? 'Bo' : 'Ana', `point ${i}`, at(i));
    }
    let clock = 0;
    await runTranscriptLoop('m1', {
      notesIntervalMs: 5 * 60_000,
      pollMs: 1000,
      wait: async (ms) => {
        clock += ms;
        // The stop command arrives at the five-minute mark of the test clock.
        if (clock >= 5 * 60_000) markEnded('m1', at(0));
      },
    });

    expect(readUtterances('m1')).toHaveLength(10);
    expect(isEnded('m1')).toBe(true);
    const notes = readFileSync(notesPath('m1'), 'utf8');
    expect(notes.match(/^## /gm)).toHaveLength(4);
    expect(notes).toContain('## Participants');
    expect(notes).toContain('## Decisions');
    expect(notes).toContain('## Tasks');
    expect(notes).toContain('## Risks');

    // One run at the five-minute tick, one final run after stop.
    expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toHaveLength(2);
    // The transcript reaches the model inside the untrusted-content envelope.
    const stdin = readFileSync(stdinFile, 'utf8');
    expect(stdin).toContain('UNTRUSTED CLI RESPONSE');
    expect(stdin).toContain('point 9');
    // The isolated run never gets tools, MCP servers or a session.
    const argv = readFileSync(argvFile, 'utf8').split('\n');
    expect(argv).toContain('-p');
    expect(argv).toContain('mcp__*');
    expect(argv).toContain('--no-session-persistence');
  });
});
