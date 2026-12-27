import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

const mockedCalls = vi.hoisted(() => ({
  strictIdentityUnavailable: false,
  forceWindowsStrictIdentity: false,
  omitGuardMarkerForCreationOutput: false,
  execFileArgs: [] as string[][],
  identitySocketPath: '/tmp/omc-create-team.sock',
  splitCount: 0,
  newSplitStdouts: [] as string[],
  tmuxSplitStdouts: [] as string[],
  tmuxSplitError: null as { stdout: string; stderr: string; message: string } | null,
  newWindowStdouts: [] as string[],
  newWindowError: null as { stdout: string; stderr: string; message: string } | null,
  keepaliveError: '',
  failExplicitSocketIdentityQuery: false,
  freshServerAlive: false,
  freshServerKillCount: 0,
  freshSessionInventory: [] as string[],
  nativeWindowInventory: [] as string[],
  nativeWindowInventoryReads: [] as string[][],
  nativeWindowKillCount: 0,
  nativeWindowIdOverride: null as string | null,
}));

vi.mock('../team-owner-epoch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../team-owner-epoch.js')>();
  return {
    ...actual,
    currentStrictProcessStartIdentity: (pid?: number) => {
      if (mockedCalls.strictIdentityUnavailable) return null;
      if (mockedCalls.forceWindowsStrictIdentity) return 'win32:638878752000000000';
      return actual.currentStrictProcessStartIdentity(pid);
    },
    observeProcessIdentity: (record: Parameters<typeof actual.observeProcessIdentity>[0]) =>
      mockedCalls.forceWindowsStrictIdentity ? 'matching' : actual.observeProcessIdentity(record),
  };
});

const strictProcessStartedAt = currentStrictProcessStartIdentity();
const supportsStrictTmuxFixture = (process.platform === 'darwin' || process.platform === 'linux')
  && Boolean(strictProcessStartedAt);
const strictSocketPath = mockedCalls.identitySocketPath;

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const runMockExec = (rawArgs: string[]): { stdout: string; stderr: string } => {
    const args = rawArgs[0] === '-u' ? rawArgs.slice(1) : rawArgs;
    mockedCalls.execFileArgs.push(args);
    const commandArgs = args[0]?.toLowerCase().endsWith('cmd.exe') ? args.slice(1) : args;
    const socket = commandArgs[0] === '-S' ? commandArgs[1] : undefined;
    const tmuxArgs = commandArgs[0] === '-S' ? commandArgs.slice(2) : commandArgs;

    if (tmuxArgs[0] === 'if-shell') {
      const commandText = tmuxArgs.join(' ');
      const marker = commandText.match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
      if (!marker) return { stdout: '', stderr: '' };
      const creationMarker = mockedCalls.omitGuardMarkerForCreationOutput ? '' : `${marker}\n`;
      if (commandText.includes('split-window')) {
        mockedCalls.splitCount += 1;
        if (mockedCalls.tmuxSplitError) {
          const failure = Object.assign(new Error(mockedCalls.tmuxSplitError.message), {
            stdout: mockedCalls.tmuxSplitError.stdout,
            stderr: mockedCalls.tmuxSplitError.stderr,
          });
          throw failure;
        }
        const paneOutput = mockedCalls.tmuxSplitStdouts.shift() ?? `%50${mockedCalls.splitCount}\n`;
        const paneLine = paneOutput.trim() === '' || !/^%\d+$/.test(paneOutput.trim())
          ? paneOutput
          : `${paneOutput.trim()}\t${socket ?? mockedCalls.identitySocketPath}\t${process.pid}\n`;
        return { stdout: `${paneLine}${creationMarker}`, stderr: '' };
      }
      if (commandText.includes('new-session')) {
        mockedCalls.freshServerAlive = true;
        const session = commandText.match(/'-s'\s+'([^']+)'/)?.[1] ?? 'omc-team-race-team-detached';
        mockedCalls.freshSessionInventory = [session];
        // Real tmux prints an escaped (`##`) -F format literally instead of expanding it.
        if (commandText.includes('##S:')) {
          return { stdout: `#S:#{window_index}\t#{pane_id}\t#{socket_path}\t#{pid}\n${marker}\n`, stderr: '' };
        }
        return {
          stdout: `${session}:0\t%91\t${socket ?? mockedCalls.identitySocketPath}\t${process.pid}\n${creationMarker}`,
          stderr: '',
        };
      }
      if (commandText.includes('new-window')) {
        if (mockedCalls.newWindowError) {
          const failure = Object.assign(new Error(mockedCalls.newWindowError.message), {
            stdout: mockedCalls.newWindowError.stdout,
            stderr: mockedCalls.newWindowError.stderr,
          });
          throw failure;
        }
        const windowOutput = mockedCalls.newWindowStdouts.shift()
          ?? `omx:5\t%99\t${socket ?? mockedCalls.identitySocketPath}\t${process.pid}\t@5\n`;
        const normalizedWindowOutput = windowOutput.trim();
        if (/^\S+\t%\d+\t\S+\t\d+\t@\d+$/.test(normalizedWindowOutput)) {
          const [resource = '', , , , windowId = ''] = normalizedWindowOutput.split('\t');
          const separator = resource.lastIndexOf(':');
          if (separator > 0 && /^\d+$/.test(resource.slice(separator + 1))) {
            const sessionName = resource.slice(0, separator);
            const windowIndex = resource.slice(separator + 1);
            // The live window at this index may carry a different id than the
            // one recorded at creation when the original window vanished.
            const liveWindowId = mockedCalls.nativeWindowIdOverride ?? windowId;
            mockedCalls.nativeWindowInventory = [`${liveWindowId}\t$1\t${sessionName}\t${windowIndex}`];
          }
        }
        return {
          stdout: `${windowOutput}${creationMarker}`,
          stderr: '',
        };
      }
      if (commandText.includes('kill-server')) {
        mockedCalls.freshServerAlive = false;
        mockedCalls.freshSessionInventory = [];
        mockedCalls.freshServerKillCount += 1;
        return { stdout: `${marker}\n`, stderr: '' };
      }
      if (commandText.includes('kill-window')) {
        mockedCalls.nativeWindowInventory = [];
        mockedCalls.nativeWindowKillCount += 1;
        return { stdout: `${marker}\n`, stderr: '' };
      }
      return { stdout: `${marker}\n`, stderr: '' };
    }

    if (tmuxArgs[0] === 'new-session') {
      const sessionIndex = tmuxArgs.indexOf('-s');
      const session = sessionIndex >= 0 ? tmuxArgs[sessionIndex + 1] : 'detached';
      mockedCalls.freshServerAlive = true;
      mockedCalls.freshSessionInventory = [session];
      return {
        stdout: `${session}:0\t%91\t${socket ?? mockedCalls.identitySocketPath}\t${process.pid}\n`,
        stderr: '',
      };
    }


    if (tmuxArgs[0] === 'display-message' && tmuxArgs.includes('#S:#I #{pane_id}')) {
      return { stdout: 'fallback:2 %42\n', stderr: '' };
    }

    if (tmuxArgs[0] === 'display-message' && tmuxArgs.includes('#S:#I')) {
      return { stdout: 'omx:4\n', stderr: '' };
    }

    if (tmuxArgs[0] === 'display-message' && tmuxArgs.some(arg => arg.includes('#{socket_path}'))) {
      if (!socket && !process.env.TMUX) return { stdout: '', stderr: '' };
      if (mockedCalls.failExplicitSocketIdentityQuery && socket) {
        return { stdout: '', stderr: 'identity query failed\n' };
      }
      return { stdout: `${socket ?? mockedCalls.identitySocketPath}\t${process.pid}\n`, stderr: '' };
    }

    if (tmuxArgs[0] === 'display-message' && tmuxArgs.includes('#{pid}')) {
      return { stdout: `${process.pid}\n`, stderr: '' };
    }

    if (tmuxArgs[0] === 'display-message' && tmuxArgs.includes('#{window_width}')) {
      return { stdout: '160\n', stderr: '' };
    }

    if (tmuxArgs[0] === 'display-message' && tmuxArgs.includes('#{pane_dead} #{pane_current_command}')) {
      return { stdout: '0 zsh\n', stderr: '' };
    }

    if (tmuxArgs[0] === 'show-options') {
      return { stdout: '*:clipboard\n', stderr: '' };
    }

    if (tmuxArgs[0] === 'new-split') {
      mockedCalls.splitCount += 1;
      return {
        stdout: mockedCalls.newSplitStdouts.shift() ?? `cmux-worker-${mockedCalls.splitCount}\n`,
        stderr: '',
      };
    }

    if (tmuxArgs[0] === 'start-server') {
      if (mockedCalls.keepaliveError) {
        throw Object.assign(new Error(mockedCalls.keepaliveError), { stderr: mockedCalls.keepaliveError });
      }
      mockedCalls.freshServerAlive = true;
      mockedCalls.freshSessionInventory = [];
      return { stdout: '', stderr: '' };
    }

    if (tmuxArgs[0] === 'list-windows') {
      mockedCalls.nativeWindowInventoryReads.push([...mockedCalls.nativeWindowInventory]);
      return {
        stdout: mockedCalls.nativeWindowInventory.length > 0
          ? `${mockedCalls.nativeWindowInventory.join('\n')}\n`
          : '',
        stderr: '',
      };
    }

    return { stdout: '', stderr: '' };
  };

  const parseTmuxShellCmd = (cmd: string): string[] | null => {
    const match = cmd.match(/^tmux\s+(.+)$/);
    if (!match) return null;
    // Support both single-quoted (H1 fix) and double-quoted args
    const args = match[1].match(/'([^']*(?:\\.[^']*)*)'|"([^"]*)"/g);
    if (!args) return null;
    return args.map((s) => {
      if (s.startsWith("'")) return s.slice(1, -1).replace(/'\\''/g, "'");
      return s.slice(1, -1);
    });
  };

  const parseShellInvocation = (cmd: string): string[] | null => {
    // Keep the full shell command as one opaque argument for if-shell. The
    // nested condition/success/failure scripts contain quoted commands and
    // guard markers; tokenizing them with the fixture's simple parser loses
    // the native command and makes the mock unlike tmux.
    if (cmd.includes('if-shell')) {
      const socket = cmd.match(/tmux\s+(?:-u\s+)?'-S'\s+'([^']+)'/)?.[1];
      return socket ? ['-S', socket, 'if-shell', cmd] : ['if-shell', cmd];
    }
    return parseTmuxShellCmd(cmd);
  };

  const execFileMock = vi.fn((_cmd: string, args: string[], cb: ExecFileCallback) => {
    const { stdout, stderr } = runMockExec(args);
    cb(null, stdout, stderr);
    return {} as never;
  });

  const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  (execFileMock as unknown as Record<symbol, unknown>)[promisifyCustom] =
    async (_cmd: string, args: string[]) => runMockExec(args);

  type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;
  const execMock = vi.fn((cmd: string, cb: ExecCallback) => {
    const args = parseShellInvocation(cmd);
    const { stdout, stderr } = args ? runMockExec(args) : { stdout: '', stderr: '' };
    cb(null, stdout, stderr);
    return {} as never;
  });
  (execMock as unknown as Record<symbol, unknown>)[promisifyCustom] =
    async (cmd: string) => {
      const args = parseShellInvocation(cmd);
      return args ? runMockExec(args) : { stdout: '', stderr: '' };
    };

  const execSyncMock = vi.fn((cmd: string) => {
    if (cmd === 'tmux -V') return 'tmux 3.4\n';
    return '';
  });

  return {
    ...actual,
    exec: execMock,
    execFile: execFileMock,
    execSync: execSyncMock,
  };
});

import {
  createTeamSession,
  detectTeamMultiplexerContext,
  splitTeamWorkerPaneWithEvidence,
  strictIdentityUnavailableError,
  TeamSessionCreationError,
} from '../tmux-session.js';

function destructiveProviderCalls(): string[][] {
  return mockedCalls.execFileArgs.filter((args) =>
    /\b(?:kill-server|kill-session|kill-window|kill-pane|close-surface)\b/.test(args.join(' ')),
  );
}

describe('detectTeamMultiplexerContext', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns tmux when TMUX is present', () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-surface');

    expect(detectTeamMultiplexerContext()).toBe('tmux');
  });

  it('returns cmux when CMUX_SURFACE_ID is present without TMUX', () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-surface');

    expect(detectTeamMultiplexerContext()).toBe('cmux');
  });

  it('returns none when neither tmux nor cmux markers are present', () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');

    expect(detectTeamMultiplexerContext()).toBe('none');
  });
});

describe('createTeamSession context resolution', () => {
  beforeEach(() => {
    mockedCalls.strictIdentityUnavailable = false;
    mockedCalls.forceWindowsStrictIdentity = false;
    mockedCalls.keepaliveError = '';
    mockedCalls.failExplicitSocketIdentityQuery = false;
    mockedCalls.omitGuardMarkerForCreationOutput = false;
    mockedCalls.execFileArgs = [];
    mockedCalls.splitCount = 0;
    mockedCalls.newSplitStdouts = [];
    mockedCalls.tmuxSplitStdouts = [];
    mockedCalls.tmuxSplitError = null;
    mockedCalls.newWindowStdouts = [];
    mockedCalls.newWindowError = null;
    mockedCalls.freshServerAlive = false;
    mockedCalls.freshServerKillCount = 0;
    mockedCalls.freshSessionInventory = [];
    mockedCalls.nativeWindowInventory = [];
    mockedCalls.nativeWindowInventoryReads = [];
    mockedCalls.nativeWindowKillCount = 0;
    mockedCalls.nativeWindowIdOverride = null;
  });

  afterEach(() => {
    mockedCalls.strictIdentityUnavailable = false;
    mockedCalls.forceWindowsStrictIdentity = false;
    mockedCalls.failExplicitSocketIdentityQuery = false;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.skipIf(!supportsStrictTmuxFixture)('creates a detached session when running outside tmux', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');

    const session = await createTeamSession('race-team', 0, '/tmp');

    const keepaliveCall = mockedCalls.execFileArgs.find((args) =>
      args.includes('start-server') && args.includes('exit-empty'),
    );
    expect(keepaliveCall).toBeDefined();
    expect(keepaliveCall).toEqual(expect.arrayContaining([
      '-S', expect.stringMatching(/^\/tmp\/o-/),
    ]));

    const detachedCreateCall = mockedCalls.execFileArgs.find((args) =>
      args.join(' ').includes('new-session') && args.includes('if-shell'),
    );
    expect(detachedCreateCall).toBeDefined();
    expect(detachedCreateCall).toEqual(expect.arrayContaining([
      '-S', keepaliveCall?.[1],
    ]));
    expect(detachedCreateCall?.find(arg => arg.includes('new-session'))).toContain('OMC_TMUX_GUARD_OK_');
    const detachedNativeCommand = detachedCreateCall?.find(arg => arg.includes('new-session'));
    expect(detachedNativeCommand).toContain('#S:#{window_index}\t#{pane_id}\t#{socket_path}\t#{pid}');
    expect(detachedNativeCommand).not.toContain('##S:');
    expect(mockedCalls.execFileArgs.some((args) =>
      args.includes('if-shell') && args.join(' ').includes('set-clipboard'),
    )).toBe(true);
    expect(mockedCalls.execFileArgs.some((args) =>
      args.includes('if-shell') && /exit-empty(?:['"\\]|\s)+on/.test(args.join(' ')),
    )).toBe(true);
    expect(mockedCalls.execFileArgs.some((args) =>
      args.includes('if-shell')
      && args.join(' ').includes(`=${session.sessionName.split(':')[0]}:`)
      && args.join(' ').includes('set-option'),
    )).toBe(true);
    expect(mockedCalls.execFileArgs.some((args) =>
      args.includes('if-shell') && args.join(' ').includes('terminal-features'),
    )).toBe(false);
    expect(session.leaderPaneId).toBe('%91');
    expect(session.sessionName).toMatch(/^omc-team-race-team-[^-]+:0$/);
    expect(session.workerPaneIds).toEqual([]);
    expect(session.sessionMode).toBe('detached-session');
    expect(session.tmuxServerIdentity).toMatchObject({
      server_pid: process.pid,
      process_started_at: strictProcessStartedAt,
    });
    expect(session.tmuxServerIdentity?.socket_path).toBe(keepaliveCall?.[1]);
  });

  it.skipIf(!supportsStrictTmuxFixture).each(['tmux: unknown option -- C', 'no current target'])(
    'guards team creation and bootstrap cleanup after %s', async (stderr) => {
      vi.stubEnv('TMUX', '');
      vi.stubEnv('TMUX_PANE', '');
      vi.stubEnv('CMUX_SURFACE_ID', '');
      mockedCalls.keepaliveError = stderr;

      const session = await createTeamSession('race-team', 0, '/tmp');

      const socket = session.tmuxServerIdentity?.socket_path;
      expect(socket).toMatch(/^\/tmp\/o-/);
      const calls = mockedCalls.execFileArgs.filter(args => args[0] === '-S' && args[1] === socket);
      const bootstrap = calls.find(args => args.includes('new-session'));
      expect(bootstrap).toEqual(expect.arrayContaining(['-d', '-s', '-c', '/', 'sleep', '15']));
      const name = bootstrap![bootstrap!.indexOf('-s') + 1];
      const guarded = calls.filter(args => args.includes('if-shell')).map(args => args.join(' '));
      expect(guarded.find(cmd => cmd.includes('new-session'))).toContain('omc-team-race-team-');
      expect(guarded.find(cmd => cmd.includes('kill-session'))).toContain(name);
    },
  );

  it.skipIf(!supportsStrictTmuxFixture)('fails closed without unguarded kill and arms delayed expiry when post-start identity capture fails', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.failExplicitSocketIdentityQuery = true;

    let caught: unknown;
    try {
      await createTeamSession('race-team', 0, '/tmp');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.message).toBe('tmux_creation_cleanup_unverified:tmux_server_identity_unavailable');
    expect(creationError.cleanupStatus).toBe('unknown');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'tmux',
      operation: 'start-server',
      rawOutput: '',
      stderr: 'tmux_server_identity_unavailable',
    });
    const socket = creationError.creationEvidence?.socketPath;
    expect(socket).toMatch(/^\/tmp\/o-/);

    // No Team session was created and no unguarded kill was issued.
    expect(mockedCalls.freshSessionInventory).toEqual([]);
    expect(destructiveProviderCalls()).toEqual([]);
    expect(mockedCalls.execFileArgs.some(args => args.join(' ').includes('omc-team-'))).toBe(false);

    // The empty private server remains on the keepalive expiry queue: the
    // delayed reset re-enables exit-empty after 15s, so it exits on its own.
    const keepalive = mockedCalls.execFileArgs.find(args =>
      args[0] === '-S' && args[1] === socket && args.includes('start-server'),
    );
    expect(keepalive).toBeDefined();
    expect(keepalive?.join(' ')).toContain(
      'start-server ; display-message -p #{pid} ; run-shell -b -C -d 15 set-option -g exit-empty on ; set-option -g exit-empty off',
    );
  });

  it.skipIf(!supportsStrictTmuxFixture)('fails closed without unguarded kill and keeps bootstrap expiry when post-start identity capture fails', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.keepaliveError = 'no current target';
    mockedCalls.failExplicitSocketIdentityQuery = true;

    let caught: unknown;
    try {
      await createTeamSession('race-team', 0, '/tmp');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.message).toBe('tmux_creation_cleanup_unverified:tmux_server_identity_unavailable');
    expect(creationError.cleanupStatus).toBe('unknown');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'tmux',
      operation: 'start-server',
      rawOutput: '',
      stderr: 'tmux_server_identity_unavailable',
    });
    const socket = creationError.creationEvidence?.socketPath;
    expect(socket).toMatch(/^\/tmp\/o-/);

    // No Team session was created and no unguarded kill was issued.
    expect(destructiveProviderCalls()).toEqual([]);
    expect(mockedCalls.execFileArgs.some(args => args.join(' ').includes('omc-team-'))).toBe(false);

    // The bootstrap session holds the server for 15s with exit-empty on, so
    // the unowned private server exits once the bootstrap sleep completes.
    const bootstrap = mockedCalls.execFileArgs.find(args =>
      args[0] === '-S' && args[1] === socket && args.includes('new-session'),
    );
    expect(bootstrap).toBeDefined();
    const bootstrapName = bootstrap![bootstrap!.indexOf('-s') + 1];
    expect(bootstrapName).toMatch(/^omc-bootstrap-/);
    expect(mockedCalls.freshSessionInventory).toEqual([bootstrapName]);
    expect(bootstrap).toEqual(expect.arrayContaining([
      '-d', '-s', bootstrapName, '-c', '/', 'sleep', '15',
      ';', 'set-option', '-g', 'exit-empty', 'on',
    ]));
  });

  it.skipIf(!supportsStrictTmuxFixture)('accepts matching creation records when psmux omits trailing guard markers', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.omitGuardMarkerForCreationOutput = true;

    const session = await createTeamSession('race-team', 1, '/tmp');

    expect(session.sessionMode).toBe('detached-session');
    expect(session.workerPaneIds).toEqual(['%501']);
    expect(mockedCalls.execFileArgs.filter(args =>
      args.includes('if-shell')
      && (args.join(' ').includes('new-session') || args.join(' ').includes('split-window')),
    )).toHaveLength(2);
  });

  it.skipIf(!supportsStrictTmuxFixture)('filters ambient environment from tmux pane shells', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    vi.stubEnv('SHELL', '/bin/bash');
    vi.stubEnv('ORCA_HOOK_TOKEN', 'issue-4128-secret-sentinel');

    await createTeamSession('race-team', 1, '/tmp');

    const paneCreationCalls = mockedCalls.execFileArgs.filter((args) => {
      const command = args.join(' ');
      return args.includes('if-shell')
        && (command.includes('new-session') || command.includes('split-window'));
    });
    expect(paneCreationCalls).toHaveLength(2);
    for (const args of paneCreationCalls) {
      const command = args.join(' ');
      expect(command).toContain('/usr/bin/env -i');
      expect(command).toContain('PATH=');
      expect(command).toContain('HOME=');
      expect(command).toContain('TERM="$TERM"');
      expect(command).toContain('COLORTERM="$COLORTERM"');
      expect(command).toContain('TMUX="$TMUX"');
      expect(command).toContain('TMUX_PANE="$TMUX_PANE"');
      expect(command).not.toContain('ORCA_HOOK_TOKEN');
      expect(command).not.toContain('issue-4128-secret-sentinel');
    }
  });

  it('uses native cmux splits instead of a detached tmux session when running inside cmux', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    vi.stubEnv('CMUX_WORKSPACE_ID', 'workspace-1');

    const session = await createTeamSession('race-team', 2, '/tmp', { newWindow: true });

    expect(mockedCalls.execFileArgs.some((args) => args[0] === 'new-window')).toBe(false);
    expect(mockedCalls.execFileArgs.some((args) => args[0] === 'new-session' && args.includes('-d'))).toBe(false);
    expect(mockedCalls.execFileArgs).toContainEqual(['new-split', 'right', '--surface', 'cmux-leader', '--workspace', 'workspace-1']);
    expect(mockedCalls.execFileArgs).toContainEqual(['new-split', 'down', '--surface', 'cmux-worker-1', '--workspace', 'workspace-1']);
    expect(session.leaderPaneId).toBe('cmux-leader');
    expect(session.sessionName).toBe('cmux:workspace-1');
    expect(session.workerPaneIds).toEqual(['cmux-worker-1', 'cmux-worker-2']);
    expect(session.sessionMode).toBe('split-pane');
  });

  it('parses documented cmux new-split OK output without using OK as a surface', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    vi.stubEnv('CMUX_WORKSPACE_ID', 'workspace-1');
    mockedCalls.newSplitStdouts = [
      '  OK   cmux-worker-1   workspace-1\n',
      '\nOK\tcmux-worker-2\tworkspace-1  \n',
    ];

    const session = await createTeamSession('race-team', 2, '/tmp', { newWindow: true });

    expect(mockedCalls.execFileArgs).toContainEqual(['new-split', 'right', '--surface', 'cmux-leader', '--workspace', 'workspace-1']);
    expect(mockedCalls.execFileArgs).toContainEqual(['new-split', 'down', '--surface', 'cmux-worker-1', '--workspace', 'workspace-1']);
    expect(mockedCalls.execFileArgs).not.toContainEqual(expect.arrayContaining(['--surface', 'OK']));
    expect(session.workerPaneIds).toEqual(['cmux-worker-1', 'cmux-worker-2']);
  });

  it.skipIf(!supportsStrictTmuxFixture)('anchors context to TMUX_PANE to avoid focus races', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');

    const session = await createTeamSession('race-team', 1, '/tmp');

    const detachedCreateCall = mockedCalls.execFileArgs.find((args) => args.includes('new-session'));
    expect(detachedCreateCall).toBeUndefined();
    expect(mockedCalls.execFileArgs.some((args) =>
      args.includes('-S') && args.includes(strictSocketPath) && args.join(' ').includes('set-clipboard'),
    )).toBe(true);
    expect(mockedCalls.execFileArgs.some((args) =>
      args.includes('if-shell')
      && args.join(' ').includes('=omx:')
      && args.join(' ').includes('set-option'),
    )).toBe(true);

    const targetedContextCall = mockedCalls.execFileArgs.find((args) =>
      args.includes('display-message')
      && args.includes('-t')
      && args.includes('%732')
      && args.includes('#S:#I'),
    );
    expect(targetedContextCall).toBeDefined();

    const fallbackContextCall = mockedCalls.execFileArgs.find((args) =>
      args[0] === 'display-message' && args.includes('#S:#I #{pane_id}'),
    );
    expect(fallbackContextCall).toBeUndefined();

    const firstSplitCall = mockedCalls.execFileArgs.find((args) => args.join(' ').includes('split-window'));
    expect(firstSplitCall?.join(' ')).toContain('split-window');
    expect(firstSplitCall).toEqual(expect.arrayContaining(['-S', strictSocketPath]));
    expect(firstSplitCall?.join(' ')).toContain('-h');
    expect(firstSplitCall?.join(' ')).toContain('%732');
    expect(session.leaderPaneId).toBe('%732');
    expect(session.sessionName).toBe('omx:4');
    expect(session.workerPaneIds).toEqual(['%501']);
    expect(session.sessionMode).toBe('split-pane');
    expect(session.tmuxServerIdentity).toMatchObject({
      socket_path: strictSocketPath,
      server_pid: process.pid,
      process_started_at: strictProcessStartedAt,
    });
  });

  it.skipIf(!supportsStrictTmuxFixture)('creates a dedicated tmux window when requested', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');

    const session = await createTeamSession('race-team', 1, '/tmp', { newWindow: true });

    const newWindowCall = mockedCalls.execFileArgs.find((args) => args.join(' ').includes('new-window'));
    expect(newWindowCall?.join(' ')).toContain('new-window');
    expect(newWindowCall?.join(' ')).toContain('/usr/bin/env -i');
    expect(newWindowCall).toEqual(expect.arrayContaining(['-S', strictSocketPath]));
    expect(newWindowCall?.join(' ')).toContain('-t');
    expect(newWindowCall?.join(' ')).toContain('omx');
    expect(newWindowCall?.join(' ')).toContain('omc-race-team');
    expect(mockedCalls.execFileArgs.some((args) =>
      args.includes('if-shell')
      && args.join(' ').includes('=omx:')
      && args.join(' ').includes('set-option'),
    )).toBe(true);

    const firstSplitCall = mockedCalls.execFileArgs.find((args) => args.join(' ').includes('split-window'));
    expect(firstSplitCall?.join(' ')).toContain('split-window');
    expect(firstSplitCall).toEqual(expect.arrayContaining(['-S', strictSocketPath]));
    expect(firstSplitCall?.join(' ')).toContain('-h');
    expect(firstSplitCall?.join(' ')).toContain('%99');
    expect(mockedCalls.execFileArgs.some((args) => args.join(' ').includes('select-pane') && args.includes('%99'))).toBe(false);
    expect(session.leaderPaneId).toBe('%99');
    expect(session.sessionName).toBe('omx:5');
    expect(session.workerPaneIds).toEqual(['%501']);
    expect(session.sessionMode).toBe('dedicated-window');
    expect(session.tmuxServerIdentity).toMatchObject({
      socket_path: strictSocketPath,
      server_pid: process.pid,
      process_started_at: strictProcessStartedAt,
    });
  });

  it.skipIf(!supportsStrictTmuxFixture).each([
    ['zero previously-known panes', ['malformed-split\n'], []],
    ['one previously-known pane', ['%501\n', 'malformed-split\n'], ['%501']],
  ] as const)('keeps shared-tmux malformed split cleanup unknown with %s', async (
    _label,
    splitStdouts,
    expectedKnownPanes,
  ) => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.tmuxSplitStdouts = [...splitStdouts];

    let caught: unknown;
    try {
      await createTeamSession('race-team', splitStdouts.length, '/tmp');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.cleanupStatus).toBe('unknown');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'tmux',
      operation: 'split-window',
      rawOutput: expect.stringContaining('malformed-split'),
    });
    expect(creationError.partialSession).toMatchObject({
      sessionName: 'omx:4',
      leaderPaneId: '%732',
      workerPaneIds: expectedKnownPanes,
      sessionMode: 'split-pane',
      tmuxServerIdentity: {
        socket_path: strictSocketPath,
        server_pid: process.pid,
        process_started_at: strictProcessStartedAt,
      },
    });
    expect(destructiveProviderCalls()).toEqual([]);
  });

  it.skipIf(!supportsStrictTmuxFixture)('keeps a shared-tmux unknown split command outcome typed unknown', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.tmuxSplitError = {
      stdout: '%orphan\n',
      stderr: 'transport interrupted',
      message: 'split command response unavailable',
    };

    let caught: unknown;
    try {
      await createTeamSession('race-team', 1, '/tmp');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.cleanupStatus).toBe('unknown');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'tmux',
      operation: 'split-window',
      rawOutput: '',
      stderr: expect.stringContaining('split command response unavailable'),
    });
    expect(creationError.partialSession.workerPaneIds).toEqual([]);
    expect(destructiveProviderCalls()).toEqual([]);
  });

  it.skipIf(!supportsStrictTmuxFixture)('emits typed unknown evidence for a malformed dedicated new-window response without killing by name', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.newWindowStdouts = ['malformed-window-response\n'];

    let caught: unknown;
    try {
      await createTeamSession('race-team', 0, '/tmp', { newWindow: true });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.cleanupStatus).toBe('unknown');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'tmux',
      operation: 'new-window',
      rawOutput: expect.stringContaining('malformed-window-response'),
      tmuxServerIdentity: {
        socket_path: strictSocketPath,
        server_pid: process.pid,
        process_started_at: strictProcessStartedAt,
      },
    });
    expect(creationError.partialSession).toMatchObject({
      sessionName: 'omx:4',
      leaderPaneId: '%732',
      workerPaneIds: [],
      sessionMode: 'dedicated-window',
    });
    expect(destructiveProviderCalls()).toEqual([]);
  });

  it.skipIf(!supportsStrictTmuxFixture)('emits typed unknown evidence for an unknown dedicated new-window response without killing by name', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.newWindowError = {
      stdout: 'omx:5\t%99\t/tmp/omc-create-team.sock\t4242\n',
      stderr: 'transport interrupted',
      message: 'new-window response unavailable',
    };

    let caught: unknown;
    try {
      await createTeamSession('race-team', 0, '/tmp', { newWindow: true });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.cleanupStatus).toBe('unknown');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'tmux',
      operation: 'new-window',
      rawOutput: '',
      stderr: expect.stringContaining('new-window response unavailable'),
    });
    expect(creationError.partialSession).toMatchObject({
      sessionName: 'omx:4',
      leaderPaneId: '%732',
      workerPaneIds: [],
      sessionMode: 'dedicated-window',
    });
    expect(destructiveProviderCalls()).toEqual([]);
  });

  it.skipIf(!supportsStrictTmuxFixture)('verifies cleanup of a whole new owned window only after native inventory and guarded kill removal', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.tmuxSplitStdouts = ['malformed-worker-pane\n'];

    let caught: unknown;
    try {
      await createTeamSession('race-team', 1, '/tmp', { newWindow: true });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.cleanupStatus).toBe('verified');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'tmux',
      operation: 'split-window',
      rawOutput: expect.stringContaining('malformed-worker-pane'),
    });
    expect(creationError.partialSession).toMatchObject({
      sessionName: 'omx:5',
      leaderPaneId: '%99',
      workerPaneIds: [],
      sessionMode: 'dedicated-window',
    });
    expect(mockedCalls.nativeWindowInventoryReads).toEqual([
      ['@5\t$1\tomx\t5'],
    ]);
    expect(mockedCalls.nativeWindowInventory).toEqual([]);
    expect(mockedCalls.nativeWindowKillCount).toBe(1);
    expect(destructiveProviderCalls().filter((args) => args.join(' ').includes('kill-window'))).toHaveLength(1);
    expect(destructiveProviderCalls().some((args) => args.join(' ').includes('kill-session'))).toBe(false);
  });

  it.skipIf(!supportsStrictTmuxFixture)('leaves a window at the recorded index alone when its window id differs', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.tmuxSplitStdouts = ['malformed-worker-pane\n'];
    mockedCalls.nativeWindowIdOverride = '@9';

    let caught: unknown;
    try {
      await createTeamSession('race-team', 1, '/tmp', { newWindow: true });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.cleanupStatus).not.toBe('verified');
    expect(mockedCalls.nativeWindowInventoryReads).toEqual([
      ['@9\t$1\tomx\t5'],
    ]);
    expect(mockedCalls.nativeWindowInventory).toEqual(['@9\t$1\tomx\t5']);
    expect(mockedCalls.nativeWindowKillCount).toBe(0);
    expect(destructiveProviderCalls().some((args) => args.join(' ').includes('kill-window'))).toBe(false);
    expect(destructiveProviderCalls().some((args) => args.join(' ').includes('kill-session'))).toBe(false);
  });

  it('keeps an unparseable cmux split as typed unknown evidence without closing an unowned surface', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    vi.stubEnv('CMUX_WORKSPACE_ID', 'workspace-1');
    mockedCalls.newSplitStdouts = ['\n'];

    let caught: unknown;
    try {
      await createTeamSession('race-team', 1, '/tmp');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TeamSessionCreationError);
    const creationError = caught as TeamSessionCreationError;
    expect(creationError.cleanupStatus).toBe('unknown');
    expect(creationError.creationEvidence).toMatchObject({
      provider: 'cmux',
      operation: 'new-split',
      rawOutput: '\n',
      stderr: '',
    });
    expect(creationError.partialSession).toMatchObject({
      sessionName: 'cmux:workspace-1',
      leaderPaneId: 'cmux-leader',
      workerPaneIds: [],
      sessionMode: 'split-pane',
    });
    expect(destructiveProviderCalls()).toEqual([]);
  });

  it('creates native Windows psmux detached team sessions when strict identity is available', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mockedCalls.forceWindowsStrictIdentity = true;
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');

    const session = await createTeamSession('race-team', 0, 'C:\\repo');

    expect(session.sessionMode).toBe('detached-session');
    expect(session.tmuxServerIdentity).toMatchObject({
      server_pid: process.pid,
      process_started_at: 'win32:638878752000000000',
    });
    expect(mockedCalls.execFileArgs.some((args) =>
      /\bnew-session\b/.test(args.join(' ')),
    )).toBe(true);
  });

  it('rejects native Windows psmux detached team sessions when strict identity is unavailable', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mockedCalls.strictIdentityUnavailable = true;
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');

    await expect(createTeamSession('race-team', 0, 'C:\\repo'))
      .rejects.toThrow('tmux_server_identity_probe_unavailable');
    expect(mockedCalls.execFileArgs.some((args) =>
      /\b(?:start-server|new-session|new-window|split-window)\b/.test(args.join(' ')),
    )).toBe(false);
  });

  it('rejects native Windows psmux worker creation without strict tmux authority', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mockedCalls.strictIdentityUnavailable = true;
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');

    await expect(createTeamSession('race-team', 1, 'C:\\repo'))
      .rejects.toThrow('tmux_server_identity_probe_unavailable');
    expect(mockedCalls.execFileArgs.some((args) =>
      /\b(?:start-server|new-session|new-window|split-window)\b/.test(args.join(' ')),
    )).toBe(false);
  });

  it('rejects MSYS psmux team creation without strict tmux authority', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mockedCalls.strictIdentityUnavailable = true;
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');
    vi.stubEnv('MSYSTEM', 'MINGW64');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');

    await expect(createTeamSession('race-team', 1, '/c/repo'))
      .rejects.toThrow('tmux_server_identity_probe_unavailable');
    expect(mockedCalls.execFileArgs.some((args) =>
      /\b(?:start-server|new-session|new-window|split-window)\b/.test(args.join(' ')),
    )).toBe(false);
  });
});

describe('splitTeamWorkerPaneWithEvidence multiplexer routing (#3267)', () => {
  beforeEach(() => {
    mockedCalls.execFileArgs = [];
    mockedCalls.splitCount = 0;
    mockedCalls.newSplitStdouts = [];
    mockedCalls.tmuxSplitStdouts = [];
    mockedCalls.tmuxSplitError = null;
    mockedCalls.newWindowStdouts = [];
    mockedCalls.newWindowError = null;
    mockedCalls.freshServerAlive = false;
    mockedCalls.freshServerKillCount = 0;
    mockedCalls.freshSessionInventory = [];
    mockedCalls.nativeWindowInventory = [];
    mockedCalls.nativeWindowInventoryReads = [];
    mockedCalls.nativeWindowKillCount = 0;
    mockedCalls.nativeWindowIdOverride = null;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('creates a native cmux surface (not a tmux pane) for on-demand workers under cmux', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    vi.stubEnv('CMUX_WORKSPACE_ID', 'workspace-1');

    const paneId = (await splitTeamWorkerPaneWithEvidence('cmux-leader', 'right', '/tmp')).paneId;

    // A cmux surface id (UUID/token) — NOT a tmux "%N" pane id — so that
    // spawnWorkerInPane()/waitForShellReady() short-circuit instead of polling
    // tmux and timing out with worker_start_shell_not_ready.
    expect(paneId).toBe('cmux-worker-1');
    expect(paneId?.startsWith('%')).toBe(false);
    expect(mockedCalls.execFileArgs).toContainEqual(
      ['new-split', 'right', '--surface', 'cmux-leader', '--workspace', 'workspace-1'],
    );
    expect(mockedCalls.execFileArgs.some((args) => args[0] === 'split-window')).toBe(false);
  });

  it('preserves resources when tmux split lacks a server identity', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');

    const paneId = (await splitTeamWorkerPaneWithEvidence('%732', 'down', '/tmp')).paneId;

    expect(paneId).toBeNull();
    expect(mockedCalls.execFileArgs.some((args) => args.join(' ').includes('split-window'))).toBe(false);
    expect(mockedCalls.execFileArgs.some((args) => args[0] === 'new-split')).toBe(false);
  });

  it.skipIf(!supportsStrictTmuxFixture)('uses an original-server identity for tmux split effects', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');

    const evidence = await splitTeamWorkerPaneWithEvidence(
      '%732',
      'down',
      '/tmp',
      'tmux',
      {
        socket_path: strictSocketPath,
        server_pid: process.pid,
        process_started_at: strictProcessStartedAt!,
      },
    );

    expect(evidence).toMatchObject({
      commandSucceeded: true,
      provider: 'tmux',
      splitTarget: '%732',
      direction: 'down',
      paneId: '%501',
      tmuxServerIdentity: {
        socket_path: strictSocketPath,
        server_pid: process.pid,
        process_started_at: strictProcessStartedAt,
      },
    });
    expect(evidence.rawOutput).toMatch(/OMC_TMUX_GUARD_OK_/);
    const guardCall = mockedCalls.execFileArgs.find(args => args.includes('if-shell'));
    expect(guardCall).toBeDefined();
    expect(guardCall).toEqual(expect.arrayContaining(['-S', strictSocketPath]));
    const rawGuard = guardCall?.find(arg => arg.includes('split-window')) ?? '';
    expect(rawGuard).toContain('split-window');
    expect(rawGuard).toContain('%732');
  });

  it.skipIf(!supportsStrictTmuxFixture)('fails closed when tmux split output has no native pane identity', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.tmuxSplitStdouts.push('not-a-pane\n');

    const result = await splitTeamWorkerPaneWithEvidence('%732', 'right', '/tmp', 'tmux', {
      socket_path: strictSocketPath,
      server_pid: process.pid,
      process_started_at: strictProcessStartedAt!,
    });
    expect(result).toMatchObject({
      commandSucceeded: false,
      provider: 'tmux',
      splitTarget: '%732',
      direction: 'right',
      paneId: null,
    });
    expect(result.rawOutput).toContain('not-a-pane');
  });

  it.skipIf(!supportsStrictTmuxFixture)('preserves unknown when guarded tmux split execution rejects', async () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,1,1');
    vi.stubEnv('TMUX_PANE', '%732');
    vi.stubEnv('CMUX_SURFACE_ID', '');
    mockedCalls.tmuxSplitError = { stdout: '%orphan\n', stderr: 'transport interrupted', message: 'split failed' };

    await expect(splitTeamWorkerPaneWithEvidence('%732', 'down', '/tmp', 'tmux', {
      socket_path: strictSocketPath,
      server_pid: process.pid,
      process_started_at: strictProcessStartedAt!,
    })).resolves.toEqual({
      commandSucceeded: false,
      provider: 'tmux',
      splitTarget: '%732',
      direction: 'down',
      rawOutput: '',
      stderr: 'split failed',
      paneId: null,
      tmuxServerIdentity: undefined,
    });
  });

  it('retains successful cmux stdout when no surface identity can be parsed', async () => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('TMUX_PANE', '');
    vi.stubEnv('CMUX_SURFACE_ID', 'cmux-leader');
    vi.stubEnv('CMUX_WORKSPACE_ID', 'workspace-1');
    mockedCalls.newSplitStdouts.push('\n');

    await expect(splitTeamWorkerPaneWithEvidence('cmux-leader', 'right', '/tmp')).resolves.toEqual({
      commandSucceeded: true,
      provider: 'cmux',
      splitTarget: 'cmux-leader',
      direction: 'right',
      rawOutput: '\n',
      stderr: '',
      paneId: null,
    });
  });
});

describe('strictIdentityUnavailableError (issue #4192)', () => {
  it('names the missing darwin contained-fs addon and its build command', () => {
    const missing = new Error('The contained filesystem backend is unavailable at /pkg/native/contained-fs-darwin-arm64.node. Build it with node scripts/build-contained-fs.mjs (from the installed package directory) before running graph or team commands.');
    const error = strictIdentityUnavailableError('darwin', () => { throw missing; });
    expect(error.message).toMatch(/^tmux_server_identity_probe_unavailable: /);
    expect(error.message).toContain('contained-fs-darwin-arm64.node');
    expect(error.message).toContain('scripts/build-contained-fs.mjs');
    expect(error.cause).toBe(missing);
  });

  it('keeps the bare code when the darwin addon loads but the probe still fails', () => {
    const error = strictIdentityUnavailableError('darwin', () => ({}));
    expect(error.message).toBe('tmux_server_identity_probe_unavailable');
  });

  it('does not consult the addon on other platforms', () => {
    const loadNative = vi.fn(() => { throw new Error('should not load'); });
    expect(strictIdentityUnavailableError('win32', loadNative).message).toBe('tmux_server_identity_probe_unavailable');
    expect(loadNative).not.toHaveBeenCalled();
  });
});
