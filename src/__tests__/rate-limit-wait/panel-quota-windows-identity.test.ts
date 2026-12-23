/**
 * The tmux adapter of the panel quota wait on native Windows (providerIdentity and providerRunning in tmux-detector.ts).
 * tmux is replaced by the mocked tmux-utils wrappers and Win32_Process by a mocked execFileSync; the platform is set to
 * win32 for each test. Native Windows has no process groups: the program in a pane is the one direct child of the pane's
 * root process, and a shell in the pane is sent a key only when it has no child.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { panelQuotaTmux } from '../../features/rate-limit-wait/tmux-detector.js';
import type { TmuxPane } from '../../features/rate-limit-wait/types.js';

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return { ...actual, tmuxExec: vi.fn(), tmuxSpawn: vi.fn() };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn() };
});

import { execFileSync } from 'node:child_process';
import { tmuxExec, tmuxSpawn } from '../../cli/tmux-utils.js';

const PANE = { id: '%7', session: 'omc-team-a', windowIndex: 0, paneIndex: 1 } as TmuxPane;
// Pane root 4242 (parent 100) started at 7000; its one child 4243 started later; 5000 is unrelated.
const TABLE = '0 0\n4242 100 7000\n4243 4242 1795000000123\n5000 1 9\n';
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');

describe('panel quota wait on native Windows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tmuxSpawn).mockReturnValue({ status: 0 } as never);
    vi.mocked(tmuxExec).mockReset();
    vi.mocked(execFileSync).mockReset();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });

  afterEach(() => {
    if (REAL_PLATFORM) Object.defineProperty(process, 'platform', REAL_PLATFORM);
  });

  describe('providerIdentity', () => {
    it('is the one direct child of the pane root, as pid and start ticks, read through one Win32_Process call and no ps', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242\n');
      vi.mocked(execFileSync).mockReturnValueOnce(TABLE);
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBe('4243:1795000000123');
      expect(vi.mocked(execFileSync).mock.calls).toHaveLength(1);
      expect(vi.mocked(execFileSync).mock.calls[0][0]).toBe('powershell');
      expect(vi.mocked(execFileSync).mock.calls[0][1]).toContain('-NoProfile');
    });

    it('is null when the pane root has no child: the program cannot be named, so no wait starts', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242\n');
      vi.mocked(execFileSync).mockReturnValueOnce('0 0\n4242 100 7000\n5000 1 9\n');
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBeNull();
    });

    it('is null when the pane root has two children', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242\n');
      vi.mocked(execFileSync).mockReturnValueOnce('0 0\n4242 100 7000\n4243 4242 1795000000123\n4244 4242 1795000000456\n');
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBeNull();
    });

    it('is null when the only child is older than the pane root: a PID that a process reused is not the pane\'s program', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242\n');
      vi.mocked(execFileSync).mockReturnValueOnce('0 0\n4242 100 7000\n4243 4242 1000\n');
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBeNull();
    });

    it('is null when the child start time is not reported', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242\n');
      vi.mocked(execFileSync).mockReturnValueOnce('0 0\n4242 100 7000\n4243 4242\n');
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBeNull();
    });

    it('is null when the process table cannot be read: a failed call, a timed-out call, or garbled output', () => {
      vi.mocked(tmuxExec).mockReturnValue('0 4242\n');
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' }); });
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBeNull();
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }); });
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBeNull();
      vi.mocked(execFileSync).mockReturnValueOnce('Access denied\n');
      expect(panelQuotaTmux.providerIdentity?.(PANE)).toBeNull();
    });

    it('differs when the child with the same PID has another start time: the wait is bound to that incarnation', () => {
      vi.mocked(tmuxExec).mockReturnValue('0 4242\n');
      vi.mocked(execFileSync)
        .mockReturnValueOnce('0 0\n4242 100 7000\n4243 4242 1795000000123\n')
        .mockReturnValueOnce('0 0\n4242 100 7000\n4243 4242 1795000000456\n');
      const first = panelQuotaTmux.providerIdentity?.(PANE);
      const second = panelQuotaTmux.providerIdentity?.(PANE);
      expect(first).toBe('4243:1795000000123');
      expect(second).toBe('4243:1795000000456');
    });
  });

  describe('providerRunning', () => {
    it('a shell in the pane with no child is not running: the key goes to it', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242 pwsh\n');
      vi.mocked(execFileSync).mockReturnValueOnce('0 0\n4242 100 7000\n5000 1 9\n');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
      expect(vi.mocked(execFileSync).mock.calls[0][0]).toBe('powershell');
    });

    it('a shell in the pane with a child runs a wrapper script or the provider: the wait holds, no key', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242 cmd.exe\n');
      vi.mocked(execFileSync).mockReturnValueOnce(TABLE);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
    });

    it('a shell whose only child is older than it is a reused PID, not its child: the key goes to it', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242 pwsh\n');
      vi.mocked(execFileSync).mockReturnValueOnce('0 0\n4242 100 7000\n4243 4242 1000\n');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell whose process table cannot be read is not told apart: null', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242 pwsh\n');
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' }); });
      expect(panelQuotaTmux.providerRunning(PANE)).toBeNull();
    });

    it('a program in the pane that is not a shell runs in the foreground: the key goes to it, through the identity check', () => {
      vi.mocked(tmuxExec).mockReturnValueOnce('0 4242 node.exe\n');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
      expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
    });
  });
});
