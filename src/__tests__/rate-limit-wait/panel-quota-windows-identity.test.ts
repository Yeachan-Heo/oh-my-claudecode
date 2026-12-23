/**
 * The tmux adapter of the panel quota wait on native Windows (providerIdentity and providerRunning in tmux-detector.ts), and
 * one wait run through that adapter. tmux is replaced by the mocked tmux-utils wrappers and Win32_Process by a mocked
 * execFileSync; the platform is set to win32 for each test. Native Windows has no process groups: the program in a pane is
 * the one direct child of the pane's root process, and a shell in the pane is sent the key only when its one child is the
 * provider or a script that starts it (a child named claude, or a command line that names claude).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { panelQuotaTmux } from '../../features/rate-limit-wait/tmux-detector.js';
import { runPanelQuotaPass, type PanelQuotaDeps, type PanelState } from '../../features/rate-limit-wait/panel-quota-wait.js';
import type { TmuxPane } from '../../features/rate-limit-wait/types.js';
import { BASE_MS, ERR_1308, H, KEY_A, ON, PANE_A, exhausted5h, screen, world } from './panel-quota-wait-fixtures.js';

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
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');

// Rows of the process table: "<pid>|<parent pid>|<start ticks>|<name>|<command line>". The pane root 4242 (parent 100)
// started at 7000; 5000 is unrelated, its parent is not listed.
const ROOT = '4242|100|7000|pwsh.exe|pwsh';
const UNRELATED = '5000|1|9|explorer.exe|explorer';
const PROVIDER = '4243|4242|1795000000123|claude.exe|claude --resume';
const PROVIDER_SCRIPT = '4243|4242|1795000000123|cmd.exe|cmd.exe /d /s /c ""C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd" --resume"';
const NODE_CLI = '4243|4242|1795000000123|node.exe|"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"';
const BACKGROUND_JOB = '4243|4242|1795000000123|notepad.exe|notepad notes.txt';
const table = (...rows: string[]): string => `0|0|||\n${rows.join('\n')}\n`;
const failure = (): Error => Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' });

// What the next Win32_Process read returns; an Error makes that read fail.
let processTable: string | Error = '';

/** Answers the pane's display-message queries: the pane root is 4242, and the pane runs `current` (its pane_current_command). */
function paneAnswers(current: string): void {
  vi.mocked(tmuxExec).mockImplementation((args) => {
    const list = args as string[];
    if (list[0] !== 'display-message') return '';
    return list[list.length - 1].includes('pane_current_command') ? `0 4242 ${current}\n` : '0 4242\n';
  });
}

const sendKeys = (): string[][] =>
  vi.mocked(tmuxExec).mock.calls.map((call) => call[0] as string[]).filter((args) => args[0] === 'send-keys');

describe('panel quota wait on native Windows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tmuxSpawn).mockReturnValue({ status: 0 } as never);
    vi.mocked(tmuxExec).mockReset();
    paneAnswers('pwsh');
    vi.mocked(execFileSync).mockReset();
    vi.mocked(execFileSync).mockImplementation(() => {
      if (processTable instanceof Error) throw processTable;
      return processTable;
    });
    processTable = '';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });

  afterEach(() => {
    if (REAL_PLATFORM) Object.defineProperty(process, 'platform', REAL_PLATFORM);
  });

  describe('providerIdentity', () => {
    it('is the one direct child of the pane root, as pid and start ticks, read through one Win32_Process call and no ps', () => {
      processTable = table(ROOT, PROVIDER, UNRELATED);
      expect(panelQuotaTmux.providerIdentity(PANE)).toBe('4243:1795000000123');
      expect(vi.mocked(execFileSync).mock.calls).toHaveLength(1);
      expect(vi.mocked(execFileSync).mock.calls[0][0]).toBe('powershell');
      expect(vi.mocked(execFileSync).mock.calls[0][1]).toContain('-NoProfile');
    });

    it('is null when the pane root has no child: the program cannot be named, so no wait starts', () => {
      processTable = table(ROOT, UNRELATED);
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when the pane root has two children', () => {
      processTable = table(ROOT, PROVIDER, '4244|4242|1795000000456|node.exe|node worker.js');
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when the only child is older than the pane root: a PID that a process reused is not the pane\'s program', () => {
      processTable = table(ROOT, '4243|4242|1000|claude.exe|claude');
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when the child start time is not reported', () => {
      processTable = table(ROOT, '4243|4242||claude.exe|claude');
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when a second child has no start time, since that row may be a child too', () => {
      processTable = table(ROOT, PROVIDER, '4244|4242||node.exe|node');
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when the pane root is not in the table', () => {
      processTable = table(UNRELATED, PROVIDER);
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when the process table cannot be read: a failed call, or garbled output', () => {
      processTable = failure();
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
      processTable = 'Access denied\n';
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('differs when the child with the same PID has another start time: the wait is bound to that incarnation', () => {
      processTable = table(ROOT, PROVIDER);
      const first = panelQuotaTmux.providerIdentity(PANE);
      processTable = table(ROOT, '4243|4242|1795000000456|claude.exe|claude --resume');
      const second = panelQuotaTmux.providerIdentity(PANE);
      expect(first).toBe('4243:1795000000123');
      expect(second).toBe('4243:1795000000456');
    });
  });

  describe('providerRunning', () => {
    it('a shell with no child has exited: false', () => {
      processTable = table(ROOT, UNRELATED);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
      expect(vi.mocked(execFileSync).mock.calls[0][0]).toBe('powershell');
    });

    it('a shell whose one child is the provider runs: true', () => {
      processTable = table(ROOT, PROVIDER);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
    });

    it('a shell whose one child is a script that starts the provider (a claude.cmd shim) runs: true', () => {
      processTable = table(ROOT, PROVIDER_SCRIPT);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
    });

    it('a shell whose one child is node running the provider\'s cli.js runs: true', () => {
      processTable = table(ROOT, NODE_CLI);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
    });

    it('a shell whose one child is a background job that is not the provider has no provider: false', () => {
      processTable = table(ROOT, BACKGROUND_JOB);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell with the provider and another child is not running only the provider: false', () => {
      processTable = table(ROOT, PROVIDER, '4244|4242|1795000000456|node.exe|node worker.js');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell whose only child is older than it is a reused PID, not its child: false', () => {
      processTable = table(ROOT, '4243|4242|1000|claude.exe|claude');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell with a child whose start time is not reported is not told apart: null', () => {
      processTable = table(ROOT, '4243|4242||claude.exe|claude');
      expect(panelQuotaTmux.providerRunning(PANE)).toBeNull();
    });

    it('a shell that is not in the process table is not told apart: null', () => {
      processTable = table(UNRELATED, PROVIDER);
      expect(panelQuotaTmux.providerRunning(PANE)).toBeNull();
    });

    it('a shell whose process table cannot be read is not told apart: null', () => {
      processTable = failure();
      expect(panelQuotaTmux.providerRunning(PANE)).toBeNull();
    });

    it('a program in the pane that is not a shell runs in the foreground: true, through the identity check', () => {
      paneAnswers('node.exe');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
      expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
    });
  });

  describe('one wait run through the adapter', () => {
    // A wait begins while the provider runs in the pane, bound to the process table `startTable`. At the reset a pass runs
    // with `resetTable` (an Error makes that read fail) while the pane's program is the shell.
    async function waitThrough(startTable: string, resetTable: string | Error) {
      const w = world({ panes: [PANE_A], screens: { '%7': screen(ERR_1308) }, readingValue: exhausted5h(BASE_MS + H) });
      const deps: PanelQuotaDeps = {
        ...w.deps,
        providerRunning: (pane) => panelQuotaTmux.providerRunning(pane as TmuxPane),
        providerIdentity: (pane) => panelQuotaTmux.providerIdentity(pane as TmuxPane),
        sendContinue: (pane) => panelQuotaTmux.sendContinue(pane as TmuxPane),
      };
      const state: PanelState = { panes: {} };
      processTable = startTable;
      await runPanelQuotaPass(state, deps, ON);
      expect(state.panes[KEY_A]?.state).toBe('waiting_quota');
      w.clock.now = BASE_MS + 2 * H;
      processTable = resetTable;
      await runPanelQuotaPass(state, deps, ON);
      return { w, state };
    }

    it('the provider started by a script gets the key: two send-keys, the text and then Enter, to its pane', async () => {
      const { state } = await waitThrough(table(ROOT, PROVIDER_SCRIPT), table(ROOT, PROVIDER_SCRIPT));
      expect(sendKeys()).toEqual([['send-keys', '-t', '%7', '-l', '--', 'continue'], ['send-keys', '-t', '%7', 'Enter']]);
      expect(state.panes[KEY_A]?.state).toBe('resumed');
    });

    it('the provider itself gets the key: two send-keys, the text and then Enter, to its pane', async () => {
      await waitThrough(table(ROOT, PROVIDER), table(ROOT, PROVIDER));
      expect(sendKeys()).toHaveLength(2);
    });

    it('an empty shell gets no key, and the wait ends', async () => {
      const { w, state } = await waitThrough(table(ROOT, PROVIDER), table(ROOT, UNRELATED));
      expect(sendKeys()).toEqual([]);
      expect(state.panes[KEY_A]?.state).toBe('resumed');
      expect(w.log.some((text) => /no longer runs in the pane; no keys sent/.test(text))).toBe(true);
    });

    it('a background job of the shell that is not the provider gets no key', async () => {
      const { state } = await waitThrough(table(ROOT, PROVIDER), table(ROOT, BACKGROUND_JOB));
      expect(sendKeys()).toEqual([]);
      expect(state.panes[KEY_A]?.state).toBe('resumed');
    });

    it('a process table that cannot be read at the reset holds the wait with no key', async () => {
      const { state } = await waitThrough(table(ROOT, PROVIDER), failure());
      expect(sendKeys()).toEqual([]);
      expect(state.panes[KEY_A]?.state).toBe('waiting_quota');
    });
  });
});
