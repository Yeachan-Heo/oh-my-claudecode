import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initRun, RefineError } from '../ledger.js';

let root: string;
let candidate: string;
let runsRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-init-'));
  candidate = join(root, 'candidate.md');
  writeFileSync(candidate, 'A short plan.\n');
  runsRoot = join(root, '.omc', 'refine');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function refusal(judges: string[] | undefined, profile = 'plan'): RefineError | undefined {
  try {
    initRun({ runsRoot, target: candidate, profile, judges });
  } catch (error) {
    if (error instanceof RefineError) return error;
    throw error;
  }
  return undefined;
}

describe('init validation', () => {
  it('refuses a judge that does not run read-only, and accepts the read-only providers', () => {
    expect(refusal(['claude', 'grok'])?.code).toBe('invalid-input');
    expect(refusal(['claude', 'codex'])).toBeUndefined();
    expect(refusal(['codex', 'gemini'])).toBeUndefined();
  });

  it('refuses an unknown profile before it creates a run directory', () => {
    const error = refusal(undefined, 'no-such-profile');
    expect(error?.code).toBe('invalid-input');
    expect(existsSync(runsRoot) ? readdirSync(runsRoot) : []).toEqual([]);
  });
});
