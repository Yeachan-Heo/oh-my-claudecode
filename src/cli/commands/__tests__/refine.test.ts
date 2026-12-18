import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderRefineStatus } from '../refine.js';
import { beginPair, initRun, runStatus } from '../../../refine/ledger.js';

let root: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-cli-'));
  const candidate = join(root, 'plan.md');
  writeFileSync(candidate, '# Plan\n');
  runDir = initRun({
    runsRoot: join(root, '.omc', 'refine'),
    target: candidate,
    profile: 'plan',
    now: new Date('2026-12-18T10:00:00.000Z'),
  }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('omc refine status', () => {
  it('prints the limits and the absolute deadline as JSON', () => {
    beginPair(runDir, 'p1', new Date('2026-12-18T10:00:00.000Z'));
    const parsed = JSON.parse(renderRefineStatus(runStatus(runDir, new Date('2026-12-18T10:05:00.000Z')), { json: true }));
    expect(parsed.deadline).toBe('2026-12-18T10:30:00.000Z');
    expect(parsed.maxCalls).toBe(14);
    expect(parsed.callsRemaining).toBe(12);
  });

  it('prints the same deadline in text mode', () => {
    const text = renderRefineStatus(runStatus(runDir, new Date('2026-12-18T10:05:00.000Z')), { json: false });
    expect(text).toContain('2026-12-18T10:30:00.000Z');
  });
});
