import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readTrackRecord,
  recordTrackRecordOutcome,
  trackRecordPath,
  trustLevelFor,
} from '../track-record.js';

describe('trustLevelFor', () => {
  it('maps completion counts onto the four trust levels', () => {
    expect(trustLevelFor(0)).toBe('speculative');
    expect(trustLevelFor(1)).toBe('tentative');
    expect(trustLevelFor(3)).toBe('tentative');
    expect(trustLevelFor(4)).toBe('operational');
    expect(trustLevelFor(10)).toBe('operational');
    expect(trustLevelFor(11)).toBe('proven');
  });
});

describe('recordTrackRecordOutcome', () => {
  it('five completions give the worker operational trust', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-track-record-'));

    for (let i = 0; i < 5; i++) {
      await recordTrackRecordOutcome(cwd, 'codex:executor', { kind: 'completed', durationMs: 100 });
    }

    const record = await readTrackRecord(cwd);
    expect(record['codex:executor']).toEqual({ completions: 5, failures: 0, reopened: 0, total_ms: 500 });
    expect(trustLevelFor(record['codex:executor']!.completions)).toBe('operational');
  });

  it('counts failures separately and keeps other keys untouched', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-track-record-'));

    await recordTrackRecordOutcome(cwd, 'claude:reviewer', { kind: 'completed', durationMs: 40 });
    await recordTrackRecordOutcome(cwd, 'codex:executor', { kind: 'failed', durationMs: 60 });

    const record = await readTrackRecord(cwd);
    expect(record['claude:reviewer']).toEqual({ completions: 1, failures: 0, reopened: 0, total_ms: 40 });
    expect(record['codex:executor']).toEqual({ completions: 0, failures: 1, reopened: 0, total_ms: 60 });
  });

  it('parallel writes do not lose counts', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-track-record-'));

    await Promise.all(Array.from({ length: 8 }, () =>
      recordTrackRecordOutcome(cwd, 'codex:executor', { kind: 'completed', durationMs: 1 })));

    const record = await readTrackRecord(cwd);
    expect(record['codex:executor']?.completions).toBe(8);
  });

  it('reads an absent file as an empty record and rejects a corrupt one', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'omc-track-record-'));
    await expect(readTrackRecord(empty)).resolves.toEqual({});

    const corrupt = mkdtempSync(join(tmpdir(), 'omc-track-record-'));
    mkdirSync(join(corrupt, '.omc', 'state'), { recursive: true });
    writeFileSync(trackRecordPath(corrupt), '{not json');
    await expect(readTrackRecord(corrupt)).rejects.toThrow();
    expect(readFileSync(trackRecordPath(corrupt), 'utf-8')).toBe('{not json');
  });
});
