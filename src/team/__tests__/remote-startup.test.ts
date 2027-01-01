import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { TMUX_SOCKET } from '../remote-host-run.js';
import { deliverRemoteStart, remoteAgentScreen } from '../remote-startup.js';
import type { StartupScreen } from '../tmux-session.js';

const COMMAND = 'Read inbox.md, execute now.';
const PROMPT = '❯ ';
const RESUME_OFFER = 'Resume this conversation?\n❯ 1. Resume\n  2. Start a new conversation\n';
const OTHER_OFFER = 'Resume this conversation?\n  1. Resume\n❯ 2. Start a new conversation\n';
const CORPUS = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pane-frames');
const NO_RESUBMIT = { resubmitAttempts: 0, resubmitBudgetMs: 0 };
/** A bound for waiting on tmux. It only ends a wait that never completes; no expectation depends on its length. */
const WAIT_MS = 30_000;
const TMUX_AGENT = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;

const readFrame = (file: string): string => readFileSync(join(CORPUS, file), 'utf8');

/** Answers each read with the next capture (the last one repeats), and records every action taken on the screen. */
function fakeScreen(captures: string[], provider: 'claude' | 'codex' = 'claude'): { screen: StartupScreen; actions: string[] } {
  const actions: string[] = [];
  let reads = 0;
  const screen: StartupScreen = {
    provider,
    label: 'session=fake',
    read: async () => {
      const captured = captures[Math.min(reads, captures.length - 1)]!;
      reads += 1;
      return { ok: true, captured };
    },
    type: async (text) => {
      actions.push(`type:${text}`);
    },
    key: async (key) => {
      actions.push(`key:${key}`);
    },
  };
  return { screen, actions };
}

/** Runs the start against a screen, and reports its result with the number of times the start was recorded. */
async function start(
  screen: StartupScreen,
  policy: { resubmitAttempts: number; resubmitBudgetMs: number } = NO_RESUBMIT,
  resumeChoice = false,
): Promise<{ result: Awaited<ReturnType<typeof deliverRemoteStart>>; started: number }> {
  let started = 0;
  const result = await deliverRemoteStart({
    screen,
    message: COMMAND,
    resumeChoice,
    policy,
    onStarted: () => {
      started += 1;
    },
  });
  return { result, started };
}

describe('deliverRemoteStart', () => {
  it('types the command once, submits it, and reports the start', async () => {
    const { screen, actions } = fakeScreen([PROMPT]);

    await expect(start(screen)).resolves.toEqual({ result: { ok: true }, started: 1 });
    expect(actions).toEqual([`type:${COMMAND}`, 'key:Enter', 'key:Enter']);
  });

  it('gives no key to the Claude folder trust dialog, and names it', async () => {
    const { screen, actions } = fakeScreen([readFrame('claude/2.1.325/trust.txt')]);

    await expect(start(screen)).resolves.toEqual({
      result: { ok: false, reason: 'claude_directory_consent_required' },
      started: 0,
    });
    expect(actions).toEqual([]);
  });

  it('gives no key to the Bypass Permissions consent, and names it', async () => {
    const { screen, actions } = fakeScreen([readFrame('claude/2.1.328/bypass-permissions.txt')]);

    await expect(start(screen)).resolves.toEqual({
      result: { ok: false, reason: 'claude_bypass_permissions_consent_required' },
      started: 0,
    });
    expect(actions).toEqual([]);
  });

  it('gives no key to the Claude onboarding, and names it', async () => {
    const { screen, actions } = fakeScreen([readFrame('claude/2.1.329/onboarding-theme.txt')]);

    await expect(start(screen)).resolves.toEqual({
      result: { ok: false, reason: 'claude_onboarding_required' },
      started: 0,
    });
    expect(actions).toEqual([]);
  });

  it('gives no key to the Codex folder trust, and names it', async () => {
    const { screen, actions } = fakeScreen([readFrame('codex/0.177.3/trust.txt')], 'codex');

    await expect(start(screen)).resolves.toEqual({
      result: { ok: false, reason: 'codex_workspace_untrusted' },
      started: 0,
    });
    expect(actions).toEqual([]);
  });

  it('answers the fullscreen renderer offer with Not now, then types the command once', async () => {
    const { screen, actions } = fakeScreen([
      readFrame('claude/2.1.328/fullscreen-renderer.txt'),
      readFrame('claude/2.1.328/fullscreen-renderer-not-now-focused.txt'),
      PROMPT,
    ]);

    await expect(start(screen)).resolves.toEqual({ result: { ok: true }, started: 1 });
    expect(actions).toEqual(['key:Down', 'key:Enter', `type:${COMMAND}`, 'key:Enter', 'key:Enter']);
  });

  it('presses Enter again only while the command is still unsent, and never types it twice', async () => {
    const { screen, actions } = fakeScreen([PROMPT, `${PROMPT}${COMMAND}`]);

    await expect(start(screen, { resubmitAttempts: 2, resubmitBudgetMs: 1 })).resolves.toEqual({
      result: { ok: true },
      started: 1,
    });
    expect(actions).toEqual([`type:${COMMAND}`, 'key:Enter', 'key:Enter', 'key:Enter', 'key:Enter']);
  });

  it('stops pressing Enter once the agent is busy with the command', async () => {
    const { screen, actions } = fakeScreen([PROMPT, PROMPT, readFrame('claude/2.1.325/busy-spinner.txt')]);

    await expect(start(screen, { resubmitAttempts: 4, resubmitBudgetMs: 1 })).resolves.toEqual({
      result: { ok: true },
      started: 1,
    });
    expect(actions).toEqual([`type:${COMMAND}`, 'key:Enter', 'key:Enter']);
  });

  it('sends nothing when the screen is gone before the command', async () => {
    const { screen, actions } = fakeScreen([PROMPT]);
    screen.read = async () => ({ ok: false, reason: 'provider_exited' });

    await expect(start(screen)).resolves.toEqual({ result: { ok: false, reason: 'provider_exited' }, started: 0 });
    expect(actions).toEqual([]);
  });

  it('does not keep the process alive while it waits before the next Enter', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const { screen } = fakeScreen([PROMPT, `${PROMPT}${COMMAND}`]);
      const pending = start(screen, { resubmitAttempts: 1, resubmitBudgetMs: 60_000 });

      // The short waits of the startup pass first on the fake clock; the pause before the Enter is the 60 s one.
      let pause: NodeJS.Timeout | undefined;
      while (pause === undefined) {
        await vi.advanceTimersByTimeAsync(10);
        const index = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 60_000);
        if (index >= 0) pause = setTimeoutSpy.mock.results[index]!.value as NodeJS.Timeout;
      }
      expect(pause.hasRef()).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(pending).resolves.toEqual({ result: { ok: true }, started: 1 });
    } finally {
      // Spies first: restoring them while the fake clock is still installed would leave the fake setTimeout in place.
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('answers a Resume offer with one Enter, then types the command', async () => {
    // The second read is the prompt, so the wait ends on the first read after the Enter.
    const { screen, actions } = fakeScreen([RESUME_OFFER, PROMPT]);

    await expect(start(screen, NO_RESUBMIT, true)).resolves.toEqual({ result: { ok: true }, started: 1 });
    expect(actions).toEqual(['key:Enter', `type:${COMMAND}`, 'key:Enter', 'key:Enter']);
  });

  it('sends no key to another option of the Resume offer, and names it', async () => {
    const { screen, actions } = fakeScreen([OTHER_OFFER]);

    await expect(start(screen, NO_RESUBMIT, true)).resolves.toEqual({
      result: { ok: false, reason: 'claude_resume_choice_pending' },
      started: 0,
    });
    expect(actions).toEqual([]);
  });

  it('types nothing when the agent goes away while its screen is not ready', async () => {
    let gone = false;
    const actions: string[] = [];
    const screen: StartupScreen = {
      provider: 'claude',
      label: 'session=fake',
      read: async () => (gone ? { ok: false, reason: 'provider_exited' } : { ok: true, captured: '' }),
      type: async (text) => {
        actions.push(`type:${text}`);
      },
      key: async (key) => {
        actions.push(`key:${key}`);
      },
    };
    setTimeout(() => {
      gone = true;
    }, 20);

    await expect(start(screen)).resolves.toEqual({ result: { ok: false, reason: 'provider_exited' }, started: 0 });
    expect(actions).toEqual([]);
  });
});

describe('remoteAgentScreen without tmux', () => {
  it('reads nothing and types nothing once the agent has ended', async () => {
    const screen = remoteAgentScreen('team-w1-0123456789abcdef', 'claude', () => true);

    await expect(screen.read('test')).resolves.toEqual({ ok: false, reason: 'provider_exited' });
    await expect(screen.type('text')).rejects.toThrow('has ended');
    await expect(screen.key('Enter')).rejects.toThrow('has ended');
  });
});

describe('remoteAgentScreen on tmux', () => {
  const SESSION = 'remote-screen-test';
  let tmuxDir: string;
  let savedTmuxTmpdir: string | undefined;

  /** Runs tmux on the test socket. `-f /dev/null` keeps the config of the user out of the test server. */
  function tmux(...args: string[]): string {
    return execFileSync('tmux', ['-u', '-L', TMUX_SOCKET, '-f', '/dev/null', ...args], { encoding: 'utf8' });
  }

  function endSession(): void {
    try {
      tmux('kill-session', '-t', `=${SESSION}`);
    } catch {
      // No session of this test to end.
    }
  }

  async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  beforeAll(() => {
    // The tmux server of this test has its own socket directory, so it never meets the remote workers of this host.
    tmuxDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-screen-')));
    savedTmuxTmpdir = process.env.TMUX_TMPDIR;
    process.env.TMUX_TMPDIR = tmuxDir;
  });

  afterAll(() => {
    try {
      tmux('kill-server');
    } catch {
      // No server of this test to end.
    }
    if (savedTmuxTmpdir === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = savedTmuxTmpdir;
    rmSync(tmuxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.skipIf(!TMUX_AGENT)('reads the prompt the agent draws, and types into the pane', async () => {
    tmux('new-session', '-d', '-s', SESSION, '-x', '100', '-y', '30', `printf '%s\\n' '${PROMPT}'; exec sleep 600`);
    try {
      const screen = remoteAgentScreen(SESSION, 'claude', () => false);
      await waitFor(async () => {
        const read = await screen.read('test');
        return read.ok && read.captured.includes(PROMPT.trim());
      }, 'the prompt');

      await screen.type('typed by the host');
      await waitFor(async () => {
        const read = await screen.read('test');
        return read.ok && read.captured.includes('typed by the host');
      }, 'the typed text');
    } finally {
      endSession();
    }
  });

  it.skipIf(!TMUX_AGENT)('reports a pane in copy mode, and reports a session that is not there', async () => {
    tmux('new-session', '-d', '-s', SESSION, '-x', '100', '-y', '30', 'exec sleep 600');
    try {
      const screen = remoteAgentScreen(SESSION, 'claude', () => false);
      tmux('copy-mode', '-t', `=${SESSION}:`);
      await expect(screen.read('test')).resolves.toEqual({ ok: false, reason: 'copy_mode' });
    } finally {
      endSession();
    }

    const missing = remoteAgentScreen(SESSION, 'claude', () => false);
    await expect(missing.read('test')).resolves.toEqual({ ok: false, reason: 'copy_mode_unknown' });
  });
});
