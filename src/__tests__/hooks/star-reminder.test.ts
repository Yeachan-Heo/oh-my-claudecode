import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execFileSync, spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { fileURLToPath } from 'url';
import {
  STAR_REMINDER_MESSAGE,
  STAR_REMINDER_RECHECK_MS,
  markStarReminderShown,
  readStarReminderState,
  starReminderNeedsCheck,
  starReminderStatePath,
  starredFromGhResult,
  writeStarReminderState,
} from '../../../scripts/lib/star-reminder.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-18T10:00:00.000Z');

describe('star reminder state (scripts/lib/star-reminder.mjs)', () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'omc-star-reminder-'));
    vi.stubEnv('HOME', sandbox);
    vi.stubEnv('XDG_STATE_HOME', join(sandbox, 'state'));
    vi.stubEnv('OMC_HOME', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('keeps its state file in the global OMC state root', () => {
    if (process.platform !== 'linux') return;
    expect(starReminderStatePath()).toBe(join(sandbox, 'state', 'omc', 'star-reminder.json'));
  });

  it('keeps the state under OMC_HOME when it is set', () => {
    vi.stubEnv('OMC_HOME', join(sandbox, 'omc-home'));
    expect(starReminderStatePath()).toBe(join(sandbox, 'omc-home', 'state', 'star-reminder.json'));
  });

  it('reads defaults when no state file exists', () => {
    expect(readStarReminderState()).toEqual({ checkedAt: null, starred: null, shownAt: null, retryAt: null });
  });

  it('round-trips the state through an atomic write', () => {
    writeStarReminderState({ checkedAt: '2026-12-01T00:00:00.000Z', starred: false, shownAt: null, retryAt: null });
    expect(readStarReminderState()).toEqual({
      checkedAt: '2026-12-01T00:00:00.000Z',
      starred: false,
      shownAt: null,
      retryAt: null,
    });
    expect(existsSync(starReminderStatePath())).toBe(true);
  });

  it('treats a corrupt state file as defaults', () => {
    mkdirSync(join(starReminderStatePath(), '..'), { recursive: true });
    writeFileSync(starReminderStatePath(), '{not json');
    expect(readStarReminderState()).toEqual({ checkedAt: null, starred: null, shownAt: null, retryAt: null });
  });

  it('marks the reminder shown and keeps the other fields', () => {
    writeStarReminderState({ checkedAt: '2026-12-01T00:00:00.000Z', starred: false, shownAt: null, retryAt: null });
    markStarReminderShown(NOW);
    const state = JSON.parse(readFileSync(starReminderStatePath(), 'utf-8'));
    expect(state).toEqual({
      checkedAt: '2026-12-01T00:00:00.000Z',
      starred: false,
      shownAt: new Date(NOW).toISOString(),
      retryAt: null,
    });
  });

  describe('starReminderNeedsCheck', () => {
    it('asks for a check when nothing was checked yet', () => {
      expect(starReminderNeedsCheck({ checkedAt: null, starred: null, shownAt: null, retryAt: null }, NOW)).toBe(true);
    });

    it('asks for a check once the last one is 30 days old', () => {
      const checkedAt = new Date(NOW - STAR_REMINDER_RECHECK_MS).toISOString();
      expect(starReminderNeedsCheck({ checkedAt, starred: false, shownAt: null, retryAt: null }, NOW)).toBe(true);
    });

    it('does not ask for a check within 30 days', () => {
      const checkedAt = new Date(NOW - 29 * DAY_MS).toISOString();
      expect(starReminderNeedsCheck({ checkedAt, starred: false, shownAt: null, retryAt: null }, NOW)).toBe(false);
    });

    it('waits for the retry time after an unknown result, and asks again once it has passed', () => {
      const retryAt = new Date(NOW + DAY_MS).toISOString();
      expect(starReminderNeedsCheck({ checkedAt: null, starred: null, shownAt: null, retryAt }, NOW)).toBe(false);
      expect(starReminderNeedsCheck({ checkedAt: null, starred: null, shownAt: null, retryAt: new Date(NOW - 1).toISOString() }, NOW)).toBe(true);
    });

    it('never asks for a check after the repository was starred', () => {
      expect(starReminderNeedsCheck({ checkedAt: null, starred: true, shownAt: null, retryAt: null }, NOW)).toBe(false);
    });

    it('never asks for a check after the reminder was shown', () => {
      const shownAt = new Date(NOW).toISOString();
      expect(starReminderNeedsCheck({ checkedAt: null, starred: false, shownAt, retryAt: null }, NOW)).toBe(false);
    });
  });

  describe('starredFromGhResult', () => {
    it('reads exit 0 as starred', () => {
      expect(starredFromGhResult({ status: 0, stderr: '' })).toBe(true);
    });

    it('reads exit 1 with HTTP 404 on stderr as not starred', () => {
      expect(starredFromGhResult({ status: 1, stderr: 'gh: Not Found (HTTP 404)\n' })).toBe(false);
    });

    it('reads 404 on stdout only as unknown', () => {
      expect(starredFromGhResult({ status: 1, stderr: '', stdout: 'HTTP 404' })).toBeNull();
    });

    it('reads a missing gh binary as unknown', () => {
      expect(starredFromGhResult({ status: null, error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) })).toBeNull();
    });

    it('reads any other failure as unknown', () => {
      expect(starredFromGhResult({ status: 4, stderr: 'gh auth login required' })).toBeNull();
    });
  });

  it('exposes a message that names the repository', () => {
    expect(STAR_REMINDER_MESSAGE).toContain('https://github.com/Yeachan-Heo/oh-my-claudecode');
  });
});

const SESSION_START = fileURLToPath(new URL('../../../scripts/session-start.mjs', import.meta.url));

function fakeGh(root: string, name: string, body: string): string {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  return bin;
}

describe('star reminder background check (session-start --check-star-reminder)', () => {
  let root: string;
  let stateFile: string;
  let marker: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-star-check-'));
    stateFile = join(root, 'state', 'omc', 'star-reminder.json');
    marker = join(root, 'gh-called');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function runCheck(path: string): void {
    // A minimal environment: no inherited GH_TOKEN, OMC_HOME or XDG overrides.
    execFileSync(process.execPath, [SESSION_START, '--check-star-reminder'], {
      env: { HOME: root, XDG_STATE_HOME: join(root, 'state'), CLAUDE_CONFIG_DIR: join(root, '.claude'), PATH: path },
      stdio: 'ignore',
      timeout: 20_000,
    });
  }

  function readState(): Record<string, unknown> {
    return JSON.parse(readFileSync(stateFile, 'utf-8'));
  }

  function seedState(state: Record<string, unknown>): void {
    mkdirSync(join(root, 'state', 'omc'), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state));
  }

  it('records not starred for exit 1 with HTTP 404 on stderr', () => {
    const bin = fakeGh(root, 'bin-404', 'echo "gh: Not Found (HTTP 404)" >&2\nexit 1');
    runCheck(bin);
    const state = readState();
    expect(state.starred).toBe(false);
    expect(typeof state.checkedAt).toBe('string');
    expect(state.shownAt).toBeNull();
  });

  it('records starred for exit 0', () => {
    const bin = fakeGh(root, 'bin-ok', 'exit 0');
    runCheck(bin);
    expect(readState().starred).toBe(true);
  });

  it('records unknown for HTTP 404 on stdout only', () => {
    const bin = fakeGh(root, 'bin-stdout', 'echo "HTTP 404"\nexit 1');
    runCheck(bin);
    expect(readState().starred).toBeNull();
  });

  it('records unknown when gh is missing, retries in about a day, and does not stamp the 30-day window', () => {
    const empty = join(root, 'empty-path');
    mkdirSync(empty, { recursive: true });
    runCheck(empty);
    const state = readState();
    expect(state.starred).toBeNull();
    expect(state.checkedAt).toBeNull();
    expect(Date.parse(state.retryAt as string) - Date.now()).toBeGreaterThan(DAY_MS - 60_000);
    expect(Date.parse(state.retryAt as string) - Date.now()).toBeLessThanOrEqual(DAY_MS);
  });

  it('does not call gh once the repository is starred', () => {
    seedState({ checkedAt: null, starred: true, shownAt: null });
    // runCheck's PATH has no `touch`, so the stub writes its marker with the shell builtin `:`.
    const bin = fakeGh(root, 'bin-starred', `: > "${marker}"\nexit 0`);
    runCheck(bin);
    expect(existsSync(marker)).toBe(false);
  });

  it('does not call gh once the request was shown', () => {
    seedState({ checkedAt: null, starred: false, shownAt: '2026-12-01T00:00:00.000Z' });
    const bin = fakeGh(root, 'bin-shown', `: > "${marker}"\nexit 0`);
    runCheck(bin);
    expect(existsSync(marker)).toBe(false);
    expect(readState().shownAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('calls gh when the repository is not yet checked, so the markers above are meaningful', () => {
    const bin = fakeGh(root, 'bin-control', `: > "${marker}"\nexit 1`);
    runCheck(bin);
    expect(existsSync(marker)).toBe(true);
  });
});

describe('star reminder line at session start (session-start.mjs)', () => {
  let root: string;
  let project: string;
  let claudeDir: string;
  let stateFile: string;
  let ghDir: string;
  let marker: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-star-start-'));
    project = join(root, 'project');
    claudeDir = join(root, '.claude');
    stateFile = join(root, 'state', 'omc', 'star-reminder.json');
    marker = join(root, 'gh-called');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(claudeDir, '.omc'), { recursive: true });
    // A fresh update-check cache with no update keeps the hook off the network.
    writeFileSync(join(claudeDir, '.omc', 'update-check.json'), JSON.stringify({
      timestamp: Date.now(),
      updateAvailable: false,
      latestVersion: '0.0.0',
      source: 'npm',
    }));
    // Default gh: records each call and exits 0 (starred). Tests that need another answer use their own bin.
    ghDir = fakeGh(root, 'gh-starred', `touch "${marker}"\nexit 0`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function setConfig(config: Record<string, unknown>): void {
    writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify(config));
  }

  function seedState(state: Record<string, unknown>): void {
    mkdirSync(join(root, 'state', 'omc'), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state));
  }

  function readState(): Record<string, unknown> {
    return JSON.parse(readFileSync(stateFile, 'utf-8'));
  }

  function runStart(
    input: Record<string, unknown>,
    options: { pathDirs?: string[]; env?: Record<string, string> } = {},
  ): { out: { systemMessage?: string }; ms: number } {
    const pathDirs = options.pathDirs ?? [ghDir];
    const started = Date.now();
    const stdout = execFileSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: 'star-reminder',
        cwd: project,
        source: 'startup',
        ...input,
      }),
      encoding: 'utf-8',
      env: {
        HOME: root,
        XDG_STATE_HOME: join(root, 'state'),
        CLAUDE_CONFIG_DIR: claudeDir,
        OMC_NOTIFY: '0',
        // The hook spawns a long-lived legacy-cleanup stabilizer unless it is told this is a test.
        NODE_ENV: 'test',
        OMC_TEST_TOOL_FAILURE_STABILIZATION_MS: '0',
        PATH: [...pathDirs, process.env.PATH ?? ''].join(delimiter),
        ...options.env,
      },
      timeout: 30_000,
    });
    return { out: JSON.parse(stdout), ms: Date.now() - started };
  }

  async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the background check');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const LINE = 'https://github.com/Yeachan-Heo/oh-my-claudecode';

  it('shows the request once at startup and not again', () => {
    setConfig({ starReminder: true });
    seedState({ checkedAt: new Date().toISOString(), starred: false, shownAt: null });

    const first = runStart({});
    expect(first.out.systemMessage).toContain(LINE);
    expect(typeof readState().shownAt).toBe('string');

    const second = runStart({});
    expect(second.out.systemMessage ?? '').not.toContain(LINE);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it('does not show the request on compact', () => {
    setConfig({ starReminder: true });
    seedState({ checkedAt: new Date().toISOString(), starred: false, shownAt: null });

    const { out } = runStart({ source: 'compact' });
    expect(out.systemMessage ?? '').not.toContain(LINE);
    expect(readState().shownAt).toBeNull();
  }, 60_000);

  it('does not show the request to a subagent or a team worker', () => {
    setConfig({ starReminder: true });
    seedState({ checkedAt: new Date().toISOString(), starred: false, shownAt: null });

    expect(runStart({ agent_id: 'sub-1' }).out.systemMessage ?? '').not.toContain(LINE);
    expect(runStart({}, { env: { OMC_TEAM_WORKER: 'team/worker-1' } }).out.systemMessage ?? '').not.toContain(LINE);
    expect(readState().shownAt).toBeNull();
  }, 60_000);

  it('stays silent with the switch off or unset, and the stored state stays as it was', () => {
    // A stored state that would show the line with the switch on: the switch alone keeps it hidden.
    seedState({ checkedAt: new Date().toISOString(), starred: false, shownAt: null });
    for (const config of [{ silentAutoUpdate: false }, { starReminder: false }]) {
      setConfig(config);
      const { out } = runStart({});
      expect(out.systemMessage ?? '').not.toContain(LINE);
      expect(readState()).toMatchObject({ starred: false, shownAt: null });
    }
  }, 60_000);

  it('makes no gh call with the switch off, even when the check is due', async () => {
    // No state yet, so the check is due: only the switch keeps gh from running.
    setConfig({ silentAutoUpdate: false });

    const { out } = runStart({});
    expect(out.systemMessage ?? '').not.toContain(LINE);
    // The check runs in a background child: wait for it before asserting that gh was not called.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(stateFile)).toBe(false);
  }, 60_000);

  it('does not show the request to an Agent SDK run', () => {
    setConfig({ starReminder: true });
    seedState({ checkedAt: new Date().toISOString(), starred: false, shownAt: null });

    for (const entrypoint of ['sdk-ts', 'sdk-py']) {
      expect(runStart({}, { env: { CLAUDE_CODE_ENTRYPOINT: entrypoint } }).out.systemMessage ?? '').not.toContain(LINE);
    }
    expect(readState().shownAt).toBeNull();
  }, 60_000);

  it('checks in the background, returns within the hook budget, and then stops asking', async () => {
    setConfig({ starReminder: true });

    const { out, ms } = runStart({});
    expect(out.systemMessage ?? '').not.toContain(LINE);
    expect(ms).toBeLessThan(5_000);

    await waitFor(() => existsSync(stateFile) && readState().starred === true);
    expect(existsSync(marker)).toBe(true);

    rmSync(marker, { force: true });
    runStart({});
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it('keeps the hook within 5 s when gh is missing and records the check as unknown', async () => {
    setConfig({ starReminder: true });
    const empty = join(root, 'no-gh');
    mkdirSync(empty, { recursive: true });

    const { ms } = runStart({}, { env: { PATH: empty } });
    expect(ms).toBeLessThan(5_000);

    await waitFor(() => existsSync(stateFile));
    const state = readState();
    expect(state.starred).toBeNull();
    expect(state.checkedAt).toBeNull();
    expect(typeof state.retryAt).toBe('string');
  }, 60_000);

  it('does not wait for a slow gh: the hook returns before the check ends, and the check lands later', async () => {
    setConfig({ starReminder: true });
    // A gh that outlasts the 5 s hook budget. If the check ran inline, the hook would block for the whole sleep.
    const slow = fakeGh(root, 'gh-slow', 'sleep 8\nexit 0');

    const { out, ms } = runStart({}, { pathDirs: [slow] });
    expect(ms).toBeLessThan(4_000);
    expect(out.systemMessage ?? '').not.toContain(LINE);
    expect(existsSync(stateFile)).toBe(false);

    await waitFor(() => existsSync(stateFile) && readState().starred === true, 30_000);
  }, 60_000);

  it('keeps the request in an output that the text cap shortens, because the cap keeps the tail', () => {
    setConfig({ starReminder: true });
    seedState({ checkedAt: new Date().toISOString(), starred: false, shownAt: null });
    // A 21000-character update notice runs past the 20000-character output cap, which applies only with OMC_CONTEXT_TEXT_SANITIZE=1.
    writeFileSync(join(claudeDir, '.omc', 'update-check.json'), JSON.stringify({
      timestamp: Date.now(),
      updateAvailable: true,
      latestVersion: `99.0.0-${'a'.repeat(21_000)}`,
      source: 'npm',
    }));

    const { out } = runStart({}, { env: { OMC_CONTEXT_TEXT_SANITIZE: '1' } });
    const message = out.systemMessage ?? '';
    expect(message.length).toBeLessThan(20_000);
    expect(message).toContain(LINE);
    expect(typeof readState().shownAt).toBe('string');
  }, 60_000);
});

const CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
const SETUP_JSON = fileURLToPath(new URL('../../../scripts/setup-json.mjs', import.meta.url));

describe('star reminder switch (omc config-star-reminder, setup)', () => {
  let home: string;
  let configFile: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-star-switch-'));
    mkdirSync(join(home, '.claude'), { recursive: true });
    configFile = join(home, '.claude', '.omc-config.json');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function runCli(args: string[]): { status: number | null; stderr: string } {
    const result = spawnSync(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
      cwd: join(SESSION_START, '..', '..'),
      env: { HOME: home, XDG_STATE_HOME: join(home, 'state'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.env.PATH ?? '' },
      encoding: 'utf-8',
      timeout: 120_000,
    });
    return { status: result.status, stderr: result.stderr };
  }

  function readConfig(): Record<string, unknown> {
    return JSON.parse(readFileSync(configFile, 'utf-8'));
  }

  it('turns the request on and keeps keys it does not own', () => {
    writeFileSync(configFile, JSON.stringify({ silentAutoUpdate: false, foreignKey: 'keep' }));

    expect(runCli(['config-star-reminder', 'on']).status).toBe(0);
    expect(readConfig()).toMatchObject({ starReminder: true, silentAutoUpdate: false, foreignKey: 'keep' });

    expect(runCli(['config-star-reminder', 'off']).status).toBe(0);
    expect(readConfig()).toMatchObject({ starReminder: false, foreignKey: 'keep' });
  }, 180_000);

  it('rejects a value other than on or off and leaves the config alone', () => {
    writeFileSync(configFile, JSON.stringify({ silentAutoUpdate: false }));
    const result = runCli(['config-star-reminder', 'maybe']);
    expect(result.status).not.toBe(0);
    expect(readConfig()).toEqual({ silentAutoUpdate: false });
  }, 180_000);

  it('turning the request on clears the last check, so the next session asks GitHub again', () => {
    writeFileSync(configFile, JSON.stringify({ silentAutoUpdate: false }));
    const stateFile = join(home, 'state', 'omc', 'star-reminder.json');
    mkdirSync(join(home, 'state', 'omc'), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ checkedAt: new Date().toISOString(), starred: false, shownAt: null, retryAt: null }));

    expect(runCli(['config-star-reminder', 'on']).status).toBe(0);
    expect(JSON.parse(readFileSync(stateFile, 'utf-8'))).toMatchObject({ checkedAt: null, starred: false });
  }, 180_000);

  it('turns the request on for the setup skill through setup-json', () => {
    writeFileSync(configFile, JSON.stringify({ silentAutoUpdate: false, foreignKey: 'keep' }));
    const temp = join(home, 'config.tmp');
    execFileSync(process.execPath, [SETUP_JSON, 'star', configFile, temp, 'on'], { stdio: 'ignore' });
    writeFileSync(configFile, readFileSync(temp));
    expect(readConfig()).toMatchObject({ starReminder: true, foreignKey: 'keep' });
  });
});
