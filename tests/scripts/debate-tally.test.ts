import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCouncilRun, waitCouncilRun } from '../../src/cli/commands/council.js';
import { clearSecurityConfigCache } from '../../src/lib/security-config.js';

const script = fileURLToPath(new URL('../../scripts/debate-tally.mjs', import.meta.url));

// Stub provider CLI for the chain test: one argued paragraph and a VERDICT line. The provider named in CHAIN_REJECT_BIN
// answers REJECT. The provider named in CHAIN_BLIND_BIN quotes a function that does not exist, so the run marks it blind.
// Newlines come from String.fromCharCode so the source holds no escapes.
const STUB_PROVIDER = [
  '#!/usr/bin/env node',
  "const path = require('path');",
  'const name = path.basename(process.argv[1]);',
  "if (process.argv[2] === '--version') { process.stdout.write('stub' + String.fromCharCode(10)); process.exit(0); }",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', () => {});",
  "process.stdin.on('end', () => {",
  "  const verdict = name === process.env.CHAIN_REJECT_BIN ? 'REJECT' : 'APPROVE';",
  "  const blinded = name === process.env.CHAIN_BLIND_BIN;",
  "  const body = blinded ? 'Seat says `function nieistnieje()` exists.' : Array(74).fill('argument').join(' ') + ' Doradca 2 raises a point [1].';",
  '  const nl = String.fromCharCode(10);',
  "  process.stdout.write(body + nl + 'VERDICT: ' + verdict + nl);",
  '  process.exit(0);',
  '});',
  '',
].join(String.fromCharCode(10));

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
      { seat: 'd', provider: 'antigravity', verdict: 'ABSTAIN' },
      { seat: 'e', provider: 'grok', verdict: 'ABSTAIN' },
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
      { seat: 'd', provider: 'antigravity', verdict: 'ABSTAIN' },
      { seat: 'e', provider: 'grok', verdict: 'ABSTAIN' },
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
      { seat: 'a', provider: 'gemini', verdict: 'APPROVE' },
      { seat: 'b', provider: 'antigravity', verdict: 'REJECT' },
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

  it('counts COMMENT as a vote that is not an approval, so APPROVE, COMMENT and COMMENT keep quorum', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'gemini', verdict: 'COMMENT' },
      { seat: 'c', provider: 'claude', verdict: 'COMMENT' },
    ]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.json.counts).toMatchObject({ APPROVE: 1, COMMENT: 2, REJECT: 0, ABSTAIN: 0 });
    expect(run.json.voting).toBe(3);
    expect(run.json.quorum.met).toBe(true);
    expect(run.json.status).toBe('ok');
  });

  it('reads COMMENT case-insensitively and does not count it as ABSTAIN', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'comment' },
      { seat: 'b', provider: 'gemini', verdict: 'REJECT' },
    ]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.json.seats[0]).toMatchObject({ seat: 'a', verdict: 'COMMENT', malformed: false });
    expect(run.json.counts.ABSTAIN).toBe(0);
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

  it.each(['constructor', 'toString', '__proto__'])(
    'treats the inherited name %s as an unknown provider with no family and reports unverified_panel with exit 4',
    (provider) => {
      const run = tally([
        { seat: 'a', provider: 'claude', verdict: 'APPROVE' },
        { seat: 'b', provider, verdict: 'REJECT' },
      ]);
      expect(run.status).toBe(4);
      expect(run.json.seats[1]).toMatchObject({ provider: provider.toLowerCase(), family: null });
      expect(run.json.unknownVendor).toEqual([provider.toLowerCase()]);
      expect(run.json.vendors).toEqual(['anthropic']);
      expect(run.json.status).toBe('unverified_panel');
    },
  );

  it('exits 2 when one provider takes two seats, whatever the case of its name', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'Codex', verdict: 'APPROVE' },
      { seat: 'c', provider: 'gemini', verdict: 'REJECT' },
    ]);
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/provider "codex" appears more than once/);
  });

  it('exits 2 when a seat name repeats after trimming, as a provider retried into another seat', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: ' a ', provider: 'gemini', verdict: 'REJECT' },
      { seat: 'c', provider: 'claude', verdict: 'APPROVE' },
    ]);
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/seat "a" appears more than once/);
  });

  it('exits 2 for a retried seat that repeats its provider, so the panel never counts one provider twice', () => {
    const run = tally([
      { seat: 'a', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'b', provider: 'codex', verdict: 'APPROVE' },
      { seat: 'c', provider: 'claude', verdict: 'REJECT' },
    ]);
    expect(run.status).toBe(2);
    expect(run.json).toBeUndefined();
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
    const seatOf = (seat: string, provider: string, answer: string | null = `rounds/r002_${seat}.md`) => ({ seat, provider, status: 'valid', answer });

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

    it('reads each verdict from the VERDICT line of the seat answer and prints the tally', () => {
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

    it('exits 1 naming quorum.met when quorum.met is missing while the seats are valid', () => {
      const run = summaryRun(
        { ...base, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini')] },
        { 'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n', 'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n' },
      );
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('Invalid council summary');
      expect(run.stderr).toContain('quorum.met');
    });

    it('exits 1 naming seats when the seat list is empty', () => {
      const run = summaryRun({ ...base, quorum: { met: true, valid: 0, blind_seats: [] }, seats: [] }, {});
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('seats');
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
          'rounds/r002_A.md': 'Ship it. This approving sentence is much longer than the dissenting one, so it must not be quoted.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
          'rounds/r002_C.md': 'Short one. This is the longest dissenting sentence of the answer.\nVERDICT: REJECT\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.recommendation).toBe('act-with-note');
      expect(run.json.strongest_dissent).toBe('This is the longest dissenting sentence of the answer.');
    });

    it('counts COMMENT as a dissenting vote, shows it in the line and quotes its sentence as the dissent', () => {
      const run = summaryRun(
        { ...base, quorum: { met: true, valid: 3, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')] },
        {
          'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
          'rounds/r002_C.md': 'Ship it with a guard on the cache key.\nVERDICT: COMMENT\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.counts).toMatchObject({ APPROVE: 2, COMMENT: 1, REJECT: 0, ABSTAIN: 0 });
      expect(run.json.line).toBe('APPROVE 2, COMMENT 1, REJECT 0, ABSTAIN 0');
      expect(run.json.recommendation).toBe('act-with-note');
      expect(run.json.strongest_dissent).toBe('Ship it with a guard on the cache key.');
    });

    it('keeps a panel of APPROVE, COMMENT and COMMENT in quorum, so the recommendation is inconclusive and not no_quorum', () => {
      const run = summaryRun(
        { ...base, quorum: { met: true, valid: 3, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')] },
        {
          'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Ship it, with a note.\nVERDICT: COMMENT\n',
          'rounds/r002_C.md': 'Ship it, with a second note.\nVERDICT: COMMENT\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.quorum.met).toBe(true);
      expect(run.json.recommendation).toBe('inconclusive');
    });

    it('does not recommend act while a veto stands, and recommends act once no veto is recorded', () => {
      const seats = [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')];
      const quorum = { met: true, valid: 3, blind_seats: [] };
      const answers = {
        'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
        'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
        'rounds/r002_C.md': 'Ship it as well.\nVERDICT: APPROVE\n',
      };
      const clear = summaryRun({ ...base, quorum, seats, vetoes: [] }, answers);
      expect(clear.status, clear.stderr).toBe(0);
      expect(clear.json.recommendation).toBe('act');
      const vetoed = summaryRun(
        {
          ...base,
          quorum,
          seats,
          vetoes: [{ seat: 'C', persona: 'security', reason: 'Unsupported claim in the synthesis.' }],
          ratified: [{ seat: 'C', persona: 'security', verdict: 'reject', chair: false, blind: false }],
        },
        answers,
      );
      expect(vetoed.status, vetoed.stderr).toBe(0);
      expect(vetoed.json.recommendation).toBe('inconclusive');
      expect(vetoed.json.vetoes).toEqual([{ seat: 'C', persona: 'security', reason: 'Unsupported claim in the synthesis.' }]);
      expect(vetoed.json.warnings.join(' ')).toContain('veto by seat C (security)');
    });

    it('warns about a veto role whose ratification verdict is outside approve, comment and reject', () => {
      const seats = [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')];
      const quorum = { met: true, valid: 3, blind_seats: [] };
      const answers = {
        'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
        'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
        'rounds/r002_C.md': 'Ship it as well.\nVERDICT: APPROVE\n',
      };
      const run = summaryRun(
        {
          ...base,
          quorum,
          seats,
          vetoes: [],
          ratified: [{ seat: 'C', persona: 'security', verdict: 'rejected', chair: false, blind: false }],
        },
        answers,
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.unratified).toEqual([{ seat: 'C', persona: 'security', verdict: 'rejected', chair: false, blind: false }]);
      expect(run.json.warnings).toContain('veto role seat C (security) gave no usable verdict in the ratification: rejected');
    });

    it('does not recommend act-with-note while a veto stands, and keeps the veto in the warnings', () => {
      const seats = [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')];
      const quorum = { met: true, valid: 3, blind_seats: [] };
      const answers = {
        'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
        'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
        'rounds/r002_C.md': 'Ship it, with a guard on the cache key.\nVERDICT: REJECT\n',
      };
      const noted = summaryRun({ ...base, quorum, seats, vetoes: [] }, answers);
      expect(noted.status, noted.stderr).toBe(0);
      expect(noted.json.recommendation).toBe('act-with-note');
      const vetoed = summaryRun(
        {
          ...base,
          quorum,
          seats,
          vetoes: [{ seat: 'C', persona: 'security', reason: 'Unsupported claim in the synthesis.' }],
          ratified: [{ seat: 'C', persona: 'security', verdict: 'reject', chair: false, blind: false }],
        },
        answers,
      );
      expect(vetoed.status, vetoed.stderr).toBe(0);
      expect(vetoed.json.recommendation).toBe('inconclusive');
      expect(vetoed.json.strongest_dissent).toBeNull();
      expect(vetoed.json.warnings).toContain('veto by seat C (security): Unsupported claim in the synthesis.');
      expect(vetoed.json.warnings).toContain('a veto blocks act and act-with-note');
    });

    it('does not count the vote of a blind seat and does not quote its answer', () => {
      const run = summaryRun(
        {
          ...base,
          quorum: { met: true, valid: 2, blind_seats: ['C'] },
          seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), { ...seatOf('C', 'claude'), status: 'blind', blind: true }],
        },
        {
          'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
          'rounds/r002_C.md': 'This blind rejection sentence is very long and must never be quoted as dissent.\nVERDICT: REJECT\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.counts).toMatchObject({ APPROVE: 2, REJECT: 0, ABSTAIN: 1 });
      expect(run.json.seats[2]).toMatchObject({ seat: 'C', verdict: 'ABSTAIN' });
      expect(run.json.recommendation).toBe('act');
      expect(run.json.strongest_dissent).toBeNull();
      expect(run.json.warnings.join(' ')).toContain('seat C: blind');
    });

    it('quotes a dissenting sentence from prose only, skipping code blocks and the VERDICT line', () => {
      const run = summaryRun(
        { ...base, quorum: { met: true, valid: 3, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')] },
        {
          'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n',
          'rounds/r002_C.md': 'Drop it.\n```\nconst longLine = compute(); // a code comment far longer than the prose sentences.\n```\nNo.\n**VERDICT: REJECT**\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.recommendation).toBe('act-with-note');
      expect(run.json.strongest_dissent).toBe('Drop it.');
    });

    it('quotes the longest dissenting sentence for a reject majority, not a supporting sentence', () => {
      const run = summaryRun(
        { ...base, quorum: { met: true, valid: 3, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')] },
        {
          'rounds/r002_A.md': 'This rejecting supporter writes a sentence that is clearly longer than every dissenting sentence in this set.\nVERDICT: REJECT\n',
          'rounds/r002_B.md': 'No.\nVERDICT: REJECT\n',
          'rounds/r002_C.md': 'Yes, ship it.\nVERDICT: APPROVE\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.recommendation).toBe('do-not-act');
      expect(run.json.strongest_dissent).toBe('Yes, ship it.');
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
          'rounds/r002_B.md': 'Unclear.\n',
          'rounds/r002_C.md': 'Unclear too.\n',
        },
      );
      expect(run.status).toBe(1);
      expect(run.json.counts).toMatchObject({ APPROVE: 1, ABSTAIN: 2 });
      expect(run.json.quorum.met).toBe(false);
      expect(run.json.status).toBe('no_quorum');
      expect(run.json.recommendation).toBe('inconclusive');
    });

    it('reads the last VERDICT line of an answer, so a quoted earlier line does not decide', () => {
      const run = summaryRun(
        { ...base, quorum: { met: true, valid: 2, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini')] },
        {
          'rounds/r002_A.md': 'Seat B wrote:\nVERDICT: REJECT\nMy own view.\nVERDICT: APPROVE\n',
          'rounds/r002_B.md': 'Ship it.\nVERDICT: APPROVE\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.counts).toMatchObject({ APPROVE: 2, REJECT: 0 });
      expect(run.json.recommendation).toBe('act');
    });

    it('reads a VERDICT line with markdown emphasis and warns about an answer with no VERDICT line', () => {
      const run = summaryRun(
        {
          ...base,
          quorum: { met: true, valid: 3, blind_seats: [] },
          seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')],
        },
        {
          'rounds/r002_A.md': 'Ship it.\n**VERDICT: APPROVE**\n',
          'rounds/r002_B.md': 'Drop it.\nVERDICT: **REJECT**\n',
          'rounds/r002_C.md': 'No verdict line here.\n',
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.json.counts).toMatchObject({ APPROVE: 1, REJECT: 1, ABSTAIN: 1 });
      expect(run.json.seats[2]).toMatchObject({ seat: 'C', verdict: 'ABSTAIN' });
      expect(run.json.warnings.join(' ')).toContain('seat C');
    });

    it('reads a REJECT list item as the veto even after an APPROVE line, and keeps a list remark after a REJECT line', () => {
      const run = summaryRun(
        {
          ...base,
          quorum: { met: true, valid: 4, blind_seats: [] },
          seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude'), seatOf('D', 'codex')],
        },
        {
          'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n- VERDICT: REJECT because the cache key is unguarded.\n',
          'rounds/r002_B.md': 'Seat A wrote:\n> VERDICT: APPROVE\n- **VERDICT: REJECT** (blocks until the guard exists)\n',
          'rounds/r002_C.md': 'Drop it.\nVERDICT: REJECT\n- VERDICT: APPROVE once the guard exists.\n',
          'rounds/r002_D.md': 'Part A is fine.\n- VERDICT: APPROVE for part A\n- VERDICT: REJECT for part B\n',
        },
      );
      expect(run.json.seats.map((seat: { verdict: string }) => seat.verdict)).toEqual(['REJECT', 'REJECT', 'REJECT', 'REJECT']);
      expect(run.json.counts).toMatchObject({ APPROVE: 0, REJECT: 4 });
    });

    it('exits 4 and recommends nothing when one of the two votes comes from an unknown family', () => {
      const run = summaryRun(
        { ...base, quorum: { met: true, valid: 2, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'muse')] },
        { 'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n', 'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n' },
      );
      expect(run.status).toBe(4);
      expect(run.json.status).toBe('unverified_panel');
      expect(run.json.recommendation).toBe('inconclusive');
    });

    it('recommends nothing when both voters come from one family, even if the summary says quorum met', () => {
      const run = summaryRun(
        { ...base, quorum: { met: true, valid: 2, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'codex')] },
        { 'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n', 'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n' },
      );
      expect(run.status).toBe(3);
      expect(run.json.recommendation).toBe('inconclusive');
    });

    it('recommends nothing when the summary says quorum is not met', () => {
      const run = summaryRun(
        { ...base, quorum: { met: false, valid: 1, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')] },
        { 'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n', 'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n', 'rounds/r002_C.md': 'Ship it as well.\nVERDICT: APPROVE\n' },
      );
      expect(run.status).toBe(1);
      expect(run.json.status).toBe('no_quorum');
      expect(run.json.recommendation).toBe('inconclusive');
    });

    it('counts a seat with a null or missing answer file as ABSTAIN', () => {
      for (const answer of [null, 'rounds/missing.md']) {
        const run = summaryRun(
          { ...base, quorum: { met: true, valid: 2, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude', answer)] },
          { 'rounds/r002_A.md': 'Ship it.\nVERDICT: APPROVE\n', 'rounds/r002_B.md': 'Ship it too.\nVERDICT: APPROVE\n' },
        );
        expect(run.status, run.stderr).toBe(0);
        expect(run.json.counts).toMatchObject({ APPROVE: 2, ABSTAIN: 1 });
        expect(run.json.recommendation).toBe('act');
      }
    });

    it('recommends do-not-act on a reject majority and act on a unanimous approve', () => {
      const seats = [seatOf('A', 'codex'), seatOf('B', 'gemini'), seatOf('C', 'claude')];
      const rejected = summaryRun(
        { ...base, quorum: { met: true, valid: 3, blind_seats: [] }, seats },
        { 'rounds/r002_A.md': 'No.\nVERDICT: REJECT\n', 'rounds/r002_B.md': 'No too.\nVERDICT: REJECT\n', 'rounds/r002_C.md': 'Yes.\nVERDICT: APPROVE\n' },
      );
      expect(rejected.status, rejected.stderr).toBe(0);
      expect(rejected.json.recommendation).toBe('do-not-act');
      const approved = summaryRun(
        { ...base, quorum: { met: true, valid: 3, blind_seats: [] }, seats },
        { 'rounds/r002_A.md': 'Yes.\nVERDICT: APPROVE\n', 'rounds/r002_B.md': 'Yes too.\nVERDICT: APPROVE\n', 'rounds/r002_C.md': 'Yes as well.\nVERDICT: APPROVE\n' },
      );
      expect(approved.status, approved.stderr).toBe(0);
      expect(approved.json.recommendation).toBe('act');
    });

    it('refuses an answer path that leaves the run directory with exit 2 and prints nothing', () => {
      writeFileSync(join(dir, 'outside.md'), 'Outside the run.\nVERDICT: APPROVE\n');
      for (const answer of ['../outside.md', join(dir, 'outside.md')]) {
        const run = summaryRun(
          { ...base, quorum: { met: true, valid: 2, blind_seats: [] }, seats: [seatOf('A', 'codex', answer), seatOf('B', 'gemini')] },
          { 'rounds/r002_B.md': 'Ship it.\nVERDICT: APPROVE\n' },
        );
        expect(run.status).toBe(2);
        expect(run.stdout).toBe('');
      }
    });

    it('refuses an answer that is a symlink pointing outside the run directory with exit 2', () => {
      const runDir = mkdtempSync(join(dir, 'run-'));
      mkdirSync(join(runDir, 'rounds'), { recursive: true });
      writeFileSync(join(dir, 'linked-target.md'), 'Outside the run.\nVERDICT: APPROVE\n');
      symlinkSync(join(dir, 'linked-target.md'), join(runDir, 'rounds', 'r002_A.md'));
      writeFileSync(join(runDir, 'rounds', 'r002_B.md'), 'Ship it.\nVERDICT: APPROVE\n');
      const file = join(runDir, 'summary.json');
      writeFileSync(file, JSON.stringify({ ...base, quorum: { met: true, valid: 2, blind_seats: [] }, seats: [seatOf('A', 'codex'), seatOf('B', 'gemini')] }));
      const result = spawnSync(process.execPath, [script, '--summary', file], { encoding: 'utf8', timeout: 15000 });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
    });
  });
});

describe('council run to tally', () => {
  // Runs one council round on the stub providers codex, gemini and claude in a temporary project, then returns the
  // summary.json and the tally of it. CHAIN_REJECT_BIN answers REJECT; CHAIN_BLIND_BIN answers a quote of a function that
  // does not exist, so the runner marks that seat blind.
  async function runChain(flags: Parameters<typeof startCouncilRun>[0]['flags'], stubs: Record<string, string>) {
    const project = mkdtempSync(join(homedir(), 'omc-debate-chain-'));
    const binDir = join(project, 'bin');
    mkdirSync(binDir, { recursive: true });
    for (const name of ['codex', 'gemini', 'claude']) {
      const path = join(binDir, name);
      writeFileSync(path, STUB_PROVIDER, 'utf8');
      chmodSync(path, 0o755);
    }
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(project, 'state');
    clearSecurityConfigCache();
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        OMC_COUNCIL: '1',
        OMC_COUNCIL_ROSTER: 'codex,gemini,claude',
        ...stubs,
      };
      const start = await startCouncilRun({
        cwd: project,
        env,
        task: 'Should the cache ship?',
        contextFiles: [],
        argv: ['council', 'run'],
        flags,
      });
      expect(start.exitCode, start.message).toBe(0);
      const runDir = start.runDir as string;
      expect((await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 })).exitCode).toBe(0);
      const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
      const run = spawnSync(process.execPath, [script, '--summary', join(runDir, 'summary.json')], { encoding: 'utf8', timeout: 15000 });
      return { summary, run };
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      clearSecurityConfigCache();
      rmSync(project, { recursive: true, force: true });
    }
  }

  it('tallies the summary.json of a debate run on stub providers with the expected counts', async () => {
    const { run } = await runChain({ mode: 'debate', rounds: 1 }, { CHAIN_REJECT_BIN: 'claude' });
    expect(run.status, run.stderr).toBe(0);
    const json = JSON.parse(run.stdout);
    expect(json.counts).toMatchObject({ APPROVE: 2, REJECT: 1, ABSTAIN: 0 });
    expect(json.line).toBe('APPROVE 2, REJECT 1, ABSTAIN 0');
    expect(json.quorum).toMatchObject({ met: true });
    expect(json.status).toBe('ok');
    expect(json.recommendation).toBe('act-with-note');
    expect(json.strongest_dissent).toContain('Doradca 2 raises a point [1].');
    expect(json.strongest_dissent).not.toContain('VERDICT');
  });

  it('keeps a blind seat out of the count even when its answer says REJECT, and names it in the warnings', async () => {
    // The runner's seat record for a blind seat carries status and blind, which debate-tally reads as seats[].blind.
    const { summary, run } = await runChain({ depth: 'quick', members: 3 }, { CHAIN_REJECT_BIN: 'gemini', CHAIN_BLIND_BIN: 'gemini' });
    expect(summary.seats[1]).toMatchObject({ seat: 'B', provider: 'gemini', status: 'blind', blind: true });
    expect(run.status, run.stderr).toBe(0);
    const json = JSON.parse(run.stdout);
    expect(json.counts).toMatchObject({ APPROVE: 2, REJECT: 0, ABSTAIN: 1 });
    expect(json.recommendation).toBe('act');
    expect(json.strongest_dissent).toBeNull();
    expect(json.warnings).toContain('seat B: blind; its vote is not counted');
  });
});
