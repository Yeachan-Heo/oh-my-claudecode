import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error the end gates are a standalone hook-safe JavaScript module
import { endGateShown, evaluateEndGates } from '../../scripts/lib/end-gates.mjs';
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { freshTestMode, recordDisciplineEvent } from '../../scripts/lib/discipline.mjs';

const SESSION = 'fresh1';
const CLAIM = { last_assistant_message: 'All done.' };
const ORIGINAL_MODE = process.env.OMC_FRESH_TEST;
const ORIGINAL_DISCIPLINE = process.env.OMC_DISCIPLINE;
const ORIGINAL_FINALIZE = process.env.OMC_FINALIZE;

let TMP = '';
let omcRoot = '';
let dir = '';
let counter = 0;

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-fresh-test-'));
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  if (ORIGINAL_MODE === undefined) delete process.env.OMC_FRESH_TEST; else process.env.OMC_FRESH_TEST = ORIGINAL_MODE;
  if (ORIGINAL_DISCIPLINE === undefined) delete process.env.OMC_DISCIPLINE; else process.env.OMC_DISCIPLINE = ORIGINAL_DISCIPLINE;
  if (ORIGINAL_FINALIZE === undefined) delete process.env.OMC_FINALIZE; else process.env.OMC_FINALIZE = ORIGINAL_FINALIZE;
});

beforeEach(() => {
  // The discipline block and the finalize gate stay off, so only the fresh-test check can answer.
  process.env.OMC_DISCIPLINE = '0';
  delete process.env.OMC_FINALIZE;
  delete process.env.OMC_FRESH_TEST;
  omcRoot = join(TMP, `root-${++counter}`);
  dir = join(omcRoot, 'state', 'sessions', SESSION);
});

const counts = () => join(dir, 'discipline.json');
const edit = (file = 'src/a.ts') => recordDisciplineEvent(counts(), { toolName: 'Edit', filePath: file });
const pass = () => recordDisciplineEvent(counts(), { toolName: 'Bash', command: 'npx vitest run' });
const failedRun = () => recordDisciplineEvent(counts(), { toolName: 'Bash', command: 'npx vitest run', failed: true });
const stop = (data = CLAIM, reentry = false) => evaluateEndGates({ directory: TMP, omcRoot, sessionId: SESSION, data, reentry });

describe('fresh-test mode', () => {
  it('is off unless OMC_FRESH_TEST is 1 or shadow', () => {
    expect(freshTestMode({})).toBe('off');
    expect(freshTestMode({ OMC_FRESH_TEST: '0' })).toBe('off');
    expect(freshTestMode({ OMC_FRESH_TEST: 'yes' })).toBe('off');
    expect(freshTestMode({ OMC_FRESH_TEST: '1' })).toBe('on');
    expect(freshTestMode({ OMC_FRESH_TEST: 'shadow' })).toBe('shadow');
  });
});

describe('fresh-test reminder', () => {
  it('stays silent when the mode is off', () => {
    edit();
    expect(stop()).toBeNull();
    expect(existsSync(join(dir, 'fresh-test-shadow.jsonl'))).toBe(false);
  });

  it('shadow mode logs the verdict per claim and releases nothing', () => {
    process.env.OMC_FRESH_TEST = 'shadow';
    edit();
    expect(stop()).toBeNull();
    pass();
    expect(stop()).toBeNull();
    const rows = readFileSync(join(dir, 'fresh-test-shadow.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.map((row) => row.stale)).toEqual([true, false]);
    expect(rows[0].lastEditSeq).toBeLessThan(rows[1].lastVerifySeq);
  });

  it('releases a stale completion with one reminder and never blocks', () => {
    process.env.OMC_FRESH_TEST = '1';
    edit();
    const out = stop();
    expect(out).toMatchObject({ continue: true, suppressOutput: true });
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain('fresh test');
  });

  it('does not remind again for the same edit', () => {
    process.env.OMC_FRESH_TEST = '1';
    edit();
    const first = stop();
    expect(first).toMatchObject({ continue: true });
    endGateShown(first);
    expect(stop()).toBeNull();
  });

  it('reminds again after a new edit', () => {
    process.env.OMC_FRESH_TEST = '1';
    edit();
    endGateShown(stop());
    edit('src/b.ts');
    expect(stop()?.systemMessage).toContain('fresh test');
  });

  it('a passing check after the edit clears the reminder', () => {
    process.env.OMC_FRESH_TEST = '1';
    edit();
    pass();
    expect(stop()).toBeNull();
  });

  it('a failed check does not clear the reminder', () => {
    process.env.OMC_FRESH_TEST = '1';
    edit();
    failedRun();
    expect(stop()?.systemMessage).toContain('fresh test');
  });

  it('a re-entrant Stop is never reminded', () => {
    process.env.OMC_FRESH_TEST = '1';
    edit();
    expect(stop(CLAIM, true)).toBeNull();
  });

  it('a message without a completion claim is not reminded', () => {
    process.env.OMC_FRESH_TEST = '1';
    edit();
    expect(stop({ last_assistant_message: 'Should I continue with the lexer?' })).toBeNull();
  });
});
