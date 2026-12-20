import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { approveContextBaselines, bumpContextEpoch, deliverContext } from '../../scripts/lib/context-delivery.mjs';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const STAGE_PROMPT = `[WORKFLOW STAGE] Stage two of the plan. ${'Check every item against the brief and report the gaps. '.repeat(20)}`;

let stateRoot = '';
let session = '';

beforeEach(() => {
  stateRoot = mkdtempSync(join(tmpdir(), 'omc-context-delta-'));
  session = 's1';
});

afterEach(() => {
  rmSync(stateRoot, { recursive: true, force: true });
});

const deliver = (fixed: string, key = 'stage') => deliverContext({ stateRoot, session, key, fixed }) as string;
const measureRows = () =>
  readFileSync(join(stateRoot, 'state', 'context-delivery', `${session}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { epoch: number; key: string; bytes: number; sha256: string });

describe('deliverContext', () => {
  it('delivers the full text first, then a reminder of 135 to 220 bytes after the baseline is approved', () => {
    expect(deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    approveContextBaselines({ stateRoot, session });
    const reminder = deliver(STAGE_PROMPT);
    const bytes = Buffer.byteLength(reminder, 'utf8');
    expect(bytes).toBeGreaterThanOrEqual(135);
    expect(bytes).toBeLessThanOrEqual(220);
    expect(reminder).toContain(sha256(STAGE_PROMPT).slice(0, 8));
  });

  it('sends the full text again when one character changed', () => {
    deliver(STAGE_PROMPT);
    approveContextBaselines({ stateRoot, session });
    const changed = STAGE_PROMPT.replace('Stage two', 'Stage 2');
    expect(deliver(changed)).toBe(changed);
  });

  it('sends the full text when no event came between two deliveries', () => {
    deliver(STAGE_PROMPT);
    expect(deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
  });

  it('sends the full text after a SessionStart compact or clear', () => {
    deliver(STAGE_PROMPT);
    approveContextBaselines({ stateRoot, session });
    bumpContextEpoch({ stateRoot, session, source: 'compact' });
    expect(deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    approveContextBaselines({ stateRoot, session });
    bumpContextEpoch({ stateRoot, session, source: 'clear' });
    expect(deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
  });

  it('sends the full text when a newer compaction record of the session exists', () => {
    deliver(STAGE_PROMPT);
    approveContextBaselines({ stateRoot, session });
    const spool = join(stateRoot, 'state', 'compaction-spool');
    mkdirSync(spool, { recursive: true });
    const record = join(spool, `${session}--x.json`);
    writeFileSync(record, '{}');
    const future = new Date(Date.now() + 60_000);
    utimesSync(record, future, future);
    expect(deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
  });

  it('sends the full text when the stored full text is damaged', () => {
    deliver(STAGE_PROMPT);
    approveContextBaselines({ stateRoot, session });
    const file = join(stateRoot, 'state', 'context-delivery', session, `${sha256(STAGE_PROMPT)}.txt`);
    expect(existsSync(file)).toBe(true);
    writeFileSync(file, 'damaged');
    expect(deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
  });

  it('stores the full text with owner-only permissions', () => {
    deliver(STAGE_PROMPT);
    const file = join(stateRoot, 'state', 'context-delivery', session, `${sha256(STAGE_PROMPT)}.txt`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('writes one measurement row per delivery with the epoch, the key, the bytes and the hash', () => {
    deliver(STAGE_PROMPT, 'workflow-stage');
    expect(measureRows()).toEqual([
      { epoch: 0, key: 'workflow-stage', bytes: Buffer.byteLength(STAGE_PROMPT, 'utf8'), sha256: sha256(STAGE_PROMPT) },
    ]);
  });

  it('raises the epoch on every SessionStart compact and clear, so the rows carry a growing epoch', () => {
    deliver(STAGE_PROMPT);
    bumpContextEpoch({ stateRoot, session, source: 'clear' });
    deliver(STAGE_PROMPT);
    bumpContextEpoch({ stateRoot, session, source: 'compact' });
    deliver(STAGE_PROMPT);
    expect(measureRows().map((row) => row.epoch)).toEqual([0, 1, 2]);
  });
});
