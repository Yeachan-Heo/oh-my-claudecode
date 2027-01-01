/**
 * The tmux adapter of the panel quota wait on native Windows (providerIdentity and providerRunning in tmux-detector.ts), and
 * one wait run through that adapter. tmux is replaced by the mocked tmux-utils wrappers and Win32_Process by a mocked
 * execFileSync; the platform is set to win32 for each test. Native Windows has no process groups: the program in a pane is
 * the one direct child of the pane's root process, and a shell in the pane is sent the key only when its one child is the
 * provider, or a process below that child, and the provider is a program claude.exe, node running npm's cli.js, or a cmd or
 * PowerShell line running the claude shim. A word elsewhere in a command line (a folder, a user or a file named claude) is not
 * the provider.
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

// Rows of the process table: "<pid>|<parent pid>|<start ticks>|<creation ticks>|<name>|<command line>". Here the creation
// ticks equal the start ticks; a row without start ticks has empty ticks. The pane root 4242 (parent 100)
// started at 7000; 5000 is unrelated, its parent is not listed.
const ROOT = '4242|100|7000|7000|pwsh.exe|pwsh';
const UNRELATED = '5000|1|9|9|explorer.exe|explorer';
const PROVIDER = '4243|4242|1795000000123|1795000000123|claude.exe|claude --resume';
const PROVIDER_SCRIPT = '4243|4242|1795000000123|1795000000123|cmd.exe|cmd.exe /d /s /c ""C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd" --resume"';
const NODE_CLI = '4243|4242|1795000000123|1795000000123|node.exe|"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"';
const BACKGROUND_JOB = '4243|4242|1795000000123|1795000000123|notepad.exe|notepad notes.txt';
const CMD_ROOT = '4242|100|7000|7000|cmd.exe|C:\\WINDOWS\\system32\\cmd.exe';
// The rows a worker launch leaves below its pane's shell on native Windows. The pane runs launch.cmd, so the runtime CLI is its
// child; the runtime CLI starts a supervising cmd (launch.cmd in omc-provider-*), which runs the provider line from its
// environment in an inner cmd, and that cmd runs npm's claude.cmd shim, so the provider's node is the inner cmd's child. After
// the provider exits, the supervisor holds with a ping. `parent` starts the runtime CLI, `base` is its PID.
function launchRows(parent: number, base: number) {
  return {
    runtime: `${base}|${parent}|7100|7100|node.exe|"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\.claude\\plugins\\cache\\omc\\oh-my-claudecode\\bridge\\runtime-cli.cjs" --worker-launch`,
    supervisor: `${base + 1}|${base}|7200|7200|cmd.exe|C:\\WINDOWS\\System32\\cmd.exe /d /v:off /s /c ""C:\\Users\\u\\AppData\\Local\\Temp\\omc-provider-Ab3dEf\\launch.cmd""`,
    inner: `${base + 2}|${base + 1}|7300|7300|cmd.exe|C:\\WINDOWS\\System32\\cmd.exe /d /v:off /s /c "set "_OMC_PL_0F1E2D3C4B5A6978=" & %_OMC_PL_0F1E2D3C4B5A6978%"`,
    provider: `${base + 3}|${base + 2}|7400|7400|node.exe|"C:\\Program Files\\nodejs\\node.exe"  "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" --resume`,
    hold: `${base + 4}|${base + 1}|7500|7500|PING.EXE|C:\\WINDOWS\\system32\\PING.EXE -n 3600 127.0.0.1`,
  };
}
// The same launch from a pwsh pane: pwsh runs launch.cmd through a cmd.exe that is the pane root's only child.
const PWSH_LAUNCHER = '4243|4242|7050|7050|cmd.exe|C:\\WINDOWS\\system32\\cmd.exe /d /s /c ".omc\\state\\team\\t\\workers\\worker-1\\launch-attempts\\a1\\launch.cmd"';
const table = (...rows: string[]): string => `0|0||||\n${rows.join('\n')}\n`;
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
      processTable = table(ROOT, PROVIDER, '4244|4242|1795000000456|1795000000456|node.exe|node worker.js');
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when the only child is older than the pane root: a PID that a process reused is not the pane\'s program', () => {
      processTable = table(ROOT, '4243|4242|1000|1000|claude.exe|claude');
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when the child start time is not reported', () => {
      processTable = table(ROOT, '4243|4242|||claude.exe|claude');
      expect(panelQuotaTmux.providerIdentity(PANE)).toBeNull();
    });

    it('is null when a second child has no start time, since that row may be a child too', () => {
      processTable = table(ROOT, PROVIDER, '4244|4242|||node.exe|node');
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
      processTable = table(ROOT, '4243|4242|1795000000456|1795000000456|claude.exe|claude --resume');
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

    it('a cmd pane whose one child is a worker launch runs the provider under it: true', () => {
      paneAnswers('cmd');
      const rows = launchRows(4242, 4243);
      processTable = table(CMD_ROOT, rows.runtime, rows.supervisor, rows.inner, rows.provider);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
    });

    it('a pwsh pane whose launch goes through a cmd launcher runs the provider below the launcher and the supervisor: true', () => {
      const rows = launchRows(4243, 4244);
      processTable = table(ROOT, PWSH_LAUNCHER, rows.runtime, rows.supervisor, rows.inner, rows.provider);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(true);
    });

    it('a cmd pane whose provider exited while the supervisor holds with a ping has no provider: false', () => {
      paneAnswers('cmd');
      const rows = launchRows(4242, 4243);
      processTable = table(CMD_ROOT, rows.runtime, rows.supervisor, rows.hold);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a cmd pane with only the runtime CLI, before the provider starts, has no provider: false', () => {
      paneAnswers('cmd');
      processTable = table(CMD_ROOT, launchRows(4242, 4243).runtime);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a worker launch with a process below it that has no start time is not told apart: null', () => {
      paneAnswers('cmd');
      const rows = launchRows(4242, 4243);
      processTable = table(CMD_ROOT, rows.runtime, '4244|4243|||cmd.exe|C:\\WINDOWS\\System32\\cmd.exe /d /v:off /s /c "x"');
      expect(panelQuotaTmux.providerRunning(PANE)).toBeNull();
    });

    it('a single child that names claude only in a path, a file or a user name is not the provider: false', () => {
      processTable = table(ROOT, '4243|4242|1795000000456|1795000000456|notepad.exe|notepad "C:\\Users\\u\\CLAUDE.md"');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
      processTable = table(ROOT, '4243|4242|1795000000456|1795000000456|node.exe|"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\claude-mem\\worker.js"');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
      processTable = table(ROOT, '4243|4242|1795000000456|1795000000456|python.exe|"C:\\Users\\Claude\\AppData\\Local\\Programs\\python.exe" -m http.server');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell whose one child is a background job that is not the provider has no provider: false', () => {
      processTable = table(ROOT, BACKGROUND_JOB);
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell with the provider and another child is not running only the provider: false', () => {
      processTable = table(ROOT, PROVIDER, '4244|4242|1795000000456|1795000000456|node.exe|node worker.js');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell whose only child is older than it is a reused PID, not its child: false', () => {
      processTable = table(ROOT, '4243|4242|1000|1000|claude.exe|claude');
      expect(panelQuotaTmux.providerRunning(PANE)).toBe(false);
    });

    it('a shell with a child whose start time is not reported is not told apart: null', () => {
      processTable = table(ROOT, '4243|4242|||claude.exe|claude');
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

    it('a cmd pane running a worker launch gets the key at the reset: two send-keys to its pane', async () => {
      paneAnswers('cmd');
      const rows = launchRows(4242, 4243);
      const running = table(CMD_ROOT, rows.runtime, rows.supervisor, rows.inner, rows.provider);
      const { state } = await waitThrough(running, running);
      expect(sendKeys()).toEqual([['send-keys', '-t', '%7', '-l', '--', 'continue'], ['send-keys', '-t', '%7', 'Enter']]);
      expect(state.panes[KEY_A]?.state).toBe('resumed');
    });

    it('a cmd pane whose provider exited during the wait gets no key, and the wait ends', async () => {
      paneAnswers('cmd');
      const rows = launchRows(4242, 4243);
      const { state } = await waitThrough(
        table(CMD_ROOT, rows.runtime, rows.supervisor, rows.inner, rows.provider),
        table(CMD_ROOT, rows.runtime, rows.supervisor, rows.hold),
      );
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
