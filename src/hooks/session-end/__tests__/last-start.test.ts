import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { cleanupTransientState } from '../index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_STATE_DIR'] as const;

let home: string;
let project: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-last-start-')));
  project = join(home, 'project');
  mkdirSync(project);
  execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = home;
  delete process.env.OMC_STATE_DIR;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function sessionDir(sessionId: string): string {
  return join(project, '.omc', 'state', 'sessions', sessionId);
}

function setAge(file: string, ageDays: number): void {
  const time = new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(file, time, time);
}

interface SeedOptions {
  startAgeDays: number;
  /** Writes session-started.json with this age. */
  markerAgeDays?: number;
  /** Writes the transcript with this age and names it in session-started.json. */
  transcriptAgeDays?: number;
}

/** Writes the records SessionStart leaves for a session that started `startAgeDays` ago. */
function seedSession(sessionId: string, options: SeedOptions): void {
  const dir = sessionDir(sessionId);
  mkdirSync(dir, { recursive: true });
  const lastStart = join(dir, 'last-start.json');
  writeFileSync(lastStart, JSON.stringify({ session_id: sessionId, started_at: new Date(Date.now() - options.startAgeDays * DAY_MS).toISOString() }));
  setAge(lastStart, options.startAgeDays);

  if (options.markerAgeDays === undefined) return;
  const marker = join(dir, 'session-started.json');
  const body: Record<string, string> = { session_id: sessionId };
  if (options.transcriptAgeDays !== undefined) {
    const transcript = join(home, `${sessionId}.jsonl`);
    writeFileSync(transcript, '{}\n');
    setAge(transcript, options.transcriptAgeDays);
    body.transcript_path = transcript;
  }
  writeFileSync(marker, JSON.stringify(body));
  setAge(marker, options.markerAgeDays);
}

describe('cleanupTransientState prunes last-start.json of sessions that are not alive', () => {
  it('keeps the start record of a long session whose transcript changed within 30 days', () => {
    seedSession('long-live', { startAgeDays: 40, markerAgeDays: 40, transcriptAgeDays: 1 });

    cleanupTransientState(project, 'ending-one');

    expect(existsSync(join(sessionDir('long-live'), 'last-start.json'))).toBe(true);
  });

  it('keeps the start record of a session whose marker changed within 30 days', () => {
    seedSession('marker-live', { startAgeDays: 40, markerAgeDays: 1 });

    cleanupTransientState(project, 'ending-one');

    expect(existsSync(join(sessionDir('marker-live'), 'last-start.json'))).toBe(true);
  });

  it('removes the start record of a session whose marker and transcript are both older than 30 days', () => {
    seedSession('long-gone', { startAgeDays: 40, markerAgeDays: 40, transcriptAgeDays: 40 });

    cleanupTransientState(project, 'ending-one');

    expect(existsSync(join(sessionDir('long-gone'), 'last-start.json'))).toBe(false);
  });

  it('removes the start record of a session with no marker', () => {
    seedSession('no-marker', { startAgeDays: 40 });

    cleanupTransientState(project, 'ending-one');

    expect(existsSync(join(sessionDir('no-marker'), 'last-start.json'))).toBe(false);
  });

  it('keeps the start record of a session younger than 30 days', () => {
    seedSession('young', { startAgeDays: 2 });

    cleanupTransientState(project, 'ending-one');

    expect(existsSync(join(sessionDir('young'), 'last-start.json'))).toBe(true);
  });

  it('keeps the start record of the ending session', () => {
    seedSession('ending-one', { startAgeDays: 40 });

    cleanupTransientState(project, 'ending-one');

    expect(existsSync(join(sessionDir('ending-one'), 'last-start.json'))).toBe(true);
  });
});
