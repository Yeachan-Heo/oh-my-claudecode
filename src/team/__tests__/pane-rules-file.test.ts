import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { CliAgentType } from '../model-contract.js';
import bundledPaneRules from '../pane-rules.json' with { type: 'json' };
import { resetPaneRulesCacheForTests } from '../pane-rules.js';
import { detectPaneTrustPromptKind, paneHasActiveTask, paneLooksReady } from '../pane-readiness.js';

// The rules files read by the pane readers: the file of OMC_PANE_RULES_FILE, and the downloaded file under HOME.
let dir: string;
let userFile: string;
let downloadedFile: string;
let warn: MockInstance<typeof console.warn>;
const savedEnv = { HOME: process.env.HOME, OMC_PANE_RULES_FILE: process.env.OMC_PANE_RULES_FILE };

function writeUser(value: unknown): void {
  writeFileSync(userFile, JSON.stringify(value));
}

function writeDownloaded(value: unknown): void {
  mkdirSync(join(downloadedFile, '..'), { recursive: true });
  writeFileSync(downloadedFile, JSON.stringify(value));
}

// A downloaded file: the bundled rules at version 2, with `shared.busyLines` replaced.
function downloadedWithBusy(busyLines: { source: string; flags: string }[]) {
  return { ...bundledPaneRules, version: 2, shared: { ...bundledPaneRules.shared, busyLines } };
}

const CODEX = 'codex' as CliAgentType;
const CURSOR = 'cursor' as CliAgentType;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pane-rules-file-'));
  process.env.HOME = join(dir, 'home');
  userFile = join(dir, 'user-rules.json');
  downloadedFile = join(process.env.HOME, '.omc', 'pane-rules', 'downloaded.json');
  process.env.OMC_PANE_RULES_FILE = userFile;
  resetPaneRulesCacheForTests();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  warn.mockRestore();
  resetPaneRulesCacheForTests();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('a user file that sets the idle prompt of one program', () => {
  const READY_PROMPT = { providers: { codex: { idlePromptLine: { source: '^READY>', flags: '' } } } };

  it('makes the screen ready for that program', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
  });

  it('does not make the screen ready without the file', () => {
    expect(paneLooksReady('READY>', CODEX)).toBe(false);
  });

  it('is not ready while a built-in choice dialog is drawn, as with "› 1. Trust" above the prompt', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('› 1. Trust\nREADY>', CODEX)).toBe(false);
  });

  it('keeps the trust window and the keys sent to it the same as without the file', () => {
    const hooks = [
      'Hooks need review',
      'Continue without trusting',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    const withoutFile = [detectPaneTrustPromptKind(hooks, CODEX), paneLooksReady(hooks, CODEX)];
    writeUser({ providers: { codex: { idlePromptLine: { source: '^', flags: '' } } } });
    vi.advanceTimersByTime(5_000);
    expect([detectPaneTrustPromptKind(hooks, CODEX), paneLooksReady(hooks, CODEX)]).toEqual(withoutFile);
    expect(withoutFile).toEqual(['codex_hooks', true]);
  });

  it('does not change the reader of a Claude pane, nor a call without a program', () => {
    writeUser({ providers: { claude: { idlePromptLine: { source: '^READY>', flags: '' } } } });
    expect(paneLooksReady('READY>', 'claude' as CliAgentType)).toBe(false);
    expect(paneLooksReady('READY>')).toBe(false);
  });
});

describe('the layers of the rules', () => {
  it('takes the user shared field for a program that its own rules do not set, and keeps the cursor busy markers', () => {
    writeUser({ shared: { busyLines: [{ source: 'NEW-BUSY', flags: '' }] } });
    expect(paneHasActiveTask('NEW-BUSY', CODEX)).toBe(true);
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(false);
    expect(paneHasActiveTask('ctrl+c to stop', CURSOR)).toBe(true);
  });

  it('takes the downloaded file when its version is above the bundled one', () => {
    writeDownloaded(downloadedWithBusy([{ source: 'NEW-BUSY', flags: '' }]));
    expect(paneHasActiveTask('ctrl+c to stop', CURSOR)).toBe(true);
    expect(paneHasActiveTask('NEW-BUSY', CODEX)).toBe(true);
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(false);
  });

  it('ignores a downloaded file whose version is not above the bundled one', () => {
    writeDownloaded({ ...downloadedWithBusy([{ source: 'NEW-BUSY', flags: '' }]), version: 1 });
    expect(paneHasActiveTask('NEW-BUSY', CODEX)).toBe(false);
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
  });

  it('lets the user file win over the downloaded file', () => {
    writeDownloaded(downloadedWithBusy([{ source: 'DOWNLOADED', flags: '' }]));
    writeUser({ providers: { codex: { busyLines: [{ source: 'FROM-USER', flags: '' }] } } });
    expect(paneHasActiveTask('FROM-USER', CODEX)).toBe(true);
    expect(paneHasActiveTask('DOWNLOADED', CODEX)).toBe(false);
  });

  it('refuses a downloaded file that is incomplete and keeps the bundled rules', () => {
    writeDownloaded({ schema_version: 1, version: 2, shared: { busyLines: [{ source: 'X', flags: '' }] } });
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      `Pane rules in ${downloadedFile} were ignored: invalid pane rules at shared.idlePromptLine: missing required field`,
    );
  });
});

describe('a file that does not check', () => {
  it.each([
    ['(a+)+$'],
    ['(a?)+$'],
    ['^(?:a|aa)+$'],
    ['^(?:a|aa){40}$'],
    ['(a|aa){0,1000}$'],
  ])('is refused for the repeat %s, and the built-in rules stay', (source) => {
    writeUser({ providers: { codex: { busyLines: [{ source, flags: '' }] } } });
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Pane rules in ${userFile} were ignored`));
  });

  it('is refused for a flag other than i and u', () => {
    writeUser({ providers: { codex: { busyLines: [{ source: 'x', flags: 'g' }] } } });
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('flags must only contain i and u'));
  });

  it('is refused for a program that is not built in', () => {
    writeUser({ providers: { mystery: { busyLines: [{ source: 'x', flags: '' }] } } });
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not a built-in provider'));
  });

  it('is refused above 64 KiB, and the built-in rules stay', () => {
    writeFileSync(userFile, JSON.stringify({ providers: {}, pad: 'x'.repeat(65 * 1024) }));
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the file is larger than 64 KiB'));
  });

  it('is warned about once per distinct reason, however often the file is read again', () => {
    writeUser({ providers: { codex: { busyLines: [{ source: '(a+)+$', flags: '' }] } } });
    paneHasActiveTask('x', CODEX);
    expect(warn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    writeUser({ providers: { codex: { busyLines: [{ source: '(', flags: '' }] } } });
    paneHasActiveTask('x', CODEX);
    expect(warn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    paneHasActiveTask('x', CODEX);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('does not throw for a user file that is a directory', () => {
    mkdirSync(userFile);
    expect(() => paneHasActiveTask('esc to interrupt', CODEX)).not.toThrow();
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
  });
});

describe('a rule of a user file', () => {
  it('reads only the first 1000 characters of a line', () => {
    writeUser({ providers: { codex: { busyLines: [{ source: 'MARK', flags: '' }] } } });
    expect(paneHasActiveTask(`${'x'.repeat(1001)}MARK`, CODEX)).toBe(false);
    expect(paneHasActiveTask(`MARK${'x'.repeat(1001)}`, CODEX)).toBe(true);
  });
});

describe('reading the file again', () => {
  const READY_PROMPT = { providers: { codex: { idlePromptLine: { source: '^READY>', flags: '' } } } };

  it('takes a changed file once five seconds have passed in the same process', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
    writeUser({ providers: { codex: { idlePromptLine: { source: '^ZZZ>', flags: '' } } } });
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
    vi.advanceTimersByTime(4_999);
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(paneLooksReady('READY>', CODEX)).toBe(false);
    expect(paneLooksReady('ZZZ>', CODEX)).toBe(true);
  });

  it('falls back to the layer below when the user file is removed', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
    unlinkSync(userFile);
    vi.advanceTimersByTime(5_000);
    expect(paneLooksReady('READY>', CODEX)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
