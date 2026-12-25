import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sweepStaleCheckpoints, sweepStaleSessionState } from '../stale-state.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stale-state-liveness-'));
}

function write(file: string, body: unknown, ageMs: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  const seconds = (NOW - ageMs) / 1000;
  fs.utimesSync(file, seconds, seconds);
}

function marker(stateDir: string, sessionId: string, ageMs: number): void {
  write(path.join(stateDir, 'sessions', sessionId, 'session-started.json'), { session_id: sessionId }, ageMs);
}

describe('sweepStaleSessionState liveness', () => {
  it('keeps an old session file when no marker names its session', () => {
    const stateDir = path.join(tmpDir(), '.omc', 'state');
    write(path.join(stateDir, 'autopilot-session-nomarker.json'), { active: false }, 3 * DAY);

    expect(sweepStaleSessionState(stateDir, new Set(), NOW)).toBe(0);
    expect(fs.existsSync(path.join(stateDir, 'autopilot-session-nomarker.json'))).toBe(true);
  });

  it('keeps an old file of a live session whose marker is in the main repository', () => {
    const base = tmpDir();
    const main = path.join(base, 'main');
    const worktree = path.join(base, 'wt');
    fs.mkdirSync(main);
    execFileSync('git', ['init', '-q'], { cwd: main });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: main });
    execFileSync('git', ['worktree', 'add', '-q', worktree], { cwd: main });

    const worktreeState = path.join(worktree, '.omc', 'state');
    const mainState = path.join(main, '.omc', 'state');
    write(path.join(worktreeState, 'autopilot-session-LIVE.json'), { active: false, session_id: 'LIVE' }, 3 * DAY);
    marker(mainState, 'LIVE', 0);

    expect(sweepStaleSessionState(worktreeState, new Set(), NOW)).toBe(0);
    expect(fs.existsSync(path.join(worktreeState, 'autopilot-session-LIVE.json'))).toBe(true);
  });
});

describe('sweepStaleCheckpoints', () => {
  it('removes an old checkpoint of a gone session and keeps the checkpoint of a live one', () => {
    const stateDir = path.join(tmpDir(), '.omc', 'state');
    marker(stateDir, 'live1', 0);
    fs.mkdirSync(path.join(path.dirname(stateDir), 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(stateDir), 'sessions', 'dead1.json'), '{}');
    write(path.join(stateDir, 'checkpoints', 'checkpoint-dead.json'), { session_id: 'dead1' }, 2 * DAY);
    write(path.join(stateDir, 'checkpoints', 'checkpoint-live.json'), { session_id: 'live1' }, 2 * DAY);

    expect(sweepStaleCheckpoints(stateDir, NOW)).toBe(1);
    expect(fs.existsSync(path.join(stateDir, 'checkpoints', 'checkpoint-dead.json'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'checkpoints', 'checkpoint-live.json'))).toBe(true);
  });

  it('keeps wisdom exports and checkpoints without a session', () => {
    const stateDir = path.join(tmpDir(), '.omc', 'state');
    write(path.join(stateDir, 'checkpoints', 'wisdom-x.md'), '# notes', 5 * DAY);
    write(path.join(stateDir, 'checkpoints', 'checkpoint-nosession.json'), { trigger: 'manual' }, 5 * DAY);

    expect(sweepStaleCheckpoints(stateDir, NOW)).toBe(0);
    expect(fs.existsSync(path.join(stateDir, 'checkpoints', 'wisdom-x.md'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'checkpoints', 'checkpoint-nosession.json'))).toBe(true);
  });

  it('skips a checkpoints directory that is a symlink', () => {
    const base = tmpDir();
    const stateDir = path.join(base, '.omc', 'state');
    const elsewhere = path.join(base, 'elsewhere');
    write(path.join(elsewhere, 'checkpoint-x.json'), { session_id: 'gone1' }, 5 * DAY);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(stateDir, 'checkpoints'));

    expect(sweepStaleCheckpoints(stateDir, NOW)).toBe(0);
    expect(fs.existsSync(path.join(elsewhere, 'checkpoint-x.json'))).toBe(true);
  });
});
