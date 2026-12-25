import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sweepStaleSessionState } from '../stale-state.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-25T12:00:00Z');
const MODE_FILES: ReadonlySet<string> = new Set(['ralph-state.json', 'team-state.json']);

describe('sweepStaleSessionState', () => {
  let stateDir: string;
  let transcriptPath: string;
  let tmpDir: string;

  const put = (name: string, content: unknown, ageMs: number): string => {
    const file = path.join(stateDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    const seconds = (NOW - ageMs) / 1000;
    fs.utimesSync(file, seconds, seconds);
    return file;
  };

  const marker = (sessionId: string, body: Record<string, unknown>, ageMs: number): void => {
    put(path.join('sessions', sessionId, 'session-started.json'), { session_id: sessionId, ...body }, ageMs);
  };

  // A dead session: its marker and its transcript are both older than a day.
  const deadSession = (sessionId: string): void => {
    fs.utimesSync(transcriptPath, (NOW - 3 * DAY_MS) / 1000, (NOW - 3 * DAY_MS) / 1000);
    marker(sessionId, { transcript_path: transcriptPath }, 3 * DAY_MS);
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-stale-state-'));
    stateDir = path.join(tmpDir, '.omc', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, '{}\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes an old file of a dead session: marker and transcript both older than a day', () => {
    marker('dead1', { transcript_path: transcriptPath }, 3 * DAY_MS);
    fs.utimesSync(transcriptPath, (NOW - 3 * DAY_MS) / 1000, (NOW - 3 * DAY_MS) / 1000);
    const file = put('autopilot-session-dead1.json', { active: false }, 3 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('keeps a file of a session whose marker is fresh', () => {
    marker('live1', {}, 60 * 1000);
    const file = put('autopilot-session-live1.json', { active: false }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps a file of a session older than a day whose transcript changed recently', () => {
    marker('long1', { transcript_path: transcriptPath }, 3 * DAY_MS);
    const file = put('wiki-state-session-long1.json', { active: false }, 3 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps a file of a session whose marker is old and names no transcript (unknown)', () => {
    marker('legacy1', {}, 3 * DAY_MS);
    const file = put('autopilot-session-legacy1.json', { active: false }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps a session-suffixed file younger than its orphan threshold', () => {
    deadSession('dead2');
    const file = put('autopilot-session-dead2.json', { active: false }, 2 * 60 * 60 * 1000);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps an active file of a dead session', () => {
    deadSession('dead3');
    const file = put('ralph-state.json', { active: true, session_id: 'dead3' }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps a skill ledger that still has a live workflow slot', () => {
    deadSession('dead4');
    const file = put(
      'skill-active-state.json',
      { session_id: 'dead4', active_skills: { ralph: { completed_at: null } } },
      10 * DAY_MS,
    );

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('removes an old inactive mode file that names no session', () => {
    const file = put('ralph-state.json', { active: false }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('keeps an old active mode file that names no session', () => {
    const file = put('ralph-state.json', { active: true }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps an old mode file that names no session and no active flag', () => {
    const file = put('ralph-state.json', { phase: 'done' }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps a foreign file that names no session, even when inactive', () => {
    const file = put('foreign.json', { active: false, mine: true }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps work-context.json and plan-attest.json even when old and of a dead session', () => {
    deadSession('dead5');
    const work = put('work-context.json', { session_id: 'dead5' }, 10 * DAY_MS);
    const attest = put('plan-attest.json', { session_id: 'dead5' }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(work)).toBe(true);
    expect(fs.existsSync(attest)).toBe(true);
  });

  it('never removes non-JSON files, and keeps unparseable JSON', () => {
    deadSession('dead6');
    const db = put('state.db', 'sqlite', 10 * DAY_MS);
    const lock = put('.state-mutation-locks.db', 'lock', 10 * DAY_MS);
    const broken = put('wiki-state-session-dead6.json', '{not json', 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(db)).toBe(true);
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.existsSync(broken)).toBe(true);
  });

  it('keeps a mode file whose session_id is not a safe id', () => {
    const file = put('ralph-state.json', { active: false, session_id: '../../etc' }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('removes an old file of a session that ended: no marker, but its ended record exists', () => {
    fs.mkdirSync(path.join(tmpDir, '.omc', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.omc', 'sessions', 'ended1.json'), '{}');
    const file = put('autopilot-session-ended1.json', { active: false }, 3 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('keeps a file of a session that ended and was resumed under the same id (marker written after the end)', () => {
    fs.mkdirSync(path.join(tmpDir, '.omc', 'sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.omc', 'sessions', 'resumed1.json'),
      JSON.stringify({ ended_at: new Date(NOW - 2 * DAY_MS).toISOString() }),
    );
    marker('resumed1', { started_at: new Date(NOW - 60 * 1000).toISOString() }, 60 * 1000);
    const file = put('autopilot-session-resumed1.json', { active: false }, 3 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('removes a file of a session whose marker predates its end record', () => {
    fs.mkdirSync(path.join(tmpDir, '.omc', 'sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.omc', 'sessions', 'ended2.json'),
      JSON.stringify({ ended_at: new Date(NOW - 60 * 1000).toISOString() }),
    );
    marker('ended2', { started_at: new Date(NOW - 3 * DAY_MS).toISOString() }, 3 * DAY_MS);
    const file = put('autopilot-session-ended2.json', { active: false }, 3 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('keeps a file of a session with no marker and no ended record (unknown)', () => {
    const file = put('autopilot-session-unknown1.json', { active: false }, 10 * DAY_MS);

    expect(sweepStaleSessionState(stateDir, MODE_FILES, NOW)).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('returns 0 when the state directory does not exist', () => {
    expect(sweepStaleSessionState(path.join(tmpDir, 'missing'), MODE_FILES, NOW)).toBe(0);
  });
});
