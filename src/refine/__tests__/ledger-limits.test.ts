import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initRun } from '../ledger.js';

let root: string;
let target: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-limits-'));
  target = join(root, 'plan.md');
  writeFileSync(target, '# Plan\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('initRun --max-minutes', () => {
  // A deadline that is not a date makes toISOString throw; the check has to come before any file is written.
  it.each([Infinity, 1e12])('refuses --max-minutes %s before it writes the run directory', (maxMinutes) => {
    const runsRoot = join(root, 'refine');
    expect(() => initRun({ runsRoot, target, profile: 'plan', maxMinutes })).toThrow(/--max-minutes/);
    expect(existsSync(runsRoot)).toBe(false);
  });
});
