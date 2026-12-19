import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendLedgerEntry,
  appendVerificationReceipt,
  assessVerificationReceipt,
  defaultLedgerPath,
  readLedger,
  readVerificationReceipts,
  type TrustedVerificationRequirements,
  type VerificationReceipt,
  type VerificationReceiptContext,
} from '../index.js';

const UNIT = 'node --test\n# declared command with a\ttab';
const TYPECHECK = 'npm run typecheck';
const LIVE = 'node scripts/live-check.mjs --flow checkout';
const OTHER_LIVE = 'node scripts/live-check.mjs --flow refund';

function check(
  command: string,
  startedAt = '2026-12-13T10:00:00Z',
  finishedAt = '2026-12-13T10:01:00Z',
): VerificationReceipt['checks'][number] {
  return {
    command,
    executed: true,
    exitCode: 0,
    startedAt,
    finishedAt,
    evidence: { artifact: 'verification/declared.log', sha256: 'c'.repeat(64) },
  };
}

function receipt(overrides: Partial<VerificationReceipt> = {}): VerificationReceipt {
  return {
    schemaVersion: 1,
    repositoryId: 'repo:staghorn',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    source: 'committed-head',
    authorIds: ['actor:author'],
    verifierId: 'actor:verifier',
    verificationMode: 'non-author',
    verifiedAt: '2026-12-13T10:02:00Z',
    verdict: 'unit-test-verified',
    checks: [check(UNIT)],
    ...overrides,
  };
}

function context(overrides: Partial<VerificationReceiptContext> = {}): VerificationReceiptContext {
  return {
    repositoryId: 'repo:staghorn',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    source: 'committed-head',
    authorIds: ['actor:author'],
    verifierId: 'actor:verifier',
    verificationMode: 'non-author',
    now: '2026-12-13T10:03:00Z',
    maxAgeMs: 3_600_000,
    ...overrides,
  };
}

function policy(
  requiredCommands: readonly string[],
  liveCommands?: readonly string[],
): TrustedVerificationRequirements {
  return liveCommands === undefined
    ? { requiredCommands }
    : { requiredCommands, liveCommands };
}

let root: string;
let ledgerPath: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-assessment-'));
  ledgerPath = join(root, '.omc', 'state', 'verification-ledger.tsv');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('verification receipt policy assessment', () => {
  it('matches the documented standalone receipt, context, and policy contract', async () => {
    const declared: VerificationReceipt = {
      schemaVersion: 1,
      repositoryId: 'repo-id',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      source: 'committed-head',
      authorIds: ['login-a'],
      verificationMode: 'non-author',
      verifierId: 'login-b',
      verifiedAt: '2026-10-26T00:05:00Z',
      verdict: 'unit-test-verified',
      checks: [{
        command: 'npm test',
        executed: true,
        exitCode: 0,
        startedAt: '2026-10-26T00:00:00Z',
        finishedAt: '2026-10-26T00:04:00Z',
        evidence: { artifact: 'artifacts/npm-test.log', sha256: 'c'.repeat(64) },
      }],
    };
    const current: VerificationReceiptContext = {
      repositoryId: 'repo-id',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      source: 'committed-head',
      authorIds: ['login-a'],
      verificationMode: 'non-author',
      verifierId: 'login-b',
      now: '2026-10-26T00:06:00Z',
      maxAgeMs: 3_600_000,
    };
    const requirements: TrustedVerificationRequirements = { requiredCommands: ['npm test'] };

    expect(defaultLedgerPath()).toContain('verification-ledger.tsv');
    await appendVerificationReceipt(ledgerPath, declared, current);
    const [persisted] = await readVerificationReceipts(ledgerPath);
    expect(assessVerificationReceipt(persisted, current, requirements)).toEqual({
      accepted: true,
      receipt: declared,
    });
  });

  it('assesses a fresh receipt read back through the existing locked ledger writer', async () => {
    const declared = receipt({
      checks: [check(UNIT), check(TYPECHECK, '2026-12-13T10:00:30Z', '2026-12-13T10:01:30Z')],
    });
    await appendVerificationReceipt(ledgerPath, declared, context());

    const [persisted] = await readVerificationReceipts(ledgerPath);
    expect(persisted).toEqual(declared);
    expect(assessVerificationReceipt(persisted, context(), policy([UNIT, TYPECHECK]))).toEqual({
      accepted: true,
      receipt: persisted,
    });
  });

  it('keeps legacy rows readable beside an assessed receipt without rewriting the ledger', async () => {
    await appendLedgerEntry(ledgerPath, {
      ts: '2026-12-13T09:00:00Z',
      kind: 'verify',
      verdict: 'type-check-only',
      evidence: 'tsc --noEmit',
    });
    await appendVerificationReceipt(ledgerPath, receipt(), context());
    const before = readFileSync(ledgerPath, 'utf8');

    const [persisted] = await readVerificationReceipts(ledgerPath);
    expect(assessVerificationReceipt(persisted, context(), policy([UNIT]))).toEqual({
      accepted: true,
      receipt: persisted,
    });
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before);
    expect(await readLedger(ledgerPath)).toHaveLength(2);
  });

  it('rejects when a trusted required command has no matching declared check', () => {
    expect(assessVerificationReceipt(receipt(), context(), policy([UNIT, TYPECHECK]))).toEqual({
      accepted: false,
      reason: 'missing-required-checks',
      missingCommands: [TYPECHECK],
    });
  });

  it('reports every missing required command in policy order', () => {
    expect(
      assessVerificationReceipt(receipt(), context(), policy([TYPECHECK, UNIT, 'npm run build'])),
    ).toEqual({
      accepted: false,
      reason: 'missing-required-checks',
      missingCommands: [TYPECHECK, 'npm run build'],
    });
  });

  it('accepts extra declared checks that the trusted policy does not require', () => {
    const declared = receipt({ checks: [check(UNIT), check(TYPECHECK)] });
    expect(assessVerificationReceipt(declared, context(), policy([UNIT]))).toEqual({
      accepted: true,
      receipt: declared,
    });
  });

  it('does not let the receipt supply its own required coverage', () => {
    const declared = receipt({ checks: [check(UNIT), check(TYPECHECK)] });
    expect(assessVerificationReceipt(declared, context(), policy(['npm run build']))).toEqual({
      accepted: false,
      reason: 'missing-required-checks',
      missingCommands: ['npm run build'],
    });
  });

  it('matches commands exactly, including embedded newlines and tabs', () => {
    expect(assessVerificationReceipt(receipt(), context(), policy([UNIT]))).toEqual({
      accepted: true,
      receipt: receipt(),
    });
    const flattened = UNIT.replace('\n', ' ');
    expect(assessVerificationReceipt(receipt(), context(), policy([flattened]))).toEqual({
      accepted: false,
      reason: 'missing-required-checks',
      missingCommands: [flattened],
    });
    expect(
      assessVerificationReceipt(
        receipt({ checks: [check(`${UNIT}\n`)] }),
        context(),
        policy([UNIT]),
      ),
    ).toEqual({
      accepted: false,
      reason: 'missing-required-checks',
      missingCommands: [UNIT],
    });
    expect(
      assessVerificationReceipt(
        receipt({ checks: [check('npm run test')] }),
        context(),
        policy(['npm run *']),
      ),
    ).toEqual({
      accepted: false,
      reason: 'missing-required-checks',
      missingCommands: ['npm run *'],
    });
  });

  it('rejects a live policy when a trusted live command has no matching declared check', () => {
    const declared = receipt({ checks: [check(UNIT)], verdict: 'live-ui-verified' });
    expect(assessVerificationReceipt(declared, context(), policy([UNIT], [LIVE]))).toEqual({
      accepted: false,
      reason: 'missing-live-checks',
      missingCommands: [LIVE],
    });
  });

  it('reports every missing live command rather than accepting the live marker alone', () => {
    const declared = receipt({
      checks: [check(UNIT), check(LIVE)],
      verdict: 'live-ui-verified',
    });
    expect(
      assessVerificationReceipt(declared, context(), policy([UNIT], [LIVE, OTHER_LIVE])),
    ).toEqual({
      accepted: false,
      reason: 'missing-live-checks',
      missingCommands: [OTHER_LIVE],
    });
  });

  it('rejects live coverage when the receipt declares a non-live verdict', () => {
    const declared = receipt({ checks: [check(UNIT), check(LIVE)] });
    expect(assessVerificationReceipt(declared, context(), policy([UNIT], [LIVE]))).toEqual({
      accepted: false,
      reason: 'live-verdict-required',
      missingCommands: [],
    });
  });

  it('rejects a type-check-only receipt under a live policy even with the command declared', () => {
    const declared = receipt({ checks: [check(TYPECHECK)], verdict: 'type-check-only' });
    expect(
      assessVerificationReceipt(declared, context(), policy([TYPECHECK], [TYPECHECK])),
    ).toEqual({
      accepted: false,
      reason: 'live-verdict-required',
      missingCommands: [],
    });
  });

  it('accepts a declared live verdict with exact successful live checks', () => {
    const declared = receipt({
      checks: [check(UNIT), check(LIVE)],
      verdict: 'live-ui-verified',
    });
    expect(assessVerificationReceipt(declared, context(), policy([UNIT, LIVE], [LIVE]))).toEqual({
      accepted: true,
      receipt: declared,
    });
  });

  const freshnessChanges: [string, Partial<VerificationReceiptContext>, string][] = [
    ['repository', { repositoryId: 'repo:other' }, 'repository-mismatch'],
    ['stale base', { baseSha: 'd'.repeat(40) }, 'stale-base'],
    ['stale head', { headSha: 'e'.repeat(40) }, 'stale-head'],
    ['authors', { authorIds: ['actor:other-author'] }, 'authors-mismatch'],
    ['verifier', { verifierId: 'actor:other-verifier' }, 'verifier-mismatch'],
    ['mode', { verificationMode: 'self' }, 'verification-mode-mismatch'],
    ['future', { now: '2026-12-13T10:01:59Z' }, 'future-verification'],
    ['expiry', { now: '2026-12-13T11:01:00.001Z' }, 'expired'],
  ];
  it.each(freshnessChanges)(
    'rejects a stale %s context before accepting declared coverage',
    (_name, change, reason) => {
      expect(assessVerificationReceipt(receipt(), context(change), policy([UNIT]))).toEqual({
        accepted: false,
        reason,
        missingCommands: [],
      });
    },
  );

  it('accepts a self receipt only under matching self facts and refuses a non-author fallback', () => {
    const selfDeclared = receipt({
      authorIds: ['actor:author'],
      verifierId: 'actor:author',
      verificationMode: 'self',
    });
    const selfFacts = context({ verifierId: 'actor:author', verificationMode: 'self' });
    expect(assessVerificationReceipt(selfDeclared, selfFacts, policy([UNIT]))).toEqual({
      accepted: true,
      receipt: selfDeclared,
    });
    expect(assessVerificationReceipt(selfDeclared, context(), policy([UNIT]))).toEqual({
      accepted: false,
      reason: 'verification-mode-mismatch',
      missingCommands: [],
    });
    expect(
      assessVerificationReceipt(
        receipt(),
        context({ verifierId: 'actor:verifier', verificationMode: 'self' }),
        policy([UNIT]),
      ),
    ).toEqual({
      accepted: false,
      reason: 'verification-mode-mismatch',
      missingCommands: [],
    });
  });

  const invalidPolicies: [string, unknown][] = [
    ['missing policy', undefined],
    ['null policy', null],
    ['non-object policy', ['npm test']],
    ['missing required list', {}],
    ['non-array required list', { requiredCommands: 'npm test' }],
    ['empty required list', { requiredCommands: [] }],
    ['blank required command', { requiredCommands: ['   '] }],
    ['enclosing whitespace command', { requiredCommands: [' npm test'] }],
    ['non-string required command', { requiredCommands: [42] }],
    ['duplicate required commands', { requiredCommands: ['npm test', 'npm test'] }],
    ['unknown policy field', { requiredCommands: ['npm test'], optionalCommands: ['npm run lint'] }],
    ['empty live list', { requiredCommands: ['npm test'], liveCommands: [] }],
    ['blank live command', { requiredCommands: ['npm test'], liveCommands: [' '] }],
    ['non-string live command', { requiredCommands: ['npm test'], liveCommands: [42] }],
    ['duplicate live commands', { requiredCommands: ['npm test'], liveCommands: ['live', 'live'] }],
    ['non-array live list', { requiredCommands: ['npm test'], liveCommands: 'live' }],
  ];
  it.each(invalidPolicies)('rejects %s with invalid-policy', (_name, invalid) => {
    expect(assessVerificationReceipt(receipt(), context(), invalid)).toEqual({
      accepted: false,
      reason: 'invalid-policy',
      missingCommands: [],
    });
  });

  const earlyFailures: [string, VerificationReceipt, unknown, string][] = [
    ['invalid receipt', receipt({ verifiedAt: 'yesterday' }), context(), 'invalid-receipt'],
    ['stale receipt', receipt(), context({ headSha: 'd'.repeat(40) }), 'stale-head'],
    ['invalid context', receipt(), { ...context(), now: 'yesterday' }, 'invalid-context'],
    [
      'non-finite context time',
      receipt(),
      { ...context(), now: '2026-12-13T10:03:00+99:99' },
      'invalid-context',
    ],
  ];
  it.each(earlyFailures)(
    'fails %s before policy validation',
    (_name, declared, current, reason) => {
      expect(
        assessVerificationReceipt(declared, current, { requiredCommands: [] }),
      ).toEqual({
        accepted: false,
        reason,
        missingCommands: [],
      });
    },
  );
});
