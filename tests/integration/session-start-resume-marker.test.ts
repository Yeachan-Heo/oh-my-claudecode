import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const SESSION_START = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));
const TEMPLATE_START = fileURLToPath(new URL('../../templates/hooks/session-start.mjs', import.meta.url));
const TEMPLATE_END = fileURLToPath(new URL('../../templates/hooks/session-end.mjs', import.meta.url));

const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function project(): { dir: string; home: string } {
  const dir = mkdtempSync(join(tmpdir(), 'omc-session-resume-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  return { dir, home };
}

/** Runs a SessionStart or SessionEnd script the way Claude Code does: the JSON payload on stdin, the project as cwd. */
function runHook(script: string, dir: string, home: string, payload: Record<string, unknown>): void {
  const result = spawnSync(process.execPath, [script], {
    cwd: dir,
    input: JSON.stringify({ cwd: dir, ...payload }),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      XDG_CONFIG_HOME: join(home, '.config'),
      OMC_DISABLE_MULTIREPO: '1',
      OMC_NOTIFY: '0',
      OMC_HOOK_BACKGROUND_CHILD: '1',
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}

function readStart(sessionDir: string): { session_id: string; started_at: string } {
  return JSON.parse(readFileSync(join(sessionDir, 'last-start.json'), 'utf8'));
}

describe('last-start.json survives the removal of session-started.json', () => {
  it('a resumed session keeps its last start when another session starts in the same project', async () => {
    const { dir, home } = project();
    const sessionDir = join(dir, '.omc', 'state', 'sessions', 'sess-a');
    runHook(SESSION_START, dir, home, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-a' });
    const firstStart = readStart(sessionDir).started_at;

    // The first end of A leaves its manifest in sessions/ and removes the marker.
    mkdirSync(join(dir, '.omc', 'sessions'), { recursive: true });
    writeFileSync(join(dir, '.omc', 'sessions', 'sess-a.json'), '{}');
    rmSync(join(sessionDir, 'session-started.json'), { force: true });

    await new Promise((resolve) => setTimeout(resolve, 5));
    runHook(SESSION_START, dir, home, { hook_event_name: 'SessionStart', source: 'resume', session_id: 'sess-a' });
    const resumed = readStart(sessionDir);
    expect(Date.parse(resumed.started_at)).toBeGreaterThan(Date.parse(firstStart));

    runHook(SESSION_START, dir, home, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-b' });
    expect(readStart(sessionDir)).toEqual(resumed);
  });

  it('standalone templates, start then end in production order, keep last-start.json', () => {
    const { dir, home } = project();
    const sessionDir = join(dir, '.omc', 'state', 'sessions', 'sess-t');
    runHook(TEMPLATE_START, dir, home, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-t' });
    expect(existsSync(join(sessionDir, 'session-started.json'))).toBe(true);
    const started = readStart(sessionDir);

    runHook(TEMPLATE_END, dir, home, { hook_event_name: 'SessionEnd', reason: 'other', session_id: 'sess-t' });
    expect(existsSync(join(sessionDir, 'session-started.json'))).toBe(false);
    expect(readStart(sessionDir)).toEqual(started);
  });
});
