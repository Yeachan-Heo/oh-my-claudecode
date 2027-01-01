import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { CliAgentType } from '../model-contract.js';
import { activePaneRules, resetPaneRulesCacheForTests } from '../pane-rules.js';
import { detectPaneTrustPromptKind, paneHasActiveTask, paneLooksReady } from '../pane-readiness.js';

// Counts the calls of the two file reads that pane-rules.ts makes, and can make the next reads fail. Each call still runs
// the real function.
const fsCalls = vi.hoisted(() => ({ statSync: 0, readFileSync: 0, failReads: 0 }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const statOriginal = actual.statSync as unknown as (...args: unknown[]) => unknown;
  const readOriginal = actual.readFileSync as unknown as (...args: unknown[]) => unknown;
  return {
    ...actual,
    statSync: (...args: unknown[]) => {
      fsCalls.statSync += 1;
      return statOriginal(...args);
    },
    readFileSync: (...args: unknown[]) => {
      fsCalls.readFileSync += 1;
      if (fsCalls.failReads > 0) {
        fsCalls.failReads -= 1;
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return readOriginal(...args);
    },
  };
});

// The rules file read by the pane readers: the file of OMC_PANE_RULES_FILE.
let dir: string;
let userFile: string;
let warn: MockInstance<typeof console.warn>;
const savedEnv = { OMC_PANE_RULES_FILE: process.env.OMC_PANE_RULES_FILE };

function writeUser(value: unknown): void {
  writeFileSync(userFile, JSON.stringify(value));
}

const CODEX = 'codex' as CliAgentType;
const CURSOR = 'cursor' as CliAgentType;
const READY_PROMPT = { providers: { codex: { idlePromptLine: { source: '^READY>', flags: '' } } } };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pane-rules-file-'));
  userFile = join(dir, 'user-rules.json');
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
  fsCalls.failReads = 0;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('a user file that sets the idle prompt of one program', () => {
  it('makes the screen ready for that program', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
  });

  it('does not make the screen ready without the file', () => {
    expect(paneLooksReady('READY>', CODEX)).toBe(false);
  });

  it('is not ready while a choice dialog is drawn, found by its footer under the built-in prompt', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('> x\nEsc to cancel\nREADY>', CODEX)).toBe(false);
  });

  it('is not ready while a focused choice is drawn in the last 12 lines, above the prompt', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('› 1. Trust\n> x\nREADY>', CODEX)).toBe(false);
  });

  it('reads a trust window and its answer as without the file', () => {
    const screen = 'Trust this folder?\n› 1. Yes\n  2. No';
    const withoutFile = [detectPaneTrustPromptKind(screen, CODEX), paneLooksReady(screen, CODEX)];
    writeUser({ providers: { codex: { idlePromptLine: { source: '^.', flags: '' } } } });
    vi.advanceTimersByTime(5_000);
    expect([detectPaneTrustPromptKind(screen, CODEX), paneLooksReady(screen, CODEX)]).toEqual(withoutFile);
    expect(withoutFile).toEqual(['codex_directory', false]);
    // The file is in effect: a line the built-in prompt does not read is ready with it.
    expect(paneLooksReady('xyz', CODEX)).toBe(true);
  });

  it('does not change the reader of a Claude pane, nor a call without a program, while a shared field reaches codex', () => {
    writeUser({
      shared: { idlePromptLine: { source: '^READY>', flags: '' } },
      providers: { claude: { idlePromptLine: { source: '^READY>', flags: '' } } },
    });
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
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

  it('is refused for an idle prompt that matches an empty line, and the built-in rules stay', () => {
    writeUser({ providers: { codex: { idlePromptLine: { source: '^', flags: '' } } } });
    expect(paneLooksReady('READY>', CODEX)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('matches an empty line'));
  });

  it('is refused above 64 KiB, and the built-in rules stay', () => {
    writeFileSync(userFile, JSON.stringify({ providers: {}, pad: 'x'.repeat(65 * 1024) }));
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the file is larger than 64 KiB'));
  });

  it('is warned about once per distinct reason, and read again when it changes back', () => {
    writeUser({ providers: { codex: { busyLines: [{ source: '(a+)+$', flags: '' }] } } });
    paneHasActiveTask('x', CODEX);
    expect(warn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    writeUser({ providers: { codex: { busyLines: [{ source: '(', flags: '' }] } } });
    paneHasActiveTask('x', CODEX);
    expect(warn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    writeUser({ providers: { codex: { busyLines: [{ source: '(a+)+$', flags: '' }] } } });
    const reads = fsCalls.readFileSync;
    paneHasActiveTask('x', CODEX);
    expect(fsCalls.readFileSync).toBeGreaterThan(reads);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('is refused for a path that is not a regular file, before it is read', () => {
    mkdirSync(userFile);
    const reads = fsCalls.readFileSync;
    expect(() => paneHasActiveTask('esc to interrupt', CODEX)).not.toThrow();
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(fsCalls.readFileSync).toBe(reads);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('it is not a regular file'));
  });
});

describe('the path of the file', () => {
  it('ignores a relative path with a warning, and reads no file', () => {
    process.env.OMC_PANE_RULES_FILE = 'user-rules.json';
    resetPaneRulesCacheForTests();
    fsCalls.statSync = 0;
    expect(paneHasActiveTask('esc to interrupt', CODEX)).toBe(true);
    expect(fsCalls.statSync).toBe(0);
    expect(warn).toHaveBeenCalledWith('Pane rules in user-rules.json were ignored: the path is not absolute');
  });

  it('retries a file whose read failed once, at the next check five seconds later', () => {
    writeUser(READY_PROMPT);
    fsCalls.failReads = 1;
    expect(paneLooksReady('READY>', CODEX)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
    vi.advanceTimersByTime(5_000);
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
  });
});

describe('a rule of a user file', () => {
  it('reads only the first 1000 characters of a line', () => {
    writeUser({ providers: { codex: { busyLines: [{ source: 'MARK', flags: '' }] } } });
    expect(paneHasActiveTask(`${'x'.repeat(1001)}MARK`, CODEX)).toBe(false);
    expect(paneHasActiveTask(`MARK${'x'.repeat(1001)}`, CODEX)).toBe(true);
  });

  it('keeps the built-in pattern reading the whole line when the file sets another field', () => {
    writeUser(READY_PROMPT);
    expect(paneHasActiveTask(`${'x'.repeat(1001)}esc to interrupt`, CODEX)).toBe(true);
  });
});

describe('without OMC_PANE_RULES_FILE', () => {
  it('reads no file: the bundled rules are imported with the module, not read on each check', () => {
    delete process.env.OMC_PANE_RULES_FILE;
    resetPaneRulesCacheForTests();
    fsCalls.statSync = 0;
    fsCalls.readFileSync = 0;
    activePaneRules();
    vi.advanceTimersByTime(5_000);
    activePaneRules();
    expect(fsCalls).toMatchObject({ statSync: 0, readFileSync: 0 });
  });

  it('counts the reads once the variable is set and the file exists, so the check above is not empty', () => {
    writeUser(READY_PROMPT);
    process.env.OMC_PANE_RULES_FILE = userFile;
    resetPaneRulesCacheForTests();
    fsCalls.statSync = 0;
    fsCalls.readFileSync = 0;
    activePaneRules();
    expect(fsCalls.statSync).toBeGreaterThan(0);
    expect(fsCalls.readFileSync).toBeGreaterThan(0);
  });
});

describe('reading the file again', () => {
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

  it('falls back to the bundled rules when the user file is removed', () => {
    writeUser(READY_PROMPT);
    expect(paneLooksReady('READY>', CODEX)).toBe(true);
    unlinkSync(userFile);
    vi.advanceTimersByTime(5_000);
    expect(paneLooksReady('READY>', CODEX)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('the publish step of the pane rules workflow', () => {
  it('warns and keeps going when the release has no pane-rules.json', () => {
    const workflow = parseYaml(
      readFileSync(fileURLToPath(new URL('../../../.github/workflows/pane-rules.yml', import.meta.url)), 'utf8'),
    ) as { jobs: { publish: { steps: { name?: string; run?: string }[] } } };
    const script = workflow.jobs.publish.steps.find((step) => step.name === 'Read the published release')?.run ?? '';
    // The branch taken when the release exists but the rules file is missing.
    const branch = /if \[ "\$HAS_RULES_FILE" = true \]; then[\s\S]*?\n\s*else\n([\s\S]*?)\n\s*fi\n/.exec(script)?.[1];
    expect(branch).toBeDefined();
    expect(branch).toMatch(
      /^\s*echo "::warning::The release \$TAG has no pane-rules\.json, so its version cannot be compared with this one\."\s*$/m,
    );
    expect(branch).not.toMatch(/\bexit\b/);
  });
});
