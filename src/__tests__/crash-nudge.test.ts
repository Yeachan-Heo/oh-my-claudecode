import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordCrash } from '../../scripts/lib/crash-log.cjs';

const SCRIPT_PATH = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const HOUR_MS = 60 * 60 * 1000;

let directory: string;
let home: string;
let project: string;
let logDir: string;

function startSession(crashLog = '1', extra: Record<string, string> = {}): string {
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'nudge-session', cwd: project }),
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_PLUGIN_ROOT: join(directory, 'plugin'),
      OMC_CRASH_LOG_DIR: logDir,
      OMC_CRASH_LOG: crashLog,
      OMC_CRASH_REPO: '',
      ...extra,
    },
  });
  const parsed = stdout.trim() ? JSON.parse(stdout.trim()) as { systemMessage?: string } : {};
  return parsed.systemMessage ?? '';
}

function nudgeLines(message: string): string[] {
  return message.split('\n').filter((line) => line.includes('omc crash list'));
}

function writeIndexNudge(at: string): void {
  writeFileSync(join(logDir, 'crash-index.json'), JSON.stringify({ nudged_at: at }));
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'omc-crash-nudge-'));
  home = join(directory, 'home');
  project = join(directory, 'project');
  logDir = join(directory, 'crash');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, '.omc', 'state'), { recursive: true });
  mkdirSync(join(directory, 'plugin'), { recursive: true });
  recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('session-start crash nudge', () => {
  it('one unreported signature and no earlier nudge gives one line for the user', () => {
    const lines = nudgeLines(startSession());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('1 crash');
  });

  it('a second start within an hour gives no line', () => {
    startSession();
    writeIndexNudge(new Date(Date.now() - HOUR_MS).toISOString());
    expect(nudgeLines(startSession())).toHaveLength(0);
  });

  it('a malformed DSN does not drop the session start output: the nudge line still shows', () => {
    const stdout = startSession('1', { OMC_CRASH_SENTRY_DSN: 'https://%zz@sentry.example/1' });
    expect(nudgeLines(stdout)).toHaveLength(1);
  });

  it('without the switch there is no nudge line and no index is written', () => {
    expect(nudgeLines(startSession(''))).toHaveLength(0);
    expect(existsSync(join(logDir, 'crash-index.json'))).toBe(false);
  });

  it('a start 25 hours after the last nudge gives the line again', () => {
    writeIndexNudge(new Date(Date.now() - 25 * HOUR_MS).toISOString());
    expect(nudgeLines(startSession())).toHaveLength(1);
    const index = JSON.parse(readFileSync(join(logDir, 'crash-index.json'), 'utf8')) as { nudged_at: string };
    expect(Date.now() - Date.parse(index.nudged_at)).toBeLessThan(HOUR_MS);
  });
});
