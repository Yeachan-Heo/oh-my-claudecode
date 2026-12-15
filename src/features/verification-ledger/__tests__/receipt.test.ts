import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendLedgerEntry,
  appendVerificationReceipt,
  isVerificationReceiptFresh,
  LEDGER_HEADER,
  readLedger,
  readVerificationReceipts,
  validateVerificationReceipt,
  verificationReceiptFreshnessReason,
  type VerificationReceipt,
  type VerificationReceiptContext,
} from '../../index.js';

function receipt(): VerificationReceipt {
  return {
    schemaVersion: 1,
    repositoryId: 'repo:local-checkout',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    source: 'committed-head',
    authorIds: ['actor:writer'],
    verifierId: 'actor:verifier',
    verificationMode: 'non-author',
    verifiedAt: '2026-12-13T10:02:00Z',
    verdict: 'unit-test-verified',
    checks: [{
      command: 'node --test\n# declared command with a\ttab',
      executed: true,
      exitCode: 0,
      startedAt: '2026-12-13T10:00:00Z',
      finishedAt: '2026-12-13T10:01:00Z',
      evidence: { artifact: 'verification/test.log', sha256: 'c'.repeat(64) },
    }],
  };
}

function context(): VerificationReceiptContext {
  return {
    repositoryId: 'repo:local-checkout',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    source: 'committed-head',
    authorIds: ['actor:writer'],
    verifierId: 'actor:verifier',
    verificationMode: 'non-author',
    now: '2026-12-13T10:03:00Z',
    maxAgeMs: 3_600_000,
  };
}

let root: string;
let ledgerPath: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-receipt-'));
  ledgerPath = join(root, '.omc', 'state', 'verification-ledger.tsv');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('verification receipts', () => {
  it('round-trips an exact-base/head receipt through the existing seven-cell ledger', async () => {
    const declared = receipt();
    await appendVerificationReceipt(ledgerPath, declared, context());

    const entries = await readLedger(ledgerPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'verification-receipt',
      ref: 'repo:local-checkout',
      sha: 'b'.repeat(40),
      verdict: 'unit-test-verified',
      verifier: 'actor:verifier',
    });
    const persisted = await readVerificationReceipts(ledgerPath);
    expect(persisted).toEqual([declared]);
    expect(isVerificationReceiptFresh(persisted[0], context())).toBe(true);
    const lines = readFileSync(ledgerPath, 'utf8').trimEnd().split('\n');
    expect(lines[0]).toBe(LEDGER_HEADER);
    expect(lines[1].split('\t')).toHaveLength(7);
  });

  it.each([
    ['repository', { repositoryId: 'repo:another-checkout' }, 'repository-mismatch'],
    ['base', { baseSha: 'd'.repeat(40) }, 'stale-base'],
    ['head', { headSha: 'e'.repeat(40) }, 'stale-head'],
    ['authors', { authorIds: ['actor:other-writer'] }, 'authors-mismatch'],
    ['verifier', { verifierId: 'actor:other-verifier' }, 'verifier-mismatch'],
    ['mode', { verificationMode: 'self' }, 'verification-mode-mismatch'],
    ['time', { now: '2026-12-13T11:01:00.001Z' }, 'expired'],
    ['future verification', { now: '2026-12-13T10:01:59Z' }, 'future-verification'],
  ] satisfies [string, Partial<VerificationReceiptContext>, string][])('retains history but refuses freshness or a new append after a change in %s', async (_name, change, reason) => {
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    const [persisted] = await readVerificationReceipts(ledgerPath);
    const changed = { ...context(), ...change };
    const before = readFileSync(ledgerPath, 'utf8');
    expect(verificationReceiptFreshnessReason(persisted, changed)).toBe(reason);
    expect(isVerificationReceiptFresh(persisted, changed)).toBe(false);
    await expect(appendVerificationReceipt(ledgerPath, persisted, changed)).rejects.toThrow();
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before);
  });

  it('distinguishes self verification from a non-author receipt', async () => {
    const declared = { ...receipt(), verifierId: 'actor:writer', verificationMode: 'self' };
    const current = { ...context(), verifierId: 'actor:writer', verificationMode: 'self' } satisfies VerificationReceiptContext;
    expect(validateVerificationReceipt(declared).valid).toBe(true);
    await appendVerificationReceipt(ledgerPath, declared, current);
    const [persisted] = await readVerificationReceipts(ledgerPath);
    expect(isVerificationReceiptFresh(persisted, current)).toBe(true);
    expect(verificationReceiptFreshnessReason(persisted, context())).toBe('verification-mode-mismatch');
    expect(validateVerificationReceipt({ ...declared, verificationMode: 'non-author' }).valid).toBe(false);
    expect(validateVerificationReceipt({ ...receipt(), verificationMode: 'self' }).valid).toBe(false);
  });

  it('compares the complete author set independent of its order', () => {
    const declared = { ...receipt(), authorIds: ['actor:writer', 'actor:coauthor'] };
    expect(isVerificationReceiptFresh(declared, {
      ...context(), authorIds: ['actor:coauthor', 'actor:writer'],
    })).toBe(true);
    expect(isVerificationReceiptFresh(declared, context())).toBe(false);
    expect(validateVerificationReceipt({ ...declared, verifierId: 'actor:coauthor' }).valid).toBe(false);
  });

  it('expires on the oldest executed check, not the time a receipt was recorded', () => {
    const declared = receipt();
    expect(isVerificationReceiptFresh(declared, {
      ...context(), now: '2026-12-13T11:01:00Z',
    })).toBe(true);
    expect(isVerificationReceiptFresh({
      ...declared, verifiedAt: '2026-12-13T11:30:00Z',
    }, { ...context(), now: '2026-12-13T11:31:00Z' })).toBe(false);
  });

  it.each([
    ['missing repository', { repositoryId: undefined }],
    ['missing base', { baseSha: undefined }],
    ['missing head', { headSha: undefined }],
    ['abbreviated SHA', { headSha: 'abc123' }],
    ['mixed SHA algorithms', { headSha: 'b'.repeat(64) }],
    ['missing source', { source: undefined }],
    ['dirty source', { source: 'working-tree' }],
    ['missing version', { schemaVersion: undefined }],
    ['unknown version', { schemaVersion: 2 }],
    ['missing authors', { authorIds: undefined }],
    ['empty authors', { authorIds: [] }],
    ['empty author identity', { authorIds: [''] }],
    ['duplicate authors', { authorIds: ['actor:writer', 'actor:writer'] }],
    ['missing verifier', { verifierId: undefined }],
    ['formula-leading verifier', { verifierId: '=actor:verifier' }],
    ['missing mode', { verificationMode: undefined }],
    ['author claiming non-author', { verifierId: 'actor:writer' }],
    ['invalid timestamp', { verifiedAt: 'yesterday' }],
    ['unknown fields', { patchId: 'b'.repeat(40) }],
    ['gate state', { verdict: 'ready' }],
    ['failed verdict', { verdict: 'verifier-failed' }],
    ['missing checks', { checks: undefined }],
    ['no checks', { checks: [] }],
  ])('rejects %s before creating ledger state', async (_name, change) => {
    const invalid = { ...receipt(), ...change };
    expect(validateVerificationReceipt(invalid)).toEqual({ valid: false, reason: 'invalid-receipt' });
    expect(isVerificationReceiptFresh(invalid, context())).toBe(false);
    await expect(appendVerificationReceipt(ledgerPath, invalid, context())).rejects.toThrow();
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it.each([
    ['missing command', { command: undefined }],
    ['blank command', { command: '  ' }],
    ['gate poll without execution', { executed: false }],
    ['absent execution', { executed: undefined }],
    ['failed execution', { exitCode: 1 }],
    ['missing exit code', { exitCode: undefined }],
    ['missing evidence', { evidence: undefined }],
    ['unstructured evidence', { evidence: 'green' }],
    ['empty artifact', { evidence: { artifact: '', sha256: 'c'.repeat(64) } }],
    ['missing digest', { evidence: { artifact: 'test.log' } }],
    ['malformed digest', { evidence: { artifact: 'test.log', sha256: 'green' } }],
    ['unrecognised evidence', { evidence: { artifact: 'test.log', sha256: 'c'.repeat(64), gate: 'ready' } }],
    ['missing start', { startedAt: undefined }],
    ['missing finish', { finishedAt: undefined }],
    ['reversed check times', { finishedAt: '2026-12-13T09:00:00Z' }],
    ['check after receipt', { finishedAt: '2026-12-13T10:04:00Z' }],
  ])('rejects a check with %s without adding a row', async (_name, change) => {
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    const before = readFileSync(ledgerPath, 'utf8');
    const declared = receipt();
    const invalid = { ...declared, checks: [{ ...declared.checks[0], ...change }] };
    expect(validateVerificationReceipt(invalid).valid).toBe(false);
    await expect(appendVerificationReceipt(ledgerPath, invalid, context())).rejects.toThrow();
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before);
  });

  it.each([
    undefined,
    {},
    { ...context(), authorIds: [] },
    { ...context(), verifierId: undefined },
    { ...context(), verifierId: '' },
    { ...context(), authorIds: ['actor:writer', 'actor:writer'] },
    { ...context(), source: 'working-tree' },
    { ...context(), now: 'invalid' },
    { ...context(), maxAgeMs: -1 },
    { ...context(), maxAgeMs: Number.POSITIVE_INFINITY },
  ])('fails closed with incomplete or invalid current facts %#', (invalid) => {
    expect(verificationReceiptFreshnessReason(receipt(), invalid)).toBe('invalid-context');
    expect(isVerificationReceiptFresh(receipt(), invalid)).toBe(false);
  });

  it('rejects non-finite timestamps instead of treating their age as fresh', async () => {
    const invalidCurrent = { ...context(), now: '2026-12-13T10:03:00+99:99' };
    expect(verificationReceiptFreshnessReason(receipt(), invalidCurrent)).toBe('invalid-context');
    expect(isVerificationReceiptFresh(receipt(), invalidCurrent)).toBe(false);
    await expect(appendVerificationReceipt(ledgerPath, receipt(), invalidCurrent)).rejects.toThrow();
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('rejects any failed check and expires when any executed check is too old', () => {
    const declared = receipt();
    const second = { ...declared.checks[0], finishedAt: '2026-12-13T10:02:00Z' };
    const multiple = { ...declared, checks: [second, declared.checks[0]] };
    expect(isVerificationReceiptFresh(multiple, {
      ...context(), now: '2026-12-13T11:01:01Z',
    })).toBe(false);
    expect(validateVerificationReceipt({
      ...declared, checks: [declared.checks[0], { ...second, exitCode: 1 }],
    }).valid).toBe(false);
  });

  it('propagates a real ledger write failure without overwriting state', async () => {
    const stateParent = join(root, '.omc');
    writeFileSync(stateParent, 'existing non-directory state');
    await expect(appendVerificationReceipt(ledgerPath, receipt(), context())).rejects.toThrow();
    expect(readFileSync(stateParent, 'utf8')).toBe('existing non-directory state');
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('keeps legacy entries and their evidence readable beside receipts', async () => {
    await appendLedgerEntry(ledgerPath, {
      ts: '2026-10-24T00:00:00Z', kind: 'verify', sha: 'abc123',
      verdict: 'type-check-only', evidence: 'tsc --noEmit',
    });
    const oldRow = readFileSync(ledgerPath, 'utf8');
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    expect(readFileSync(ledgerPath, 'utf8').startsWith(oldRow)).toBe(true);
    const entries = await readLedger(ledgerPath);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ sha: 'abc123', evidence: 'tsc --noEmit' });
    expect(await readVerificationReceipts(ledgerPath)).toEqual([receipt()]);
  });

  it('shares the existing lock with concurrent legacy and receipt writers', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => i % 2
      ? appendVerificationReceipt(ledgerPath, { ...receipt(), verifierId: `actor:verifier-${i}` }, {
        ...context(), verifierId: `actor:verifier-${i}`,
      })
      : appendLedgerEntry(ledgerPath, {
        ts: '2026-12-13T10:02:00Z', kind: 'verify',
        verdict: 'type-check-only', evidence: `legacy ${i}`,
      })));
    const lines = readFileSync(ledgerPath, 'utf8').trimEnd().split('\n');
    expect(lines.filter((line) => line === LEDGER_HEADER)).toHaveLength(1);
    expect(lines).toHaveLength(13);
    expect(lines.every((line) => line.split('\t').length === 7)).toBe(true);
    expect(await readLedger(ledgerPath)).toHaveLength(12);
    expect(await readVerificationReceipts(ledgerPath)).toHaveLength(6);
  });

  it.each([
    'omc-verification-receipt/v1:{',
    'omc-verification-receipt/v1:{}',
    'omc-verification-receipt/v1:null',
    'not-a-receipt',
  ])('rejects malformed or missing persisted receipt evidence %s', async (evidence) => {
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    await appendLedgerEntry(ledgerPath, {
      ts: '2026-12-13T10:03:00Z', kind: 'verification-receipt',
      verdict: 'unit-test-verified', evidence,
    });
    await expect(readVerificationReceipts(ledgerPath)).rejects.toThrow();
  });

  it.each([
    ['unknown verdict', (cells: string[]) => { cells[4] = 'unknown'; }],
    ['blank verdict', (cells: string[]) => { cells[4] = ' '; }],
    ['blank timestamp', (cells: string[]) => { cells[0] = ' '; }],
    ['blank evidence', (cells: string[]) => { cells[5] = ''; }],
    ['whitespace evidence', (cells: string[]) => { cells[5] = ' '; }],
    ['missing verifier cell', (cells: string[]) => { cells.pop(); }],
    ['truncated after kind', (cells: string[]) => { cells.splice(2); }],
    ['extra cell', (cells: string[]) => { cells.push('extra'); }],
    ['evidence-only tag with unknown verdict', (cells: string[]) => {
      cells[1] = 'verify';
      cells[4] = 'unknown';
    }],
    ['evidence-only tag with missing verifier cell', (cells: string[]) => {
      cells[1] = 'verify';
      cells.pop();
    }],
  ] satisfies [string, (cells: string[]) => void][])('rejects a raw receipt with %s among mixed rows', async (_name, corrupt) => {
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    const validRow = readFileSync(ledgerPath, 'utf8').trimEnd().split('\n')[1];
    const cells = validRow.split('\t');
    corrupt(cells);
    const legacyRow = '2026-12-13T10:02:00Z\tverify\t\t\ttype-check-only\ttsc --noEmit\t';
    writeFileSync(ledgerPath, [
      LEDGER_HEADER, legacyRow, validRow, 'malformed legacy row', cells.join('\t'), validRow, '',
    ].join('\n'));

    // The general ledger remains tolerant, but cannot hide a damaged receipt.
    expect(await readLedger(ledgerPath)).toHaveLength(3);
    await expect(readVerificationReceipts(ledgerPath)).rejects.toThrow();
  });

  it('ignores malformed nonreceipt rows while reading receipts from a CRLF ledger', async () => {
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    const validRow = readFileSync(ledgerPath, 'utf8').trimEnd().split('\n')[1];
    writeFileSync(ledgerPath, [
      LEDGER_HEADER,
      'malformed legacy row',
      '2026-12-13T10:02:00Z\tverify\t\t\tunknown\tlegacy evidence\t',
      '2026-12-13T10:02:00Z\tverify\t\t\ttype-check-only\t \t',
      validRow,
      '',
    ].join('\r\n'));
    expect(await readLedger(ledgerPath)).toHaveLength(1);
    expect(await readVerificationReceipts(ledgerPath)).toEqual([receipt()]);
  });

  it('returns no receipts for a missing ledger', async () => {
    expect(await readVerificationReceipts(ledgerPath)).toEqual([]);
  });

  it.each([
    [0, '2026-12-13T10:03:00Z'],
    [1, 'verify'],
    [2, 'repo:other'],
    [3, 'd'.repeat(40)],
    [4, 'type-check-only'],
    [6, 'actor:writer'],
  ])('rejects conflicting persisted metadata in cell %s', async (index, value) => {
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    const lines = readFileSync(ledgerPath, 'utf8').trimEnd().split('\n');
    const cells = lines[1].split('\t');
    cells[index] = value;
    writeFileSync(ledgerPath, `${lines[0]}\n${cells.join('\t')}\n`);
    await expect(readVerificationReceipts(ledgerPath)).rejects.toThrow();
  });
});
