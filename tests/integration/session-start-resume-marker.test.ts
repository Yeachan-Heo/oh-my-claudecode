import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { copyHookLibDir } from '../../src/__tests__/helpers/hook-lib.js';
import { provisionStandaloneStateLockBridge } from '../../src/installer/index.js';

const SESSION_START = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const fixtures: string[] = [];

// The standalone templates import ./lib/* and read package.json from their own root, so they run from a copy laid out as the installer lays them out.
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'omc-session-resume-template-'));
fixtures.push(TEMPLATE_ROOT);
const TEMPLATE_HOOKS_ROOT = join(TEMPLATE_ROOT, 'hooks');
copyHookLibDir(join(TEMPLATE_HOOKS_ROOT, 'lib'));
cpSync(join(REPO_ROOT, 'templates', 'hooks'), TEMPLATE_HOOKS_ROOT, { recursive: true });
copyFileSync(join(REPO_ROOT, 'package.json'), join(TEMPLATE_ROOT, 'package.json'));
provisionStandaloneStateLockBridge(REPO_ROOT, join(TEMPLATE_HOOKS_ROOT, 'lib', 'state-lock.mjs'));
const TEMPLATE_START = join(TEMPLATE_HOOKS_ROOT, 'session-start.mjs');
const TEMPLATE_END = join(TEMPLATE_HOOKS_ROOT, 'session-end.mjs');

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
