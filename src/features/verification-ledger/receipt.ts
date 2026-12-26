import { z } from 'zod';
import { withFileLock, lockPathFor } from '../../lib/file-lock.js';
import { appendLedgerEntry, readLedgerRows, VERIFICATION_VERDICTS } from './ledger.js';

const cell = z.string().min(1).refine(
  (value) => value === value.trim() && !/[\t\r\n]/.test(value) && !/^[=+\-@]/.test(value),
);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const timestamp = z.string().datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const authors = z.array(cell).min(1).refine((ids) => new Set(ids).size === ids.length);
const binding = z.object({
  repositoryId: cell,
  baseSha: sha,
  headSha: sha,
  source: z.literal('committed-head'),
  authorIds: authors,
  verificationMode: z.enum(['non-author', 'self']),
});
const receiptSchema = binding.extend({
  schemaVersion: z.literal(1),
  verifierId: cell,
  verifiedAt: timestamp,
  verdict: z.enum(VERIFICATION_VERDICTS).exclude(['verifier-blocked', 'verifier-failed']),
  checks: z.array(z.object({
    command: z.string().refine((value) => value.trim().length > 0),
    executed: z.literal(true),
    exitCode: z.literal(0),
    startedAt: timestamp,
    finishedAt: timestamp,
    evidence: z.object({
      artifact: cell,
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict(),
  }).strict()).min(1),
}).strict().refine((receipt) => {
  const isAuthor = receipt.authorIds.includes(receipt.verifierId);
  return (receipt.verificationMode === 'self' ? isAuthor : !isAuthor)
    && receipt.baseSha.length === receipt.headSha.length
    && receipt.checks.every((check) => Date.parse(check.startedAt) <= Date.parse(check.finishedAt)
      && Date.parse(check.finishedAt) <= Date.parse(receipt.verifiedAt));
});
const contextSchema = binding.extend({
  verifierId: cell,
  now: timestamp,
  maxAgeMs: z.number().finite().nonnegative(),
}).strict().refine((context) => context.baseSha.length === context.headSha.length);

/** Declared execution evidence, not authenticated execution or authorship. */
export type VerificationReceipt = z.infer<typeof receiptSchema>;
export type VerificationReceiptContext = z.infer<typeof contextSchema>;
export type VerificationReceiptReason =
  | 'invalid-receipt' | 'invalid-context' | 'repository-mismatch'
  | 'stale-base' | 'stale-head' | 'authors-mismatch' | 'verifier-mismatch'
  | 'verification-mode-mismatch' | 'future-verification' | 'expired';
export type VerificationReceiptValidation =
  | { valid: true; receipt: VerificationReceipt }
  | { valid: false; reason: VerificationReceiptReason };

const RECEIPT_KIND = 'verification-receipt';
const EVIDENCE_PREFIX = 'omc-verification-receipt/v1:';

export function validateVerificationReceipt(value: unknown): VerificationReceiptValidation {
  const parsed = receiptSchema.safeParse(value);
  return parsed.success
    ? { valid: true, receipt: parsed.data }
    : { valid: false, reason: 'invalid-receipt' };
}

function validateFreshReceipt(value: unknown, context: unknown): VerificationReceiptValidation {
  const validated = validateVerificationReceipt(value);
  if (!validated.valid) return validated;
  const current = contextSchema.safeParse(context);
  if (!current.success) return { valid: false, reason: 'invalid-context' };
  const receipt = validated.receipt;
  const expected = current.data;
  let reason: VerificationReceiptReason | undefined;
  if (receipt.repositoryId !== expected.repositoryId) reason = 'repository-mismatch';
  else if (receipt.baseSha !== expected.baseSha) reason = 'stale-base';
  else if (receipt.headSha !== expected.headSha) reason = 'stale-head';
  else if (receipt.authorIds.length !== expected.authorIds.length
    || receipt.authorIds.some((id) => !expected.authorIds.includes(id))) reason = 'authors-mismatch';
  else if (receipt.verificationMode !== expected.verificationMode) reason = 'verification-mode-mismatch';
  else if (receipt.verifierId !== expected.verifierId) reason = 'verifier-mismatch';
  else if (Date.parse(receipt.verifiedAt) > Date.parse(expected.now)) reason = 'future-verification';
  else if (receipt.checks.some((check) => Date.parse(expected.now)
    - Date.parse(check.finishedAt) > expected.maxAgeMs)) reason = 'expired';
  return reason ? { valid: false, reason } : validated;
}

export function verificationReceiptFreshnessReason(
  value: unknown,
  context: unknown,
): VerificationReceiptReason | null {
  const validated = validateFreshReceipt(value, context);
  return validated.valid ? null : validated.reason;
}

export function isVerificationReceiptFresh(value: unknown, context: unknown): boolean {
  return verificationReceiptFreshnessReason(value, context) === null;
}

/** Reuse the ledger's lock and seven-cell format. Invalid or stale receipts never append. */
export async function appendVerificationReceipt(
  ledgerPath: string,
  value: unknown,
  context: VerificationReceiptContext,
): Promise<void> {
  const validated = validateFreshReceipt(value, context);
  if (!validated.valid) throw new Error(`verification receipt rejected: ${validated.reason}`);
  const receipt = validated.receipt;
  await appendLedgerEntry(ledgerPath, {
    ts: receipt.verifiedAt,
    kind: RECEIPT_KIND,
    ref: receipt.repositoryId,
    sha: receipt.headSha,
    verdict: receipt.verdict,
    evidence: EVIDENCE_PREFIX + JSON.stringify(receipt),
    verifier: receipt.verifierId,
  });
}

/** Read history, including stale receipts. Call isVerificationReceiptFresh before using a receipt. */
export async function readVerificationReceipts(ledgerPath: string): Promise<VerificationReceipt[]> {
  const receipts: VerificationReceipt[] = [];
  const rows = await withFileLock(lockPathFor(ledgerPath), () => readLedgerRows(ledgerPath),
    { timeoutMs: 30_000, retryDelayMs: 25, staleLockMs: 30_000 });
  for (const cells of rows) {
    const [ts, kind, ref, sha, verdict, evidence, verifier] = cells;
    const entry = {
      ts: ts?.trim(), kind: kind?.trim(), ref, sha,
      verdict: verdict?.trim(), evidence: evidence ?? '', verifier,
    };
    if (entry.kind !== RECEIPT_KIND && !entry.evidence.startsWith(EVIDENCE_PREFIX)) continue;
    if (cells.length !== 7) throw new Error('malformed verification receipt row');
    if (entry.kind !== RECEIPT_KIND || !entry.evidence.startsWith(EVIDENCE_PREFIX)) {
      throw new Error('conflicting verification receipt evidence');
    }
    let value: unknown;
    try {
      value = JSON.parse(entry.evidence.slice(EVIDENCE_PREFIX.length));
    } catch {
      throw new Error('malformed verification receipt evidence');
    }
    const validated = validateVerificationReceipt(value);
    if (!validated.valid) throw new Error('invalid persisted verification receipt');
    const receipt = validated.receipt;
    if (entry.ts !== receipt.verifiedAt || entry.ref !== receipt.repositoryId
      || entry.sha !== receipt.headSha || entry.verifier !== receipt.verifierId
      || entry.verdict !== receipt.verdict) {
      throw new Error('conflicting verification receipt metadata');
    }
    receipts.push(receipt);
  }
  return receipts;
}
