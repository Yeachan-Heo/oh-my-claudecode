import { z } from 'zod';
import type { WatchCheckRun } from './policy.js';

/** Capture output and status input share one byte ceiling so every capture is consumable. */
export const MAX_OBSERVATION_BYTES = 16 * 1024 * 1024;

const text = z.string().trim().min(1).max(4096);
const timestamp = z.string().datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)), 'timestamp must represent a finite instant');
const normalized = <const Values extends readonly [string, ...string[]]>(values: Values) =>
  z.preprocess((value) => typeof value === 'string' ? value.toLowerCase() : value, z.enum(values));

export const watchIdentitySchema = z.object({
  owner: text.regex(/^[a-zA-Z0-9-]+$/),
  repo: text.regex(/^[a-zA-Z0-9_.-]+$/),
  number: z.number().int().positive().safe(),
  baseRefName: text,
  headRefName: text,
  headSha: z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/),

}).strict();
export type WatchIdentity = z.infer<typeof watchIdentitySchema>;

const failureSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('checks-unavailable'), retryable: z.literal(true), detail: text }).strict(),
  z.object({ kind: z.literal('json-parse'), retryable: z.literal(true), detail: text }).strict(),
  z.object({ kind: z.literal('missing-key'), retryable: z.literal(true), detail: text }).strict(),
  z.object({ kind: z.literal('command-exit'), retryable: z.literal(true), detail: text, code: z.number().int().refine((n) => n !== 0) }).strict(),
  z.object({ kind: z.literal('invalid-context'), retryable: z.literal(false), detail: text }).strict(),
]);
export type WatchQueryFailure = z.infer<typeof failureSchema>;

const checkSchema = z.object({ name: text, state: normalized(['pass', 'fail', 'pending', 'skipping', 'cancel']) }).strict();
const noChecksHistorySchema = z.object({ identity: watchIdentitySchema, observedAt: timestamp }).strict();
const checksSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('available'), source: z.enum(['gh-pr-checks', 'graphql-rollup']),
    checks: z.array(checkSchema).nonempty().max(10000).readonly(), firstSeen: noChecksHistorySchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal('configured-none'), evidence: text,
    firstSeen: noChecksHistorySchema.optional(),
  }).strict(),
  z.object({ kind: z.literal('unavailable'), failure: failureSchema }).strict(),
]);
export type WatchChecks = z.infer<typeof checksSchema>;

const threadsSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('available'),
    threads: z.array(z.object({ id: text, resolved: z.boolean(), inScope: z.boolean() }).strict()).max(10000).readonly(),
  }).strict(),
  z.object({ kind: z.literal('unavailable'), failure: failureSchema }).strict(),
]);

const snapshotSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('open'), identity: watchIdentitySchema,
    mergeable: normalized(['mergeable', 'conflicting', 'unknown']),
    mergeStateStatus: normalized(['clean', 'unstable', 'blocked', 'unknown', 'behind', 'dirty', 'draft', 'has_hooks', 'conflicting']),
    reviewDecision: z.preprocess((value) => value === '' || value === null ? 'none' : value, normalized(['approved', 'changes_requested', 'review_required', 'none'])),
    reviewRequired: z.boolean(), isDraft: z.boolean(), checks: checksSchema, threads: threadsSchema,
  }).strict(),
  z.object({ state: z.literal('closed'), identity: watchIdentitySchema, mergedAt: z.null() }).strict(),
  z.object({ state: z.literal('merged'), identity: watchIdentitySchema, mergedAt: timestamp }).strict(),
]);
export type WatchSnapshot = z.infer<typeof snapshotSchema>;
export type WatchNonEmpty<T> = readonly [T, ...T[]];
const snapshotsSchema = z.array(snapshotSchema).nonempty().max(1000);

export function parseWatchSnapshots(value: unknown): WatchNonEmpty<WatchSnapshot> {
  return snapshotsSchema.parse(value);
}

export function sameWatchIdentity(a: WatchIdentity, b: WatchIdentity): boolean {
  return a.owner === b.owner && a.repo === b.repo && a.number === b.number &&
    a.baseRefName === b.baseRefName && a.headRefName === b.headRefName && a.headSha === b.headSha;
}

const observationSchema = z.object({
  schemaVersion: z.literal(1), sequence: z.number().int().positive().safe(), observedAt: timestamp,
  mode: z.enum(['single', 'stack', 'queued-stack']),
  targets: z.array(watchIdentitySchema).nonempty().max(1000),
  snapshots: z.array(snapshotSchema).nonempty().max(1000),
}).strict().superRefine((value, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  if (value.mode === 'single' && value.targets.length !== 1) invalid('single mode requires exactly one target');
  if (value.targets.length !== value.snapshots.length) invalid('every target requires exactly one snapshot');
  const seen = new Set<string>();
  value.targets.forEach((target, index) => {
    const key = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`;
    if (seen.has(key)) invalid('duplicate target identity');
    seen.add(key);
    const row = value.snapshots[index];
    if (!row || !sameWatchIdentity(target, row.identity)) invalid(`snapshot ${index} does not match its target repository, PR, base, and head`);
  });
});

export interface WatchObservation {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly observedAt: string;
  readonly mode: 'single' | 'stack' | 'queued-stack';
  readonly targets: WatchNonEmpty<WatchIdentity>;
  readonly snapshots: WatchNonEmpty<WatchSnapshot>;
}

export function parseWatchObservation(value: unknown): WatchObservation {
  return observationSchema.parse(value);
}

/** Empty reads never establish that checks are not configured. */
export function resolveWatchChecks(
  fast: readonly WatchCheckRun[] | null,
  graphql: readonly WatchCheckRun[] | null,
): WatchChecks {
  const checks = fast?.length ? fast : graphql;
  if (!checks?.length) return {
    kind: 'unavailable',
    failure: { kind: 'checks-unavailable', retryable: true, detail: 'fast path and GraphQL checks are unavailable or empty' },
  };
  return { kind: 'available', source: fast?.length ? 'gh-pr-checks' : 'graphql-rollup', checks: [checks[0], ...checks.slice(1)] };
}
