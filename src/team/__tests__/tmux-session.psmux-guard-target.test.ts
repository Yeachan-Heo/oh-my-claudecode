/**
 * The guard of a tmux command on native psmux (#6619). The fake below routes as psmux 3.4.0 does: an `if-shell` with
 * the name of a session reaches its server, one without a target or with a pane or window id does not, and
 * `display-message` finds the owner of an id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TmuxServerIdentity } from '../types.js';

const psmux = vi.hoisted(() => ({
  calls: [] as string[][],
  sessions: {} as Record<string, string[]>,
  startedAt: '',
}));

vi.mock('../team-owner-epoch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-owner-epoch.js')>()),
  currentStrictProcessStartIdentity: () => psmux.startedAt,
  observeProcessIdentity: () => 'matching',
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxCmdAsync: vi.fn(async (rawArgs: string[]) => {
      const args = rawArgs.slice(2);
      psmux.calls.push(args);
      const target = args[args.indexOf('-t') + 1]!;
      if (args.includes('#{window_width}')) return { stdout: '80\n', stderr: '' };
      if (args.at(-1) === '#{pid}') return { stdout: `${process.pid}\n`, stderr: '' };
      if (args[0] === 'display-message') {
        const owners = Object.keys(psmux.sessions).filter((name) => psmux.sessions[name]!.includes(target));
        if (owners.length !== 1) throw new Error(`psmux: can't find pane: ${target}`);
        return { stdout: `${owners[0]}\n`, stderr: '' };
      }
      if (args[0] !== 'if-shell') throw new Error(`unexpected command: ${args.join(' ')}`);
      const named = args[1] === '-t';
      if (!named || !(target in psmux.sessions)) {
        return { stdout: '', stderr: `if-shell: no server running on session '${named ? target : 'default'}' (running without format expansion)` };
      }
      return { stdout: `${args[4]!.match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)![0]}\n`, stderr: '' };
    }),
  };
});

import { applyMainVerticalLayout, sendTeamPaneKey } from '../tmux-session.js';

const identity: TmuxServerIdentity = {
  socket_path: '/tmp/psmux-guard.sock',
  server_pid: process.pid,
  process_started_at: 'win32:638878752000000000',
};
const guards = () => psmux.calls.filter((args) => args[0] === 'if-shell');

describe('the guard of a tmux command on native psmux', () => {
  beforeEach(() => {
    psmux.calls = [];
    psmux.startedAt = identity.process_started_at;
    psmux.sessions = { 'omc-team-demo': ['%1', '%2', '@1'], other: ['%7'] };
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    for (const name of ['TMUX', 'MSYSTEM', 'MINGW_PREFIX']) vi.stubEnv(name, '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('names the session of a worker pane, so that the key is sent', async () => {
    await sendTeamPaneKey('%2', 'Enter', identity);
    expect(guards()).toHaveLength(1);
    expect(guards()[0]!.slice(0, 3)).toEqual(['if-shell', '-t', 'omc-team-demo']);
    expect(guards()[0]![4]).toContain("'send-keys' '-t' '%2' 'Enter'");
  });

  it('sends nothing to a pane that no session or more than one session has', async () => {
    await expect(sendTeamPaneKey('%9', 'Enter', identity)).rejects.toThrow('tmux_server_guard_failed');
    psmux.sessions.other!.push('%2');
    await expect(sendTeamPaneKey('%2', 'Enter', identity)).rejects.toThrow('tmux_server_guard_failed');
    expect(guards().map((args) => args[1] === '-t')).toEqual([false, false]);
  });

  it('gives tmux no target, and asks it for no session', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    psmux.startedAt = 'linux:01234567-89ab-cdef-0123-456789abcdef:1';
    // The fake answers as psmux does, so the key itself is refused here.
    await expect(sendTeamPaneKey('%2', 'Enter', { ...identity, process_started_at: psmux.startedAt })).rejects.toThrow('tmux_server_guard_failed');
    expect(guards()).toHaveLength(1);
    expect(guards()[0]![1]).not.toBe('-t');
    expect(psmux.calls.flat()).not.toContain('#{session_name}');
  });

  it.each(['omc-team-demo', '=omc-team-demo:', 'omc-team-demo:0', '@1'])('names the session of the team target %s', async (target) => {
    await applyMainVerticalLayout(target, { tmuxServerIdentity: identity });
    expect(guards().map((args) => args.slice(0, 3))).toEqual(Array(2).fill(['if-shell', '-t', 'omc-team-demo']));
  });
});
