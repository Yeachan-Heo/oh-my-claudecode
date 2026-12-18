import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/debate-tally.mjs', import.meta.url));

describe('debate-tally verdict script', () => {
  let dir: string;
  let counter = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-debate-tally-'));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function tally(seats: unknown) {
    const file = join(dir, `seats-${++counter}.json`);
    writeFileSync(file, typeof seats === 'string' ? seats : JSON.stringify(seats));
    const result = spawnSync(process.execPath, [script, file], { encoding: 'utf8', timeout: 15000 });
    expect(result.error).toBeUndefined();
    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
      json: result.stdout ? JSON.parse(result.stdout) : undefined,
    };
  }

  it('counts verdicts and reports ok when three model families vote with quorum', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'gemini', verdict: 'REJECT' },
      { seat: 'c', provider: 'claude', verdict: 'APPROVE' },
    ]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.json.counts).toMatchObject({ APPROVE: 2, REJECT: 1, ABSTAIN: 0, REVISE: 0 });
    expect(run.json.quorum.met).toBe(true);
    expect(run.json.vendors).toEqual(['anthropic', 'google', 'openai']);
    expect(run.json.unknownVendor).toEqual([]);
    expect(run.json.status).toBe('ok');
  });

  it('rejects a panel whose voters all come from one model family with exit 3', () => {
    const run = tally([
      { seat: 'a', provider: 'claude', verdict: 'APPROVE' },
      { seat: 'b', provider: 'claude', verdict: 'REJECT' },
    ]);
    expect(run.status).toBe(3);
    expect(run.json.quorum.met).toBe(true);
    expect(run.json.status).toBe('invalid_panel');
  });

  it('counts a malformed or missing verdict as ABSTAIN and reports no quorum with exit 1', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'gemini', verdict: 'maybe' },
      { seat: 'c', provider: 'claude' },
    ]);
    expect(run.status).toBe(1);
    expect(run.json.counts.ABSTAIN).toBe(2);
    expect(run.json.seats.filter((seat: { malformed: boolean }) => seat.malformed)).toHaveLength(2);
    expect(run.json.quorum.met).toBe(false);
    expect(run.json.status).toBe('no_quorum');
  });

  it('reads verdicts case-insensitively and writes the vendor of each seat', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: ' approve ' },
      { seat: 'b', provider: 'gemini', verdict: 'reject' },
    ]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.json.counts).toMatchObject({ APPROVE: 1, REJECT: 1 });
    expect(run.json.seats[0]).toMatchObject({ seat: 'a', provider: 'codex', family: 'openai', verdict: 'APPROVE', malformed: false });
  });

  it('names a voter whose model family is unknown and reports unverified_panel with exit 4', () => {
    const run = tally([
      { seat: 'a', provider: 'claude', verdict: 'APPROVE' },
      { seat: 'b', provider: 'muse', verdict: 'REJECT' },
    ]);
    expect(run.status).toBe(4);
    expect(run.json.unknownVendor).toEqual(['muse']);
    expect(run.json.status).toBe('unverified_panel');
  });

  it('exits 2 with a message and no stdout when the seats file is not a seat list', () => {
    const run = tally({ seat: 'a', provider: 'claude', verdict: 'APPROVE' });
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).not.toBe('');
  });

  it('exits 2 when a seat has no provider', () => {
    const run = tally([{ seat: 'a', verdict: 'APPROVE' }, { seat: 'b', provider: 'codex', verdict: 'REJECT' }]);
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('seats[0]');
  });

  it('exits 2 when the seats file is not valid JSON', () => {
    const run = tally('[{"seat": "a", "provider": ');
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).not.toBe('');
  });
});
