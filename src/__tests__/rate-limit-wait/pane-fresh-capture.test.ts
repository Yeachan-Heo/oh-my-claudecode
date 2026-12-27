/**
 * Regression tests for pane-fresh-capture.ts
 *
 * Verifies delta-only pane tail capture: only lines newly appended since the
 * last scan are returned. Stale scrollback is suppressed to prevent false
 * keyword alerts after blockers are resolved.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs');
vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return { ...actual, tmuxExec: vi.fn() };
});

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmuxExec } from '../../cli/tmux-utils.js';
import {
  getNewPaneTail,
  getPaneHistorySize,
  resetPaneTailPositions,
} from '../../features/rate-limit-wait/pane-fresh-capture.js';

const STATE_DIR = '/project/.omc/state';
const PANE_ID = '%5';

/** Set up fs mock so state file does not exist. */
function noStateFile(): void {
  vi.mocked(existsSync).mockReturnValue(false);
}

/** Set up fs mock so state file contains the given pane positions. */
function withStateFile(positions: Record<string, number>): void {
  vi.mocked(existsSync).mockReturnValue(true);
  vi.mocked(readFileSync as any).mockReturnValue(JSON.stringify(positions));
}

/** Queue tmuxExec to return history_size then (optionally) captured lines. */
function mockHistorySize(size: number, captureOutput = ''): void {
  vi.mocked(tmuxExec)
    .mockReturnValueOnce(`${size}\n`)   // display-message #{history_size}
    .mockReturnValueOnce(captureOutput); // capture-pane
}

describe('pane-fresh-capture', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(mkdirSync).mockReturnValue(undefined);
    vi.mocked(writeFileSync).mockReturnValue(undefined);
  });

  describe('getNewPaneTail — invalid pane ID', () => {
    it('returns empty string immediately without touching tmux', () => {
      const invalidIds = [
        '',
        'abc',
        '%',
        '; rm -rf /',
        '%0; echo hacked',
        '$(whoami)',
        '%0`id`',
        '../etc/passwd',
      ];

      for (const id of invalidIds) {
        const result = getNewPaneTail(id, STATE_DIR, 15);
        expect(result).toBe('');
        expect(tmuxExec).not.toHaveBeenCalled();
        vi.clearAllMocks();
      }
    });
  });

  describe('getNewPaneTail — terminated / unavailable pane', () => {
    it('returns empty string when history_size query throws', () => {
      vi.mocked(tmuxExec).mockImplementation(() => {
        throw new Error('no server running');
      });
      noStateFile();

      const result = getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(result).toBe('');
    });

    it('returns empty string when history_size is non-numeric', () => {
      vi.mocked(tmuxExec).mockReturnValue('');
      noStateFile();

      const result = getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(result).toBe('');
    });

    it('does not replay stale content from a terminated pane', () => {
      // Pane existed before (has stored position), but is now gone.
      withStateFile({ [PANE_ID]: 100 });
      vi.mocked(tmuxExec).mockImplementation(() => {
        throw new Error('pane %5 not found');
      });

      const result = getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(result).toBe('');
      // capture-pane must not be called when pane is gone
      expect(tmuxExec).toHaveBeenCalledTimes(1);
    });
  });

  describe('getNewPaneTail — first scan (no prior state)', () => {
    it('returns a bounded tail for initial context', () => {
      const tail = 'line A\nline B\nline C\n';
      noStateFile();
      mockHistorySize(100, tail);

      const result = getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(result).toBe(tail);
    });

    it('passes correct -S offset to capture-pane on first scan', () => {
      noStateFile();
      mockHistorySize(200, 'output\n');

      getNewPaneTail(PANE_ID, STATE_DIR, 10);

      const captureCall = vi.mocked(tmuxExec).mock.calls[1];
      expect(captureCall[0]).toContain('-S');
      expect(captureCall[0]).toContain('-10');
    });

    it('persists the current history_size after first scan', () => {
      noStateFile();
      mockHistorySize(42, 'tail\n');

      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(writeFileSync).toHaveBeenCalled();
      const written = JSON.parse(
        vi.mocked(writeFileSync).mock.calls[0][1] as string,
      ) as Record<string, number>;
      expect(written[PANE_ID]).toBe(42);
    });
  });

  describe('getNewPaneTail — subsequent scans (stale pane)', () => {
    it('returns empty string when no new lines since last scan', () => {
      withStateFile({ [PANE_ID]: 100 });
      // history_size unchanged — same value as stored
      vi.mocked(tmuxExec).mockReturnValueOnce('100\n');

      const result = getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(result).toBe('');
    });

    it('captures the visible tail even when history_size is unchanged', () => {
      withStateFile({ [PANE_ID]: 100 });
      vi.mocked(tmuxExec).mockReturnValueOnce('100\n').mockReturnValueOnce('');

      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      // display-message plus capture-pane: viewport changes do not move history_size
      expect(tmuxExec).toHaveBeenCalledTimes(2);
    });

    it('still updates the stored position even when stale', () => {
      withStateFile({ [PANE_ID]: 100 });
      // Capture must succeed here: a failed capture keeps the saved state (see the failed-capture test).
      vi.mocked(tmuxExec).mockReturnValueOnce('100\n').mockReturnValueOnce('screen\n');

      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(writeFileSync).toHaveBeenCalled();
    });
  });

  describe('getNewPaneTail — subsequent scans (fresh output)', () => {
    it('returns only new lines since last scan', () => {
      const newContent = 'error: TS5055 found\n2 failed\n';
      withStateFile({ [PANE_ID]: 100 });
      mockHistorySize(102, newContent);

      const result = getNewPaneTail(PANE_ID, STATE_DIR, 15);

      expect(result).toBe(newContent);
    });

    it('caps returned lines at maxLines even when delta is larger', () => {
      withStateFile({ [PANE_ID]: 0 });
      // 200 new lines written since last scan
      mockHistorySize(200, 'capped output\n');

      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      const captureCall = vi.mocked(tmuxExec).mock.calls[1];
      // Should request at most 15 lines, not 200
      expect(captureCall[0]).toContain('-15');
      expect(captureCall[0]).not.toContain('-200');
    });

    it('updates stored position to current history_size', () => {
      withStateFile({ [PANE_ID]: 50 });
      mockHistorySize(65, 'new lines\n');

      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      const written = JSON.parse(
        vi.mocked(writeFileSync).mock.calls[0][1] as string,
      ) as Record<string, number>;
      expect(written[PANE_ID]).toBe(65);
    });

    it('preserves positions for other panes in state', () => {
      withStateFile({ [PANE_ID]: 10, '%9': 77 });
      mockHistorySize(25, 'delta\n');

      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      const written = JSON.parse(
        vi.mocked(writeFileSync).mock.calls[0][1] as string,
      ) as Record<string, number>;
      expect(written['%9']).toBe(77);
      expect(written[PANE_ID]).toBe(25);
    });
  });

  it('resets saved cursors so unchanged blocked output is captured again', () => {
    withStateFile({ [PANE_ID]: 100 });

    resetPaneTailPositions(STATE_DIR);

    expect(JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string)).toEqual({});
    vi.mocked(readFileSync as any).mockReturnValue('{}');
    mockHistorySize(100, 'Rate limit reached\n');
    expect(getNewPaneTail(PANE_ID, STATE_DIR, 15)).toBe('Rate limit reached\n');
  });

  describe('getPaneHistorySize', () => {
    it('returns numeric history size on success', () => {
      vi.mocked(tmuxExec).mockReturnValue('  137  \n');

      const result = getPaneHistorySize('%3');

      expect(result).toBe(137);
      expect(tmuxExec).toHaveBeenCalledWith(
        ['display-message', '-t', '%3', '-p', '#{pane_dead} #{history_size}'],
        expect.objectContaining({ timeout: 3000 }),
      );
    });

    it('returns null when tmuxExec throws', () => {
      vi.mocked(tmuxExec).mockImplementation(() => {
        throw new Error('no tmux');
      });

      expect(getPaneHistorySize('%3')).toBeNull();
    });

    it('returns null when tmux reports the pane as dead', () => {
      vi.mocked(tmuxExec).mockReturnValue('1 137\n');

      expect(getPaneHistorySize('%3')).toBeNull();
    });

    it('parses history size when tmux reports a live pane', () => {
      vi.mocked(tmuxExec).mockReturnValue('0 137\n');

      expect(getPaneHistorySize('%3')).toBe(137);
    });

    it('returns null for non-numeric output', () => {
      vi.mocked(tmuxExec).mockReturnValue('not-a-number');

      expect(getPaneHistorySize('%3')).toBeNull();
    });

    it('returns null for negative output', () => {
      vi.mocked(tmuxExec).mockReturnValue('-1');

      expect(getPaneHistorySize('%3')).toBeNull();
    });

    it('rejects pane targets that are not pane IDs without calling tmux', () => {
      for (const id of ['', '0', 'other-session:0.0']) {
        expect(getPaneHistorySize(id)).toBeNull();
      }
      expect(tmuxExec).not.toHaveBeenCalled();
    });
  });

  describe('getNewPaneTail — fresh output that leaves history_size unchanged', () => {
    // In-memory state file, so consecutive scans see what the previous scan saved.
    let stateFile: string | undefined;
    const VIEWPORT = { detectViewportChanges: true };

    /** Route tmux calls: display-message reports history_size, capture-pane returns the screen. */
    function fakePane(historySize: number, screen: string): void {
      vi.mocked(tmuxExec).mockImplementation((args: string[]) =>
        args[0] === 'display-message' ? `0 ${historySize}\n` : screen,
      );
    }

    beforeEach(() => {
      stateFile = undefined;
      vi.mocked(existsSync).mockImplementation(() => stateFile !== undefined);
      vi.mocked(readFileSync as any).mockImplementation(() => stateFile ?? '');
      vi.mocked(writeFileSync).mockImplementation((_path: unknown, data: unknown) => {
        stateFile = String(data);
      });
    });

    it('returns a rate-limit prompt drawn in the viewport while history_size stays at 0', () => {
      fakePane(0, 'line one\nline two\n');
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT)).toContain('line two');

      fakePane(0, 'line one\nline two\nRate limit reached\n');
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT)).toContain('Rate limit reached');
    });

    it('returns new output after the scrollback saturates at history-limit', () => {
      fakePane(2000, 'old one\nold two\n');
      getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT);

      fakePane(2000, 'old two\nold three\nRate limit reached\n');
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT)).toContain('Rate limit reached');
    });

    it('returns new output after clear-history lowers history_size', () => {
      fakePane(500, 'old one\nold two\n');
      getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT);

      fakePane(5, 'fresh prompt\n');
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT)).toContain('fresh prompt');
    });

    it('stays silent by default when only the visible tail changed', () => {
      fakePane(40, 'Rate limit reached\nsession:80m\n');
      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      fakePane(40, 'Rate limit reached\nsession:81m\n');
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15)).toBe('');
    });

    it('keeps the last good fingerprint when a capture fails, so an unchanged screen is not re-emitted', () => {
      const screen = 'Rate limit reached\nEnter to confirm\n';
      fakePane(40, screen);
      getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT);

      vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
        if (args[0] === 'display-message') return '0 40\n';
        throw new Error('capture-pane timed out');
      });
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT)).toBe('');

      fakePane(40, screen);
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT)).toBe('');
    });

    it('stays silent when neither history_size nor the visible tail changed', () => {
      fakePane(40, 'same screen\n');
      getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT);

      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15, VIEWPORT)).toBe('');
    });

    it('drops trailing blank rows of the screen from the returned tail', () => {
      fakePane(0, 'first line\nsecond line\n\n\n\n');

      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15)).toBe('first line\nsecond line\n');
    });

    it('returns the newest screen tail when history grows by one line', () => {
      fakePane(100, 'earlier\n');
      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      fakePane(101, 'older line\nolder line two\nRate limit reached\n\n\n');
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15)).toBe(
        'older line\nolder line two\nRate limit reached\n',
      );
    });

    it('returns a five-row limit menu redrawn in place when history grows by one line', () => {
      const menu = 'Rate limit reached\nOption 1\nOption 2\nOption 3\nEnter to confirm\n';
      fakePane(40, 'working\n');
      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      fakePane(41, menu);
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15)).toBe(menu);
    });

    it('returns the bounded tail after unrelated growth, including an older limit line still in view', () => {
      // Chosen behaviour: growth returns the whole bounded tail, so a limit line within
      // the newest 15 rows comes back. Only the tail text can tell a redrawn menu apart.
      fakePane(100, 'Rate limit reached\nold line\n');
      getNewPaneTail(PANE_ID, STATE_DIR, 15);

      fakePane(101, 'Rate limit reached\nold line\nnew line\n');
      expect(getNewPaneTail(PANE_ID, STATE_DIR, 15)).toBe(
        'Rate limit reached\nold line\nnew line\n',
      );
    });
  });
});
