import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  it('requires half of the seats to vote, not only two votes', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'gemini', verdict: 'REJECT' },
      { seat: 'c', provider: 'claude', verdict: 'ABSTAIN' },
      { seat: 'd', provider: 'codex', verdict: 'ABSTAIN' },
      { seat: 'e', provider: 'gemini', verdict: 'ABSTAIN' },
    ]);
    expect(run.status).toBe(1);
    expect(run.json.quorum).toEqual({ met: false, needed: { votes: 2, seats: 3 } });
    expect(run.json.status).toBe('no_quorum');
  });

  it('meets quorum when exactly half of five seats vote, rounded up', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'gemini', verdict: 'REJECT' },
      { seat: 'c', provider: 'claude', verdict: 'APPROVE' },
      { seat: 'd', provider: 'codex', verdict: 'ABSTAIN' },
      { seat: 'e', provider: 'gemini', verdict: 'ABSTAIN' },
    ]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.json.quorum).toEqual({ met: true, needed: { votes: 2, seats: 3 } });
    expect(run.json.status).toBe('ok');
  });

  it('runs the script when it is started through a symlink', () => {
    const link = join(dir, 'debate-tally-link.mjs');
    symlinkSync(script, link);
    const file = join(dir, 'seats-link.json');
    writeFileSync(file, JSON.stringify([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'gemini', verdict: 'REJECT' },
      { seat: 'c', provider: 'claude', verdict: 'APPROVE' },
    ]));
    const result = spawnSync(process.execPath, [link, file], { encoding: 'utf8', timeout: 15000 });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).status).toBe('ok');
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

  describe('--summary input from a debate run', () => {
    const base = { command: 'council run', run_id: 'council-1', status: 'complete', depth: 'standard' };

    function summaryRun(summary: unknown, answers: Record<string, string>) {
      const runDir = mkdtempSync(join(dir, 'run-'));
      mkdirSync(join(runDir, 'rounds'), { recursive: true });
      for (const [relative, text] of Object.entries(answers)) writeFileSync(join(runDir, relative), text);
      const file = join(runDir, 'summary.json');
      writeFileSync(file, typeof summary === 'string' ? summary : JSON.stringify(summary));
      const result = spawnSync(process.execPath, [script, '--summary', file], { encoding: 'utf8', timeout: 15000 });
      expect(result.error).toBeUndefined();
      return {
        status: result.status,
        stderr: result.stderr,
        stdout: result.stdout,
        json: result.stdout ? JSON.parse(result.stdout) : undefined,
      };
    }

    it('reads each verdict from the first VERDICT line of the seat answer and prints the tally', () => {
      const run = summaryRun(
        {
          ...base,
          quorum: { met: true, valid: 3, blind_seats: [] },
          seats: [
            { seat: 'A', provider: 'codex', status: 'valid', answer: 'rounds/r002_A.md' },
            { seat: 'B', provider: 'gemini', status: 'valid', answer: 'rounds/r002_B.md' },
            { seat: 'C', provider: 'claude', status: 'valid', answer: 'rounds/r002_C.md' },
          ],
        },
        {
          'rounds/r002_A.md': 'Argument for.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Argument against.\nVERDICT: REJECT\n',
          'rounds/r002_C.md': 'No verdict line here.\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.line).toBe('APPROVE 1, REJECT 1, ABSTAIN 1');
      expect(run.json.quorum.met).toBe(true);
      expect(run.json.seats[2]).toMatchObject({ seat: 'C', verdict: 'ABSTAIN', malformed: true });
      expect(run.json.recommendation).toBe('inconclusive');
    });

    it('exits 1 with Invalid council summary when quorum.met is missing', () => {
      const run = summaryRun({ ...base, seats: [] }, {});
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('Invalid council summary');
    });

    it('warns when every voter comes from one model family', () => {
      const run = summaryRun(
        {
          ...base,
          quorum: { met: true, valid: 2, blind_seats: [] },
          seats: [
            { seat: 'A', provider: 'codex', status: 'valid', answer: 'rounds/r002_A.md' },
            { seat: 'B', provider: 'codex', status: 'valid', answer: 'rounds/r002_B.md' },
          ],
        },
        { 'rounds/r002_A.md': 'One.\nVERDICT: APPROVE\n', 'rounds/r002_B.md': 'Two.\nVERDICT: REJECT\n' },
      );
      expect(run.status).toBe(3);
      expect(run.json.warnings.join(' ')).toContain('one model family');
      expect(run.stderr).toContain('one model family');
    });

    it('recommends acting with a note and quotes the longest dissenting sentence verbatim', () => {
      const run = summaryRun(
        {
          ...base,
          quorum: { met: true, valid: 3, blind_seats: [] },
          seats: [
            { seat: 'A', provider: 'codex', status: 'valid', answer: 'rounds/r002_A.md' },
            { seat: 'B', provider: 'gemini', status: 'valid', answer: 'rounds/r002_B.md' },
            { seat: 'C', provider: 'claude', status: 'valid', answer: 'rounds/r002_C.md' },
          ],
        },
        {
          'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
          'rounds/r002_C.md': 'Short one. This is the longest dissenting sentence of the answer.\nVERDICT: REJECT\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.recommendation).toBe('act-with-note');
      expect(run.json.strongest_dissent).toBe('This is the longest dissenting sentence of the answer.');
    });

    it('does not recommend acting on one valid vote when the tally has no quorum, even if the summary says quorum met', () => {
      const run = summaryRun(
        {
          ...base,
          quorum: { met: true, valid: 3, blind_seats: [] },
          seats: [
            { seat: 'A', provider: 'codex', status: 'valid', answer: 'rounds/r002_A.md' },
            { seat: 'B', provider: 'gemini', status: 'valid', answer: 'rounds/r002_B.md' },
            { seat: 'C', provider: 'claude', status: 'valid', answer: 'rounds/r002_C.md' },
          ],
        },
        {
          'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Unclear.\n**VERDICT: APPROVE**\n',
          'rounds/r002_C.md': 'Unclear too.\nVERDICT: **APPROVE**\n',
        },
      );
      expect(run.status).toBe(1);
      expect(run.json.counts).toMatchObject({ APPROVE: 1, ABSTAIN: 2 });
      expect(run.json.quorum.met).toBe(false);
      expect(run.json.status).toBe('no_quorum');
      expect(run.json.recommendation).toBe('inconclusive');
    });
  });
});
