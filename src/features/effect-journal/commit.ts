/**
 * effect_commit: a protected effect is performed by the provider, never by the model's own tool call.
 *
 * The journal record is written before the provider is called. A key that was already dispatched, or whose outcome is
 * unknown, is only ever queried: the provider is never asked to accept the same key twice. A record left in intent was
 * never sent (the creator marks it dispatched before it calls the provider), so the first retry claims it and sends the
 * accept; the claim is one locked transition, so two racing retries send one accept. A lost answer leaves the record as
 * outcome_unknown; a retry only queries it, and only the provider's answer settles it.
 */

import { EFFECT_KIND_PATTERN, type EffectRule } from '../../../scripts/lib/effect-accept.mjs';
import { callProvider, PROVIDER_TIMEOUT_MS, readProviderDecision, readProviderDescription } from './provider.js';
import {
  beginEffect,
  isTerminalState,
  readEffectRecord,
  sha256Hex,
  transitionEffect,
} from './journal.js';
import type { EffectDecision, EffectRecord } from './types.js';

const EFFECT_ID_MAX_CHARS = 200;
const ARGS_MAX_BYTES = 64 * 1024;

export type EffectErrorCode =
  | 'invalid_input'
  | 'provider_not_configured'
  | 'provider_not_qualified'
  | 'binding_conflict'
  | 'outcome_unknown';

export interface EffectCommitInput {
  effect_kind: string;
  effect_id: string;
  args: Record<string, unknown>;
}

export interface EffectCommitOptions {
  stateDir: string;
  providerCommand: string | undefined;
  sessionId: string | undefined;
  rules: EffectRule[];
  timeoutMs?: number;
}

export type EffectCommitOutcome =
  | { ok: true; decision: EffectDecision; receipt_id: string | null; projection: Record<string, unknown> | null; replayed: boolean }
  | { ok: false; error: EffectErrorCode; message: string };

interface Locator {
  stateDir: string;
  scope: string;
  key: string;
  bindingSha256: string;
  binding: Record<string, unknown>;
  providerCommand: string;
  timeoutMs: number;
}

export async function effectCommit(input: EffectCommitInput, options: EffectCommitOptions): Promise<EffectCommitOutcome> {
  const problem = inputProblem(input);
  if (problem) return { ok: false, error: 'invalid_input', message: problem };

  const binding = { effect_kind: input.effect_kind, args: input.args, session_id: options.sessionId ?? null };
  const locator: Locator = {
    stateDir: options.stateDir,
    scope: input.effect_kind,
    key: input.effect_id,
    bindingSha256: sha256Hex(canonicalJson(binding)),
    binding,
    providerCommand: options.providerCommand ?? '',
    timeoutMs: options.timeoutMs ?? PROVIDER_TIMEOUT_MS,
  };

  let providerQualified = false;
  let record = readEffectRecord(locator.stateDir, locator.scope, locator.key);
  if (!record) {
    if (!locator.providerCommand) return providerNotConfigured();
    const guarantee = requiredGuarantee(options.rules, input.effect_kind);
    if (guarantee) {
      const refusal = await qualifyProvider(locator, guarantee);
      if (refusal) return refusal;
      providerQualified = true;
    }
    const began = beginEffect({ stateDir: locator.stateDir, scope: locator.scope, key: locator.key, bindingSha256: locator.bindingSha256 });
    // A new record is claimed through the same checked transition as a recovered one: another process may have claimed
    // or settled it before this caller runs.
    record = began.record;
  }
  if (record.binding_sha256 !== locator.bindingSha256) {
    return { ok: false, error: 'binding_conflict', message: `effect ${locator.key} was already recorded with other arguments` };
  }
  // A settled record replays its stored receipt without a provider: the provider command is only required when the
  // effect must still be sent or queried.
  if (isTerminalState(record.state)) return outcomeOf(record, true);
  if (!locator.providerCommand) return providerNotConfigured();
  if (record.state === 'intent') {
    // An intent was never sent, so the current rules must qualify the provider before this caller claims it and sends
    // the one accept. A crash may have happened before the first send, long before the current policy existed.
    if (!providerQualified) {
      const guarantee = requiredGuarantee(options.rules, input.effect_kind);
      if (guarantee) {
        const refusal = await qualifyProvider(locator, guarantee);
        if (refusal) return refusal;
      }
    }
    if (claimIntent(locator)) return sendAccept(locator);
    record = readEffectRecord(locator.stateDir, locator.scope, locator.key);
    if (record && isTerminalState(record.state)) return outcomeOf(record, true);
  }
  return queryProvider(locator);
}

function providerNotConfigured(): EffectCommitOutcome {
  return { ok: false, error: 'provider_not_configured', message: 'OMC_EFFECT_PROVIDER_CMD is not set' };
}

/**
 * Move an intent record to dispatched, which makes this caller the one that sends accept. Another caller that moved the
 * record first makes the transition throw; that caller is not the sender, so it returns false and queries instead.
 */
function claimIntent(locator: Locator): boolean {
  try {
    return transitionEffect({
      stateDir: locator.stateDir,
      scope: locator.scope,
      key: locator.key,
      bindingSha256: locator.bindingSha256,
      to: 'dispatched',
    }).status === 'updated';
  } catch {
    return false;
  }
}

/** Canonical JSON: object keys sorted at every level, so one set of arguments has one binding digest. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [key, sortKeys(source[key])]));
  }
  return value;
}

/** The guarantee that a rule of this effect kind requires before the provider may be sent the effect, if any. */
function requiredGuarantee(rules: EffectRule[], effectKind: string): string | undefined {
  const requires = rules.filter((rule) => rule.effect_kind === effectKind).map((rule) => rule.require);
  if (requires.includes('strict')) return 'strict_provider_acceptance_v0';
  if (requires.includes('explicit_no_blind_retry')) return 'explicit_no_blind_retry_v0';
  return undefined;
}

/**
 * Refuse before dispatch unless the provider declares the guarantee and can read back a decision. A provider that cannot
 * read back leaves every lost answer in outcome_unknown for good, so it does not qualify. Nothing is written and nothing is
 * sent.
 */
async function qualifyProvider(locator: Locator, guarantee: string): Promise<EffectCommitOutcome | undefined> {
  const call = await callProvider(locator.providerCommand, { op: 'describe' }, locator.timeoutMs);
  const description = call.ok ? readProviderDescription(call.value) : undefined;
  if (description?.guarantees.includes(guarantee) && description.readback) return undefined;
  return { ok: false, error: 'provider_not_qualified', message: `the provider does not declare ${guarantee}; the effect was not sent` };
}

function inputProblem(input: EffectCommitInput): string | undefined {
  if (typeof input.effect_kind !== 'string' || !EFFECT_KIND_PATTERN.test(input.effect_kind)) {
    return 'effect_kind must be lowercase letters, digits, _ or -, starting with a letter';
  }
  if (typeof input.effect_id !== 'string' || input.effect_id === '' || input.effect_id.length > EFFECT_ID_MAX_CHARS) {
    return `effect_id must be 1 to ${EFFECT_ID_MAX_CHARS} characters`;
  }
  if (input.args === null || typeof input.args !== 'object' || Array.isArray(input.args)) return 'args must be an object';
  let text: string | undefined;
  try {
    text = JSON.stringify(input.args);
  } catch {
    return 'args must be plain JSON';
  }
  if (Buffer.byteLength(text ?? '') > ARGS_MAX_BYTES) return `args must be at most ${ARGS_MAX_BYTES} bytes as JSON`;
  return undefined;
}

/** Send accept for a record this caller has already moved to dispatched. */
async function sendAccept(locator: Locator): Promise<EffectCommitOutcome> {
  const call = await callProvider(
    locator.providerCommand,
    { op: 'accept', effect_id: locator.key, binding: locator.binding },
    locator.timeoutMs,
  );
  const decision = call.ok ? readProviderDecision(call.value) : undefined;
  if (decision) return settleWith(locator, decision, false);
  return unconfirmed(locator, true);
}

async function queryProvider(locator: Locator): Promise<EffectCommitOutcome> {
  const call = await callProvider(
    locator.providerCommand,
    { op: 'query', effect_id: locator.key, binding: locator.binding },
    locator.timeoutMs,
  );
  const known = call.ok ? readProviderDecision(call.value) : undefined;
  if (known) return settleWith(locator, known, true);
  return unconfirmed(locator, false);
}

/**
 * The provider did not confirm the effect: a dispatched record becomes outcome_unknown. A record that is already
 * outcome_unknown keeps that state, and a record that a racing caller settled keeps its decision. Only the sender may
 * turn its live dispatch into outcome_unknown; a racing query lets the sender finish, or waits for the lease to expire.
 */
function unconfirmed(locator: Locator, ownsDispatch: boolean): EffectCommitOutcome {
  if (!ownsDispatch) {
    const current = readEffectRecord(locator.stateDir, locator.scope, locator.key);
    if (current?.state === 'dispatched' && !dispatchLeaseExpired(current, locator.timeoutMs)) return unknownOutcome(locator.key);
  }
  let record: EffectRecord;
  try {
    record = transitionEffect({
      stateDir: locator.stateDir,
      scope: locator.scope,
      key: locator.key,
      bindingSha256: locator.bindingSha256,
      to: 'outcome_unknown',
    }).record;
  } catch (error) {
    // The state graph refuses outcome_unknown -> outcome_unknown and intent -> outcome_unknown. Only the first is a state
    // that is already right; anything else is a real error.
    const current = readEffectRecord(locator.stateDir, locator.scope, locator.key);
    if (current?.state !== 'outcome_unknown') throw error;
    record = current;
  }
  if (isTerminalState(record.state)) return outcomeOf(record, true);
  return unknownOutcome(locator.key);
}

/** A dispatch older than twice the provider timeout no longer has a live sender, so a query may settle it as unknown. */
function dispatchLeaseExpired(record: EffectRecord, timeoutMs: number): boolean {
  const dispatchedAt = Date.parse(record.updated_at);
  return !Number.isFinite(dispatchedAt) || Date.now() - dispatchedAt >= timeoutMs * 2;
}

function settleWith(
  locator: Locator,
  decision: { decision: EffectDecision; receipt_id: string; projection: Record<string, unknown> },
  queried: boolean,
): EffectCommitOutcome {
  const settled = transitionEffect({
    stateDir: locator.stateDir,
    scope: locator.scope,
    key: locator.key,
    bindingSha256: locator.bindingSha256,
    to: decision.decision,
    receipt: { decision: decision.decision, receipt_id: decision.receipt_id, projection: decision.projection, source: 'provider' },
  });
  return outcomeOf(settled.record, queried || settled.status === 'unchanged');
}

function outcomeOf(record: EffectRecord, replayed: boolean): EffectCommitOutcome {
  const receipt = record.receipt;
  if (!receipt || !isTerminalState(record.state)) return unknownOutcome(record.key);
  return { ok: true, decision: receipt.decision, receipt_id: receipt.receipt_id, projection: receipt.projection, replayed };
}

function unknownOutcome(key: string): EffectCommitOutcome {
  return {
    ok: false,
    error: 'outcome_unknown',
    message: `the provider did not confirm effect ${key}; a retry asks the provider and never accepts again; the owner must settle it`,
  };
}
