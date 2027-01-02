import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import type { TmuxServerIdentity } from '../types.js';

const fixtureProcessStartIdentity = currentStrictProcessStartIdentity();
const supportsStrictTmuxFixture = fixtureProcessStartIdentity !== null
  && (process.platform === 'darwin' || process.platform === 'linux');
const fixtureTmuxServerIdentity: TmuxServerIdentity | undefined = supportsStrictTmuxFixture
  ? {
      socket_path: '/tmp/omc-tmux-session-spawn.sock',
      server_pid: process.pid,
      process_started_at: fixtureProcessStartIdentity!,
    }
  : undefined;

function strictTmuxIdentity(): TmuxServerIdentity {
  if (!fixtureTmuxServerIdentity) throw new Error('strict tmux fixture unsupported on this platform');
  return fixtureTmuxServerIdentity;
}

function guardedShellWords(command: string): string[] {
  return [...command.matchAll(/'((?:[^']|'"'"')*)'/g)].map(match =>
    match[1]!.replace(/'"'"'/g, "'"));
}

/** The visible screen of a Claude input field that holds `field`, with `history` above it. */
function promptScreen(field: string, history: string): string {
  const rule = '─'.repeat(40);
  return `${history === '' ? '' : `${history}\n`}${rule}\n❯ ${field}\n${rule}\n`;
}

function isTmuxCommand(args: readonly string[], command: string): boolean {
  return args[0] === command || (args[0] === '-S' && args[2] === command);
}

const strictTmuxIt = supportsStrictTmuxFixture ? it : it.skip;

const mockedCalls = vi.hoisted(() => ({
  tmuxArgs: [] as string[][],
  cmuxArgs: [] as string[][],
  cmuxOptions: [] as Array<{ command: string; options: unknown }>,
  paneCapture: '',
  paneStatus: '0 zsh\n',
  echoOnLiteralSend: true,
  wrapLiteralCapture: false,
  insertWrapSpaces: false,
  enterSubmitsCommand: true,
  submitClearsAfterCaptures: 0,
  delayedSubmitCapturesRemaining: null as number | null,
  paneStatusAfterEnter: null as string | null,
  delayedSubmitReplacement: '',
  cmuxCaptures: [] as Array<string | Error>,
  cmuxFailOnce: [] as string[],
  cmuxFailures: [] as Array<{ command: string; message: string }>,
  /** Shows the pane as a Claude input field that holds `paneCapture`, with `fieldHistory` above it. */
  promptFrame: false,
  fieldHistory: '',
  /** Enter moves the field text into `fieldHistory`, as the agent shows a sent message above its field. */
  keepsSubmittedLine: false,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
  const execFileMock = vi.fn((_cmd: string, args: string[], cb: ExecFileCallback) => {
    mockedCalls.cmuxArgs.push(args);
    const command = args[0] ?? '';
    const failureIndex = mockedCalls.cmuxFailures.findIndex(failure => failure.command === command);
    if (failureIndex >= 0) {
      const [failure] = mockedCalls.cmuxFailures.splice(failureIndex, 1);
      const error = new Error(failure?.message ?? `cmux ${command} failed`);
      cb(error, '', failure?.message ?? `cmux ${command} failed`);
      return {} as never;
    }
    const failIndex = mockedCalls.cmuxFailOnce.indexOf(command);
    if (failIndex >= 0) {
      mockedCalls.cmuxFailOnce.splice(failIndex, 1);
      cb(new Error(`cmux ${command} failed`), '', `cmux ${command} failed`);
      return {} as never;
    }
    cb(null, '', '');
    return {} as never;
  });
  const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  (execFileMock as unknown as Record<symbol, unknown>)[promisifyCustom] = async (_cmd: string, args: string[], options?: unknown) => {
    mockedCalls.cmuxArgs.push(args);
    const command = args[0] ?? '';
    mockedCalls.cmuxOptions.push({ command, options });
    const failureIndex = mockedCalls.cmuxFailures.findIndex(failure => failure.command === command);
    if (failureIndex >= 0) {
      const [failure] = mockedCalls.cmuxFailures.splice(failureIndex, 1);
      throw new Error(failure?.message ?? `cmux ${command} failed`);
    }
    const failIndex = mockedCalls.cmuxFailOnce.indexOf(command);
    if (failIndex >= 0) {
      mockedCalls.cmuxFailOnce.splice(failIndex, 1);
      throw new Error(`cmux ${command} failed`);
    }
    if (command === 'read-screen' || command === 'capture-pane') {
      const capture = mockedCalls.cmuxCaptures.shift() ?? '';
      if (capture instanceof Error) throw capture;
      return { stdout: capture, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  return {
    ...actual,
    execFile: execFileMock,
  };
});

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExec: vi.fn((args: string[]) => {
      mockedCalls.tmuxArgs.push(args);
      return '';
    }),
    tmuxExecAsync: vi.fn(async (args: string[]) => {
      mockedCalls.tmuxArgs.push(args);
      const commandIndex = args[0] === '-S' ? 2 : 0;
      const command = args[commandIndex];
      if (command === 'capture-pane') {
        if (commandIndex === 2) mockedCalls.tmuxArgs.push(args.slice(commandIndex));
        if (mockedCalls.delayedSubmitCapturesRemaining !== null) {
          if (mockedCalls.delayedSubmitCapturesRemaining <= 0) {
            mockedCalls.paneCapture = mockedCalls.delayedSubmitReplacement;
            mockedCalls.delayedSubmitCapturesRemaining = null;
            mockedCalls.delayedSubmitReplacement = '';
          } else {
            mockedCalls.delayedSubmitCapturesRemaining -= 1;
          }
        }
        const screen = mockedCalls.promptFrame
          ? promptScreen(mockedCalls.paneCapture, mockedCalls.fieldHistory)
          : mockedCalls.paneCapture;
        const stdout = args.includes('-J')
          ? screen.replace(/\n/g, mockedCalls.insertWrapSpaces ? ' ' : '')
          : screen;
        return { stdout, stderr: '' };
      }
      if (command === 'send-keys' && args.includes('-l') && mockedCalls.echoOnLiteralSend) {
        const literal = args[args.length - 1] ?? '';
        mockedCalls.paneCapture = mockedCalls.wrapLiteralCapture
          ? `${literal.slice(0, 80)}\n${literal.slice(80)}`
          : literal;
      }
      if (command === 'send-keys' && args.at(-1) === 'Enter' && mockedCalls.enterSubmitsCommand) {
        if (mockedCalls.keepsSubmittedLine) mockedCalls.fieldHistory = mockedCalls.paneCapture;
        const replacement = mockedCalls.paneCapture.includes('cursor-agent')
          ? 'cursor-agent ready\n'
          : '';
        if (mockedCalls.submitClearsAfterCaptures > 0) {
          mockedCalls.delayedSubmitCapturesRemaining = mockedCalls.submitClearsAfterCaptures;
          mockedCalls.delayedSubmitReplacement = replacement;
        } else {
          mockedCalls.paneCapture = replacement;
        }
      }
      if (command === 'send-keys' && args.at(-1) === 'Enter' && mockedCalls.paneStatusAfterEnter !== null) {
        mockedCalls.paneStatus = mockedCalls.paneStatusAfterEnter;
      }
      return { stdout: '', stderr: '' };
    }),
    tmuxCmdAsync: vi.fn(async (args: string[]) => {
      mockedCalls.tmuxArgs.push(args);
      const commandIndex = args[0] === '-S' ? 2 : 0;
      const command = args[commandIndex];
      if (command === 'display-message' && args.includes('#{pid}')) {
        return { stdout: `${process.pid}\n`, stderr: '' };
      }
      if (command === 'display-message' && args.includes('#{pane_dead} #{pane_current_command}')) {
        return { stdout: mockedCalls.paneStatus, stderr: '' };
      }
      if (command === 'if-shell') {
        const success = args[commandIndex + 2] ?? '';
        const words = guardedShellWords(success);
        const nativeCommand = words[0];
        const syntheticArgs = words.slice(0, words.indexOf('display-message'));
        if (nativeCommand === 'send-keys') {
          mockedCalls.tmuxArgs.push(syntheticArgs);
          if (syntheticArgs.includes('-l') && mockedCalls.echoOnLiteralSend) {
            // The guarded literal send is `send-keys -l -- text`: in the prompt frame the text is the last argument.
            const literal = mockedCalls.promptFrame
              ? (syntheticArgs.at(-1) ?? '')
              : (syntheticArgs[syntheticArgs.indexOf('-l') + 1] ?? '');
            mockedCalls.paneCapture = mockedCalls.wrapLiteralCapture
              ? `${literal.slice(0, 80)}\n${literal.slice(80)}`
              : literal;
          }
          if (syntheticArgs.at(-1) === 'Enter' && mockedCalls.enterSubmitsCommand) {
            if (mockedCalls.keepsSubmittedLine) mockedCalls.fieldHistory = mockedCalls.paneCapture;
            const replacement = mockedCalls.paneCapture.includes('cursor-agent')
              ? 'cursor-agent ready\n'
              : '';
            if (mockedCalls.submitClearsAfterCaptures > 0) {
              mockedCalls.delayedSubmitCapturesRemaining = mockedCalls.submitClearsAfterCaptures;
              mockedCalls.delayedSubmitReplacement = replacement;
            } else {
              mockedCalls.paneCapture = replacement;
            }
          }
          if (syntheticArgs.at(-1) === 'Enter' && mockedCalls.paneStatusAfterEnter !== null) {
            mockedCalls.paneStatus = mockedCalls.paneStatusAfterEnter;
          }
        }
        const marker = success.match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
        return { stdout: marker ? `${marker}\n` : '', stderr: '' };
      }
      if (command === 'capture-pane' && mockedCalls.promptFrame) {
        return { stdout: promptScreen(mockedCalls.paneCapture, mockedCalls.fieldHistory), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }),
  };
});

import { sendTeamPaneKey, sendToWorker, spawnWorkerInPane } from '../tmux-session.js';

describe('spawnWorkerInPane', () => {
  beforeEach(() => {
    vi.useRealTimers();
    mockedCalls.tmuxArgs = [];
    mockedCalls.cmuxArgs = [];
    mockedCalls.cmuxCaptures = [];
    mockedCalls.paneCapture = '';
    mockedCalls.paneStatus = '0 zsh\n';
    mockedCalls.echoOnLiteralSend = true;
    mockedCalls.wrapLiteralCapture = false;
    mockedCalls.insertWrapSpaces = false;
    mockedCalls.cmuxFailOnce = [];
    mockedCalls.cmuxFailures = [];
    vi.unstubAllEnvs();
    mockedCalls.enterSubmitsCommand = true;
    mockedCalls.submitClearsAfterCaptures = 0;
    mockedCalls.delayedSubmitCapturesRemaining = null;
    mockedCalls.delayedSubmitReplacement = '';
    mockedCalls.paneStatusAfterEnter = null;
  });

  strictTmuxIt('uses argv-style launch with literal tmux send-keys', async () => {
    await spawnWorkerInPane('session:0', '%2', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      tmuxServerIdentity: strictTmuxIdentity(),
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
      },
      launchBinary: 'codex',
      launchArgs: ['--full-auto', '--model', 'gpt-5;touch /tmp/pwn'],
      cwd: '/tmp',
    });

    const literalSend = mockedCalls.tmuxArgs.find(
      (args) => isTmuxCommand(args, 'send-keys') && args.includes('-l')
    );
    expect(literalSend).toBeDefined();
    const launchLine = literalSend?.[literalSend.length - 1] ?? '';
    expect(launchLine).toContain('exec "$@"');
    expect(launchLine).toContain("'--'");
    expect(launchLine).toContain("'gpt-5;touch /tmp/pwn'");
    expect(launchLine).not.toContain('exec codex --full-auto');
    const guardedSend = mockedCalls.tmuxArgs.find(
      (args) => args[0] === '-S' && args[2] === 'if-shell' && args[4]?.includes("'send-keys'"),
    );
    expect(guardedSend).toBeDefined();
    expect(mockedCalls.tmuxArgs).toContainEqual([
      '-S', strictTmuxIdentity().socket_path, 'display-message', '-p', '#{pid}',
    ]);
  });

  it('sends cmux worker command text to the target surface and submits with send-key-surface', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');

    await spawnWorkerInPane('cmux:workspace-1', 'cmux-worker-1', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
      },
      launchBinary: 'codex',
      launchArgs: ['--full-auto'],
      cwd: '/tmp',
    });

    expect(mockedCalls.tmuxArgs.some((args) => args[0] === 'send-keys')).toBe(false);
    expect(mockedCalls.cmuxArgs).toHaveLength(2);
    expect(mockedCalls.cmuxArgs[0]).toEqual(expect.arrayContaining(['send-surface', '--surface', 'cmux-worker-1']));
    expect(mockedCalls.cmuxArgs[0]?.[0]).toBe('send-surface');
    expect(mockedCalls.cmuxArgs[0]?.at(-1)).toContain('exec "$@"');
    expect(mockedCalls.cmuxArgs[1]).toEqual(['send-key-surface', '--surface', 'cmux-worker-1', 'enter']);
  });

  it('uses cmux send-key-surface semantics for Enter and control keys', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');

    await sendTeamPaneKey('cmux-worker-1', 'Enter');
    await sendTeamPaneKey('cmux-worker-1', 'Tab');
    await sendTeamPaneKey('cmux-worker-1', 'C-m');
    await sendTeamPaneKey('cmux-worker-1', 'C-u');

    expect(mockedCalls.tmuxArgs.some((args) => args[0] === 'send-keys')).toBe(false);
    expect(mockedCalls.cmuxArgs).toEqual([
      ['send-key-surface', '--surface', 'cmux-worker-1', 'enter'],
      ['send-key-surface', '--surface', 'cmux-worker-1', 'tab'],
      ['send-key-surface', '--surface', 'cmux-worker-1', 'enter'],
      ['send-key-surface', '--surface', 'cmux-worker-1', 'ctrl+u'],
    ]);
  });

  it('falls back to legacy cmux surface commands when current dialect is unavailable', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    mockedCalls.cmuxFailures = [
      { command: 'send-surface', message: 'error: unrecognized subcommand send-surface' },
      { command: 'send-key-surface', message: 'error: unrecognized subcommand send-key-surface' },
    ];

    await spawnWorkerInPane('cmux:workspace-1', 'cmux-worker-1', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
      },
      launchBinary: 'codex',
      launchArgs: ['--full-auto'],
      cwd: '/tmp',
    });

    expect(mockedCalls.cmuxArgs[0]?.[0]).toBe('send-surface');
    expect(mockedCalls.cmuxArgs[1]?.[0]).toBe('send');
    expect(mockedCalls.cmuxArgs[2]?.[0]).toBe('send-key-surface');
    expect(mockedCalls.cmuxArgs[3]).toEqual(['send-key', '--surface', 'cmux-worker-1', 'enter']);
  });

  it('falls back for clap-style cmux surface option dialect errors', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    mockedCalls.cmuxFailures = [
      { command: 'send-surface', message: "error: Found argument '--surface' which wasn't expected" },
    ];

    await spawnWorkerInPane('cmux:workspace-1', 'cmux-worker-1', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
      },
      launchBinary: 'codex',
      launchArgs: ['--full-auto'],
      cwd: '/tmp',
    });

    expect(mockedCalls.cmuxArgs[0]?.[0]).toBe('send-surface');
    expect(mockedCalls.cmuxArgs[1]?.[0]).toBe('send');
    expect(mockedCalls.cmuxArgs[2]?.[0]).toBe('send-key-surface');
  });

  it('does not replay cmux worker command text after a non-dialect send failure', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    const secret = 'SECRET_TOKEN_SHOULD_NOT_LEAK';
    mockedCalls.cmuxFailures = [
      { command: 'send-surface', message: `cmux transport timed out after partial write --api-key ${secret}` },
    ];

    await expect(async () => {
      try {
        await spawnWorkerInPane('cmux:workspace-1', 'cmux-worker-1', {
          teamName: 'safe-team',
          workerName: 'worker-1',
          envVars: {
            OMC_TEAM_NAME: 'safe-team',
            OMC_TEAM_WORKER: 'safe-team/worker-1',
            SECRET_ENV: secret,
          },
          launchBinary: 'codex',
          launchArgs: ['--full-auto', '--api-key', secret],
          cwd: '/tmp',
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        expect(message).toContain('cmux command failed for current form: current=send-surface');
        expect(message).toContain('cmux transport timed out after partial write');
        expect(message).not.toContain(secret);
        expect(message).not.toContain('SECRET_ENV');
        expect(message).not.toContain('--api-key');
        throw error;
      }
    }).rejects.toThrow(/cmux command failed for current form/);

    expect(mockedCalls.cmuxArgs).toHaveLength(1);
    expect(mockedCalls.cmuxArgs[0]?.[0]).toBe('send-surface');
    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send')).toBe(false);
    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-key-surface')).toBe(false);
  });

  it('redacts cmux command payloads when current and legacy dialects both fail', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    const secret = 'SECRET_TOKEN_SHOULD_NOT_LEAK';
    mockedCalls.cmuxFailures = [
      { command: 'send-surface', message: `error: unrecognized subcommand send-surface ${secret}` },
      { command: 'send', message: `legacy rejected command containing ${secret}` },
    ];

    await expect(async () => {
      try {
        await spawnWorkerInPane('cmux:workspace-1', 'cmux-worker-1', {
          teamName: 'safe-team',
          workerName: 'worker-1',
          envVars: {
            OMC_TEAM_NAME: 'safe-team',
            OMC_TEAM_WORKER: 'safe-team/worker-1',
            SECRET_ENV: secret,
          },
          launchBinary: 'codex',
          launchArgs: ['--full-auto', '--api-key', secret],
          cwd: '/tmp',
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        expect(message).toContain('cmux command failed for both current and legacy forms');
        expect(message).not.toContain(secret);
        expect(message).not.toContain('SECRET_ENV');
        expect(message).not.toContain('--api-key');
        expect(message).toContain('current=send-surface');
        expect(message).toContain('legacy=send');
        throw error;
      }
    }).rejects.toThrow(/cmux command failed for both current and legacy forms/);
  });

  strictTmuxIt('fails before Enter when tmux does not echo the delivered start command', async () => {
    mockedCalls.paneCapture = '';
    mockedCalls.echoOnLiteralSend = false;
    await expect(
      spawnWorkerInPane('session:0', '%2', {
        teamName: 'safe-team',
        workerName: 'worker-1',
        tmuxServerIdentity: strictTmuxIdentity(),
        envVars: {
          OMC_TEAM_NAME: 'safe-team',
          OMC_TEAM_WORKER: 'safe-team/worker-1',
        },
        launchBinary: 'codex',
        launchArgs: ['--full-auto'],
        cwd: '/tmp',
      })
    ).rejects.toThrow(/worker_start_delivery_unverified:worker-1:%2:/);

    const enterSend = mockedCalls.tmuxArgs.find((args) => args[0] === 'send-keys' && args.at(-1) === 'Enter');
    expect(enterSend).toBeUndefined();
  });

  strictTmuxIt('verifies wrapped worker start commands with joined tmux capture before Enter', async () => {
    mockedCalls.wrapLiteralCapture = true;

    await spawnWorkerInPane('session:0', '%2', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      tmuxServerIdentity: strictTmuxIdentity(),
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
        OMC_TEAM_LONG_VALUE: 'x'.repeat(160),
      },
      launchBinary: 'codex',
      launchArgs: ['--full-auto', '--model', 'gpt-5.5', '--reasoning-effort', 'high'],
      cwd: '/tmp',
    });

    expect(mockedCalls.tmuxArgs).toContainEqual(['capture-pane', '-J', '-t', '%2', '-p', '-S', '-80']);
    const enterSend = mockedCalls.tmuxArgs.find((args) => args[0] === 'send-keys' && args.at(-1) === 'Enter');
    expect(enterSend).toBeDefined();
  });

  strictTmuxIt('tolerates psmux capture-pane join spaces inserted at wrap boundaries before Enter', async () => {
    mockedCalls.wrapLiteralCapture = true;
    mockedCalls.insertWrapSpaces = true;

    await spawnWorkerInPane('session:0', '%2', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      tmuxServerIdentity: strictTmuxIdentity(),
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
        OMC_TEAM_LONG_VALUE: 'x'.repeat(160),
      },
      launchBinary: 'codex',
      launchArgs: ['--full-auto', '--model', 'gpt-5.5', '--reasoning-effort', 'high'],
      cwd: '/tmp',
    });

    expect(mockedCalls.tmuxArgs).toContainEqual(['capture-pane', '-J', '-t', '%2', '-p', '-S', '-80']);
    const enterSend = mockedCalls.tmuxArgs.find((args) => args[0] === 'send-keys' && args.at(-1) === 'Enter');
    expect(enterSend).toBeDefined();
  });

  strictTmuxIt('verifies a single Cursor worker start command submits after Enter', async () => {
    await spawnWorkerInPane('session:0', '%2', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      tmuxServerIdentity: strictTmuxIdentity(),
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
      },
      launchBinary: 'cursor-agent',
      cwd: '/tmp',
    });

    const enterSend = mockedCalls.tmuxArgs.find((args) => args[0] === 'send-keys' && args.at(-1) === 'Enter');
    expect(enterSend).toBeDefined();
    expect(mockedCalls.paneCapture).toBe('cursor-agent ready\n');
  });

  strictTmuxIt('waits for slow tmux alt-screen repaint before treating worker start submit as failed', async () => {
    vi.useFakeTimers();
    mockedCalls.submitClearsAfterCaptures = 6;

    const start = spawnWorkerInPane('session:0', '%2', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      tmuxServerIdentity: strictTmuxIdentity(),
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
      },
      launchBinary: 'claude',
      launchArgs: ['--dangerously-skip-permissions'],
      cwd: '/tmp',
    });
    void start.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(start).resolves.toBeUndefined();

    const submitVerificationCaptures = mockedCalls.tmuxArgs.filter(
      (args) => args[0] === 'capture-pane' && args.includes('-J'),
    );
    expect(submitVerificationCaptures.length).toBeGreaterThan(5);
    vi.useRealTimers();
  });

  strictTmuxIt('accepts inline TUI worker submission when process leaves the ready shell but command remains in scrollback', async () => {
    mockedCalls.enterSubmitsCommand = false;
    mockedCalls.paneStatusAfterEnter = '0 codex\n';

    await expect(spawnWorkerInPane('session:0', '%2', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      tmuxServerIdentity: strictTmuxIdentity(),
      envVars: {
        OMC_TEAM_NAME: 'safe-team',
        OMC_TEAM_WORKER: 'safe-team/worker-1',
      },
      launchBinary: 'codex',
      launchArgs: ['--full-auto'],
      cwd: '/tmp',
    })).resolves.toBeUndefined();
  });

  strictTmuxIt('does not accept inline TUI worker submission when the pane is dead', async () => {
    mockedCalls.enterSubmitsCommand = false;
    mockedCalls.paneStatusAfterEnter = '1 codex\n';
    vi.stubEnv('OMC_TEAM_START_SUBMIT_TIMEOUT_MS', '200');

    await expect(
      spawnWorkerInPane('session:0', '%2', {
        teamName: 'safe-team',
        workerName: 'worker-1',
        tmuxServerIdentity: strictTmuxIdentity(),
        envVars: {
          OMC_TEAM_NAME: 'safe-team',
          OMC_TEAM_WORKER: 'safe-team/worker-1',
        },
        launchBinary: 'codex',
        launchArgs: ['--full-auto'],
        cwd: '/tmp',
      })
    ).rejects.toThrow(/worker_start_submit_unverified:worker-1:%2:/);
  });

  strictTmuxIt('fails loudly when a single Cursor worker start command remains unsubmitted after Enter', async () => {
    mockedCalls.enterSubmitsCommand = false;
    vi.stubEnv('OMC_TEAM_START_SUBMIT_TIMEOUT_MS', '200');

    await expect(
      spawnWorkerInPane('session:0', '%2', {
        teamName: 'safe-team',
        workerName: 'worker-1',
        tmuxServerIdentity: strictTmuxIdentity(),
        envVars: {
          OMC_TEAM_NAME: 'safe-team',
          OMC_TEAM_WORKER: 'safe-team/worker-1',
        },
        launchBinary: 'cursor-agent',
        cwd: '/tmp',
      })
    ).rejects.toThrow(/worker_start_submit_unverified:worker-1:%2:/);
  });

  strictTmuxIt('fails before send-keys when the target pane shell never becomes ready', async () => {
    mockedCalls.paneStatus = '1 zsh\n';
    await expect(
      spawnWorkerInPane('session:0', '%2', {
        teamName: 'safe-team',
        workerName: 'worker-1',
        tmuxServerIdentity: strictTmuxIdentity(),
        envVars: {
          OMC_TEAM_NAME: 'safe-team',
          OMC_TEAM_WORKER: 'safe-team/worker-1',
        },
        launchBinary: 'codex',
        launchArgs: ['--full-auto'],
        cwd: '/tmp',
      })
    ).rejects.toThrow(/worker_start_shell_not_ready:worker-1:%2:/);

    expect(mockedCalls.tmuxArgs.some((args) => args[0] === 'send-keys' && args.includes('-l'))).toBe(false);
  });

  strictTmuxIt('rejects invalid team names before command construction', async () => {
    await expect(
      spawnWorkerInPane('session:0', '%2', {
        teamName: 'Bad-Team',
        workerName: 'worker-1',
        tmuxServerIdentity: fixtureTmuxServerIdentity,
        envVars: { OMC_TEAM_NAME: 'Bad-Team' },
        launchBinary: 'codex',
        launchArgs: ['--full-auto'],
        cwd: '/tmp',
      })
    ).rejects.toThrow('Invalid team name');
  });

  strictTmuxIt('rejects invalid environment keys', async () => {
    await expect(
      spawnWorkerInPane('session:0', '%2', {
        teamName: 'safe-team',
        workerName: 'worker-1',
        tmuxServerIdentity: fixtureTmuxServerIdentity,
        envVars: { 'BAD-KEY': 'x' },
        launchBinary: 'codex',
        cwd: '/tmp',
      })
    ).rejects.toThrow('Invalid environment key');
  });

  strictTmuxIt('rejects unsafe launchBinary values', async () => {
    await expect(
      spawnWorkerInPane('session:0', '%2', {
        teamName: 'safe-team',
        workerName: 'worker-1',
        tmuxServerIdentity: fixtureTmuxServerIdentity,
        envVars: { OMC_TEAM_NAME: 'safe-team' },
        launchBinary: 'codex;touch /tmp/pwn',
        cwd: '/tmp',
      })
    ).rejects.toThrow('Invalid launchBinary');
  });

  it.runIf(!supportsStrictTmuxFixture)('rejects unsupported native tmux launch without mutating the pane', async () => {
    await expect(spawnWorkerInPane('session:0', '%2', {
      teamName: 'safe-team',
      workerName: 'worker-1',
      envVars: { OMC_TEAM_NAME: 'safe-team' },
      launchBinary: 'codex',
      cwd: '/tmp',
    })).rejects.toThrow('worker_start_tmux_server_identity_missing');
    expect(mockedCalls.tmuxArgs).toEqual([]);
  });
});

describe('sendToWorker cmux trust guards', () => {
  beforeEach(() => {
    mockedCalls.tmuxArgs = [];
    mockedCalls.cmuxArgs = [];
    mockedCalls.cmuxOptions = [];
    mockedCalls.cmuxCaptures = [];
    mockedCalls.cmuxFailOnce = [];
    mockedCalls.cmuxFailures = [];
    vi.unstubAllEnvs();
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
  });

  it('bounds the cmux pane capture so a hung read-screen is killed', async () => {
    mockedCalls.cmuxCaptures = [''];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', 'Read inbox.md, execute now.'))
      .resolves.toBe(false);

    const captures = mockedCalls.cmuxOptions.filter(call => call.command === 'read-screen');
    expect(captures.length).toBeGreaterThan(0);
    for (const capture of captures) {
      expect(capture.options).toEqual(expect.objectContaining({ timeout: 5_000, killSignal: 'SIGKILL' }));
    }
  });

  it('fails closed when the cmux pane capture throws', async () => {
    mockedCalls.cmuxFailures = [{ command: 'read-screen', message: 'screen capture unavailable' }];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', 'Read inbox.md, execute now.'))
      .resolves.toBe(false);

    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-surface' || args[0] === 'send')).toBe(false);
    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-key-surface' || args[0] === 'send-key')).toBe(false);
  });

  it('fails closed when the cmux pane capture is empty', async () => {
    mockedCalls.cmuxCaptures = [''];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', 'Read inbox.md, execute now.'))
      .resolves.toBe(false);

    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-surface' || args[0] === 'send')).toBe(false);
    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-key-surface' || args[0] === 'send-key')).toBe(false);
  });

  it('does not type into a generic choice dialog on cmux', async () => {
    mockedCalls.cmuxCaptures = ['Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n'];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', 'Read inbox.md, execute now.'))
      .resolves.toBe(false);

    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-surface' || args[0] === 'send')).toBe(false);
    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-key-surface' || args[0] === 'send-key')).toBe(false);
  });

  it.each([
    ['Do you trust the files in this folder?', 'Yes, proceed'],
    ['Quick safety check: Is this a project you created or one you trust?', 'Yes, I trust this folder'],
  ] as const)('does not type into a Claude directory trust dialog on cmux (%s)', async (question, affirmativeChoice) => {
    mockedCalls.cmuxCaptures = [`${question}\n❯ No, exit\n  ${affirmativeChoice}\n`];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', 'Read inbox.md, execute now.'))
      .resolves.toBe(false);

    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-surface' || args[0] === 'send')).toBe(false);
    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-key-surface' || args[0] === 'send-key')).toBe(false);
  });

  it('does not press Enter if a Codex trust selector appears after cmux text injection', async () => {
    const message = 'Read inbox.md, execute now.';
    const trustSelector = [
      'Folder access', 'D:\\test\\repo',
      'Trust this folder? Codex can read, edit, and',
      'run files here, subject to your permission',
      'settings. Folder settings can run code',
      'automatically, even without a model request.',
      '› 1. Trust and continue', '  2. Quit',
    ].join('\n');
    mockedCalls.cmuxCaptures = ['› ready\n', trustSelector];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', message)).resolves.toBe(false);

    expect(mockedCalls.cmuxArgs.filter(args => args[0] === 'send-surface'))
      .toEqual([['send-surface', '--surface', 'surface-worker-1', message]]);
    expect(mockedCalls.cmuxArgs.some(args => args[0] === 'send-key-surface' || args[0] === 'send-key')).toBe(false);
  });

  it('does not send the next cmux submit key if trust appears between Enter keys', async () => {
    const message = 'Read inbox.md, execute now.';
    const trustSelector = [
      'Folder access', 'D:\\test\\repo',
      'Trust this folder? Codex can read, edit, and',
      'run files here, subject to your permission',
      'settings. Folder settings can run code',
      'automatically, even without a model request.',
      '› 1. Trust and continue', '  2. Quit',
    ].join('\n');
    mockedCalls.cmuxCaptures = ['› ready\n', '› ready\n', '› ready\n', trustSelector];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', message)).resolves.toBe(false);

    const submitKeys = mockedCalls.cmuxArgs
      .filter(args => args[0] === 'send-key-surface' || args[0] === 'send-key')
      .map(args => args.at(-1));
    expect(submitKeys).toEqual(['enter']);
  });

  it('does not treat an empty cmux post-submit capture as successful delivery', async () => {
    const message = 'Read inbox.md, execute now.';
    mockedCalls.cmuxCaptures = ['› ready\n', '› ready\n', '› ready\n', '› ready\n', ''];

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', message)).resolves.toBe(false);

    const submitKeys = mockedCalls.cmuxArgs
      .filter(args => args[0] === 'send-key-surface' || args[0] === 'send-key')
      .map(args => args.at(-1));
    expect(submitKeys).toEqual(['enter', 'enter']);
  });

  it('does not reach the final cmux submit fallback if trust appears after six rounds', async () => {
    const message = 'Read inbox.md, execute now.';
    const stableCapture = `› ${message}\n`;
    const trustSelector = [
      'Folder access', 'D:\\test\\repo',
      'Trust this folder? Codex can read, edit, and',
      'run files here, subject to your permission',
      'settings. Folder settings can run code',
      'automatically, even without a model request.',
      '› 1. Trust and continue', '  2. Quit',
    ].join('\n');
    const captures = ['› ready\n', stableCapture];
    for (let round = 0; round < 6; round++) captures.push(stableCapture, stableCapture, stableCapture);
    captures.push(trustSelector);
    mockedCalls.cmuxCaptures = captures;

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', message)).resolves.toBe(false);

    const submitKeys = mockedCalls.cmuxArgs
      .filter(args => args[0] === 'send-key-surface' || args[0] === 'send-key')
      .map(args => args.at(-1));
    expect(submitKeys).toEqual(Array.from({ length: 12 }, () => 'enter'));
  });

  it('does not start an adaptive cmux retry if trust appears before its first control key', async () => {
    const message = 'Read inbox.md, execute now.';
    const stableCapture = `› ${message}\n`;
    const trustSelector = [
      'Folder access', 'D:\\test\\repo',
      'Trust this folder? Codex can read, edit, and',
      'run files here, subject to your permission',
      'settings. Folder settings can run code',
      'automatically, even without a model request.',
      '› 1. Trust and continue', '  2. Quit',
    ].join('\n');
    const captures = ['› ready\nesc to interrupt\n', stableCapture];
    for (let round = 0; round < 6; round++) captures.push(stableCapture, stableCapture, stableCapture);
    captures.push(stableCapture, trustSelector);
    mockedCalls.cmuxCaptures = captures;

    await expect(sendToWorker('cmux:workspace-1', 'surface-worker-1', message)).resolves.toBe(false);

    const submitKeys = mockedCalls.cmuxArgs
      .filter(args => args[0] === 'send-key-surface' || args[0] === 'send-key')
      .map(args => args.at(-1));
    expect(submitKeys).toHaveLength(12);
    expect(submitKeys.filter(key => key === 'enter')).toHaveLength(11);
    expect(submitKeys.filter(key => key === 'tab')).toHaveLength(1);
    expect(submitKeys).not.toContain('C-u');
  });
});

describe('sendToWorker on a tmux pane submits typed text once and reports it', () => {
  const PANE = '%2';
  const MESSAGE = 'Read inbox.md, execute now.';
  let omcHome = '';
  let previousOmcHome: string | undefined;

  beforeEach(async () => {
    mockedCalls.tmuxArgs = [];
    mockedCalls.paneCapture = '';
    mockedCalls.echoOnLiteralSend = true;
    mockedCalls.enterSubmitsCommand = true;
    mockedCalls.submitClearsAfterCaptures = 0;
    mockedCalls.delayedSubmitCapturesRemaining = null;
    mockedCalls.delayedSubmitReplacement = '';
    mockedCalls.paneStatusAfterEnter = null;
    mockedCalls.wrapLiteralCapture = false;
    mockedCalls.insertWrapSpaces = false;
    mockedCalls.promptFrame = true;
    mockedCalls.fieldHistory = '';
    mockedCalls.keepsSubmittedLine = false;
    previousOmcHome = process.env.OMC_HOME;
    omcHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-spawn-submit-')));
    process.env.OMC_HOME = omcHome;
  });

  afterEach(async () => {
    mockedCalls.promptFrame = false;
    mockedCalls.keepsSubmittedLine = false;
    if (previousOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousOmcHome;
    await rm(omcHome, { recursive: true, force: true });
  });

  const sentKeys = (): Array<string | undefined> => mockedCalls.tmuxArgs
    .filter(args => args[0] === 'send-keys')
    .map(args => args.at(-1));

  strictTmuxIt('reports true for a text that leaves the field with no sign Enter sent it, and presses Enter once', async () => {
    // Enter clears the field and the pane keeps no line of the text. The result stays true, so the text is not typed again.
    await expect(sendToWorker('', PANE, MESSAGE, strictTmuxIdentity())).resolves.toBe(true);

    expect(sentKeys()).toEqual([MESSAGE, 'Enter']);
  });

  strictTmuxIt('reports a text as submitted when it leaves the field and the pane shows it above the field', async () => {
    mockedCalls.keepsSubmittedLine = true;

    await expect(sendToWorker('', PANE, MESSAGE, strictTmuxIdentity())).resolves.toBe(true);

    expect(sentKeys()).toEqual([MESSAGE, 'Enter']);
  });
});
