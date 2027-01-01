/**
 * The save reminder: given only with OMC_MEMORY=1, while the recall is not off, in a session that is not off-record, and in a
 * directory with a memory location. Each test uses its own home and state root.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MEMORY_WRITE_RULE } from '../../../../scripts/lib/memory-write-rule.mjs';
import * as bridge from '../bridge.js';
import { recallSaveReminder, SAVE_REMINDER } from '../save-reminder.js';

const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_JEV_LOG_DIR', 'OMC_MEMORY', 'OMC_MEMORY_RECALL', 'OMC_OFF_RECORD'] as const;
const SESSION = 'save-reminder-session';

let base: string;
let home: string;
const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-save-reminder-')));
  home = join(base, 'home');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc');
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

function projectDir(): string {
  const dir = join(base, 'project');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return realpathSync.native(dir);
}

// Marks the session off-record: the marker file the off-record gate reads from OMC_JEV_LOG_DIR.
function markOffRecord(): void {
  const jevDir = join(base, 'jev');
  mkdirSync(join(jevDir, 'off-record'), { recursive: true });
  writeFileSync(join(jevDir, 'off-record', SESSION), '');
  process.env.OMC_JEV_LOG_DIR = jevDir;
}

describe('recallSaveReminder', () => {
  it('is withheld without OMC_MEMORY=1', () => {
    expect(recallSaveReminder({ cwd: projectDir(), sessionId: SESSION })).toBeNull();
  });

  it('is the instruction with OMC_MEMORY=1 in a project, with no earlier recall items', () => {
    process.env.OMC_MEMORY = '1';
    expect(recallSaveReminder({ cwd: projectDir(), sessionId: SESSION })).toBe(SAVE_REMINDER);
  });

  it('is withheld when OMC_MEMORY_RECALL=off is set beside OMC_MEMORY=1', () => {
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_RECALL = 'off';
    expect(recallSaveReminder({ cwd: projectDir(), sessionId: SESSION })).toBeNull();
  });

  it('is withheld in an off-record session', () => {
    process.env.OMC_MEMORY = '1';
    markOffRecord();
    expect(recallSaveReminder({ cwd: projectDir(), sessionId: SESSION })).toBeNull();
  });

  it('is withheld in a directory without a memory location, such as the home directory', () => {
    process.env.OMC_MEMORY = '1';
    expect(recallSaveReminder({ cwd: home, sessionId: SESSION })).toBeNull();
  });

  it('tells the summary which scope each kind of decision takes', () => {
    process.env.OMC_MEMORY = '1';
    const reminder = recallSaveReminder({ cwd: projectDir(), sessionId: SESSION });
    expect(reminder).toContain('scope: "global"');
    expect(reminder).toContain('a preference of the user');
    expect(reminder).toContain('a fact about a machine or a tool');
    expect(reminder).toContain('a rule that holds for every project');
    expect(reminder).toContain('a fact about this repository');
  });

  it('carries the one write rule, on one line', () => {
    process.env.OMC_MEMORY = '1';
    const reminder = recallSaveReminder({ cwd: projectDir(), sessionId: SESSION });
    expect(reminder).toContain(MEMORY_WRITE_RULE.replace(/\s*\n\s*/g, ' '));
    expect(reminder).not.toContain('\n');
  });

  it('saves without asking first and does not wait for the user approval', () => {
    process.env.OMC_MEMORY = '1';
    const reminder = recallSaveReminder({ cwd: projectDir(), sessionId: SESSION });
    expect(reminder).toContain('with memory_save, without asking first');
    expect(reminder).not.toContain("Do not save without the user's approval");
    expect(reminder).not.toContain('propose saving');
  });

  it('is the same function the bridge exports', () => {
    expect(bridge.recallSaveReminder).toBe(recallSaveReminder);
  });
});
