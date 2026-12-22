/**
 * effect_commit: a protected effect is performed by the provider, never by the model's own tool call.
 *
 * The journal record is written before the provider is called. A key that was already dispatched, or whose outcome is
 * unknown, is only ever queried: the provider is never asked to accept the same key twice. A record left in intent was
 * never sent (the creator marks it dispatched before it calls the provider), so the first retry claims it and sends the
 * accept; the claim is one locked transition, so two racing retries send one accept. A claim that did not move the record
 * is never allowed to send accept, and a recovered intent is requalified against the current rules and provider. A lost
 * answer leaves the record as outcome_unknown until the owner settles it. While one caller holds the accept fence of a
 * record, no other caller queries it, so an accept still in flight is never moved to outcome_unknown.
 */

import { z } from 'zod';
import { EFFECT_KIND_PATTERN, type EffectRule } from '../../../scripts/lib/effect-accept.mjs';
import {
  callProvider,
  KILL_GRACE_MS,
  PROVIDER_TIMEOUT_MS,
  readProviderDecision,
  readProviderDescription,
} from './provider.js';
import { EffectKeySchema, EffectScopeSchema, isBoundedJsonValue } from './schemas.js';
import {
  beginEffect,
  effectRecordPath,
  findEffectRecordsByKey,
  isTerminalState,
  readEffectRecord,
  sha256Hex,
  transitionEffect,
} from './journal.js';
import { acquireFileLockSync, releaseFileLockSync, type FileLockHandle } from '../../lib/file-lock.js';
import type { EffectDecision, EffectRecord, TransitionResult } from './types.js';

const EFFECT_ID_MAX_CHARS = 200;
const ARGS_MAX_BYTES = 64 * 1024;
const ARGS_MAX_DEPTH = 64;
const EffectArgsSchema = z.record(z.string(), z.unknown());

export type EffectErrorCode =
  | 'invalid_input'
  | 'provider_not_configured'
  | 'provider_not_qualified'
  | 'binding_conflict'
  | 'outcome_unknown'
  | 'owner_decision_required'
  | 'effect_not_found'
  | 'effect_ambiguous'
  | 'effect_already_settled'
  | 'effect_not_dispatched';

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

export type OwnerResolution = { ok: true; record: EffectRecord } | { ok: false; error: EffectErrorCode; message: string };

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
  const checked = validateInput(input);
  if (!checked.ok) return { ok: false, error: 'invalid_input', message: checked.problem };

  const binding = { effect_kind: input.effect_kind, args: checked.args, session_id: options.sessionId ?? null };
  const bindingSha256 = sha256Hex(canonicalJson(binding));
  const record = readEffectRecord(options.stateDir, input.effect_kind, input.effect_id);
  if (record) {
    if (record.binding_sha256 !== bindingSha256) {
      return { ok: false, error: 'binding_conflict', message: `effect ${input.effect_id} was already recorded with other arguments` };
    }
    if (isTerminalState(record.state)) return outcomeOf(record, true);
  }
  if (!options.providerCommand) {
    return { ok: false, error: 'provider_not_configured', message: 'OMC_EFFECT_PROVIDER_CMD is not set' };
  }

  const locator: Locator = {
    stateDir: options.stateDir,
    scope: input.effect_kind,
    key: input.effect_id,
    bindingSha256,
    binding,
    providerCommand: options.providerCommand,
    timeoutMs: options.timeoutMs ?? PROVIDER_TIMEOUT_MS,
  };
  const guarantee = requiredGuarantee(options.rules, input.effect_kind);
  if (guarantee && (!record || record.state === 'intent')) {
    // Describe sends no accept, so qualification runs before the fence, and a racing caller may still settle the key. A
    // surviving intent is qualified here too, so a describe that stalls never holds the fence.
    const refusal = await qualifyProvider(locator, guarantee);
    if (refusal) return refusalUnlessSettled(locator, refusal);
  }
  const fence = acquireAcceptFence(locator);
  if (!fence) return outcomeWhileFenced(locator);
  try {
    return await commitFenced(locator);
  } finally {
    releaseFileLockSync(fence);
  }
}

/** Runs with the accept fence held: this caller alone creates, claims, accepts or queries the record. */
async function commitFenced(locator: Locator): Promise<EffectCommitOutcome> {
  let record = readEffectRecord(locator.stateDir, locator.scope, locator.key);
  if (!record) {
    const began = beginEffect({ stateDir: locator.stateDir, scope: locator.scope, key: locator.key, bindingSha256: locator.bindingSha256 });
    if (began.status === 'created') return dispatchFromClaim(locator, claimIntent(locator));
    record = began.record;
  }
  if (record.binding_sha256 !== locator.bindingSha256) {
    return { ok: false, error: 'binding_conflict', message: `effect ${locator.key} was already recorded with other arguments` };
  }
  if (record.state === 'intent') return dispatchFromClaim(locator, claimIntent(locator));
  if (isTerminalState(record.state)) return outcomeOf(record, true);
  return queryProvider(locator);
}

/**
 * The accept fence: a lock file beside the record, held by one caller for the accept or query on that record. Its holder is
 * never reclaimed while alive. A fence whose holder is gone (the PID is dead, or another process has taken it) is reclaimed
 * once two provider rounds should have ended: each round lasts at most the timeout plus the kill grace. That age is a
 * heuristic, not a guarantee: only the parent ends the provider tree, and a detached provider child on POSIX can outlive its
 * round, so the provider may still be running when the fence is reclaimed.
 */
function acquireAcceptFence(locator: Locator): FileLockHandle | null {
  const fencePath = `${effectRecordPath(locator.stateDir, locator.scope, locator.key)}.accept.lock`;
  return acquireFileLockSync(fencePath, {
    timeoutMs: 0,
    staleLockMs: 2 * (locator.timeoutMs + KILL_GRACE_MS),
    recordOwnerStart: true,
  });
}

/**
 * Another caller holds the fence: report the stored outcome. While its accept or query runs on a dispatched record, that is
 * outcome_unknown. A record still in intent, or not yet created, is only being claimed, so the caller is asked to retry.
 */
function outcomeWhileFenced(locator: Locator): EffectCommitOutcome {
  const current = readEffectRecord(locator.stateDir, locator.scope, locator.key);
  if (current && current.binding_sha256 !== locator.bindingSha256) {
    return { ok: false, error: 'binding_conflict', message: `effect ${locator.key} was already recorded with other arguments` };
  }
  if (current && isTerminalState(current.state)) return outcomeOf(current, true);
  if (!current || current.state === 'intent') return busyOutcome(locator.key);
  return unknownOutcome(locator.key);
}

function busyOutcome(key: string): EffectCommitOutcome {
  return { ok: false, error: 'outcome_unknown', message: `another caller is settling effect ${key} now; retry once it returns` };
}

/** Settle an unconfirmed effect with the owner's decision. Only an interactive terminal can do this. */
export function resolveEffectByOwner(input: {
  stateDir: string;
  effectId: string;
  decision: EffectDecision;
  stdinIsTTY: boolean;
}): OwnerResolution {
  if (!input.stdinIsTTY) {
    return { ok: false, error: 'owner_decision_required', message: 'run this command from a terminal: only the owner settles an effect' };
  }
  if (!EffectKeySchema.safeParse(input.effectId).success) {
    return { ok: false, error: 'invalid_input', message: 'effectId must be valid Unicode without lone surrogates' };
  }
  const found = findEffectRecordsByKey(input.stateDir, input.effectId);
  if (found.length === 0) return { ok: false, error: 'effect_not_found', message: `no record for effect ${input.effectId}` };
  if (found.length > 1) {
    return { ok: false, error: 'effect_ambiguous', message: `effect ${input.effectId} exists in more than one scope` };
  }
  const [current] = found;
  if (current.state === 'intent') {
    return {
      ok: false,
      error: 'effect_not_dispatched',
      message: `effect ${input.effectId} is still intent and must be retried before the owner can settle it`,
    };
  }
  const settled = transitionEffect({
    stateDir: input.stateDir,
    scope: current.scope,
    key: current.key,
    to: input.decision,
    receipt: { decision: input.decision, receipt_id: null, projection: null, source: 'owner' },
  });
  if (settled.status !== 'updated') {
    return { ok: false, error: 'effect_already_settled', message: `effect ${input.effectId} is already ${settled.record.state}` };
  }
  return { ok: true, record: settled.record };
}

/**
 * Move an intent record to dispatched, which makes this caller the one that sends accept. Another caller that moved the
 * record first makes the transition throw; that caller is not the sender, so it returns undefined and never sends.
 */
function claimIntent(locator: Locator): TransitionResult | undefined {
  try {
    return transitionEffect({
      stateDir: locator.stateDir,
      scope: locator.scope,
      key: locator.key,
      bindingSha256: locator.bindingSha256,
      to: 'dispatched',
    });
  } catch {
    return undefined;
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

/**
 * A qualification refusal must not hide a record another caller moved while describe was in flight. Only an intent record is
 * still unsent: past intent, another caller has sent accept or is sending it, so the refusal would be false and the outcome
 * is outcome_unknown.
 */
function refusalUnlessSettled(locator: Locator, refusal: EffectCommitOutcome): EffectCommitOutcome {
  const current = readEffectRecord(locator.stateDir, locator.scope, locator.key);
  if (!current) return refusal;
  if (current.binding_sha256 !== locator.bindingSha256) {
    return { ok: false, error: 'binding_conflict', message: `effect ${locator.key} was already recorded with other arguments` };
  }
  if (isTerminalState(current.state)) return outcomeOf(current, true);
  return current.state === 'intent' ? refusal : unknownOutcome(locator.key);
}

type ValidatedInput = { ok: true; args: Record<string, unknown> } | { ok: false; problem: string };

/**
 * Check the identifiers against the journal storage domain and normalize args through JSON, so the hash and the
 * provider receive the same representation with no non-JSON objects of their own.
 */
function validateInput(input: EffectCommitInput): ValidatedInput {
  if (
    typeof input.effect_kind !== 'string' ||
    !EFFECT_KIND_PATTERN.test(input.effect_kind) ||
    !EffectScopeSchema.safeParse(input.effect_kind).success
  ) {
    return {
      ok: false,
      problem: 'effect_kind must be lowercase letters, digits, _ or -, starting with a letter, and not a reserved device name',
    };
  }
  if (
    typeof input.effect_id !== 'string' ||
    input.effect_id === '' ||
    input.effect_id.length > EFFECT_ID_MAX_CHARS ||
    !EffectKeySchema.safeParse(input.effect_id).success
  ) {
    return { ok: false, problem: `effect_id must be 1 to ${EFFECT_ID_MAX_CHARS} characters without lone surrogates` };
  }
  if (input.args === null || typeof input.args !== 'object' || Array.isArray(input.args)) {
    return { ok: false, problem: 'args must be an object' };
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(input.args);
  } catch {
    return { ok: false, problem: 'args must be plain JSON' };
  }
  if (text === undefined) return { ok: false, problem: 'args must be plain JSON' };
  if (Buffer.byteLength(text) > ARGS_MAX_BYTES) {
    return { ok: false, problem: `args must be at most ${ARGS_MAX_BYTES} bytes as JSON` };
  }
  const parsedValue = JSON.parse(text) as unknown;
  const validation = EffectArgsSchema.safeParse(parsedValue);
  if (!validation.success) return { ok: false, problem: 'args must serialize to a JSON object' };
  if (!isBoundedJsonValue(parsedValue, ARGS_MAX_DEPTH)) {
    return { ok: false, problem: `args must nest at most ${ARGS_MAX_DEPTH} levels deep` };
  }
  // Use the parsed JSON object, not Zod's rebuilt copy: a Zod 3 record drops an own __proto__ key.
  return { ok: true, args: parsedValue as Record<string, unknown> };
}

/**
 * Send accept only when this caller's claim moved the record to dispatched. A record another caller already settled
 * returns its stored outcome; a record another caller is dispatching is queried, never accepted a second time.
 */
async function dispatchFromClaim(locator: Locator, transition: TransitionResult | undefined): Promise<EffectCommitOutcome> {
  if (transition?.status === 'updated') return sendAccept(locator);
  if (transition?.status === 'binding_conflict') {
    return { ok: false, error: 'binding_conflict', message: `effect ${locator.key} was already recorded with other arguments` };
  }
  if (transition?.status === 'unchanged' && isTerminalState(transition.record.state)) {
    return outcomeOf(transition.record, true);
  }
  return queryProvider(locator);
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
  return unconfirmed(locator);
}

async function queryProvider(locator: Locator): Promise<EffectCommitOutcome> {
  const call = await callProvider(
    locator.providerCommand,
    { op: 'query', effect_id: locator.key, binding: locator.binding },
    locator.timeoutMs,
  );
  const known = call.ok ? readProviderDecision(call.value) : undefined;
  if (known) return settleWith(locator, known, true);
  return unconfirmed(locator);
}

/**
 * The provider did not confirm the effect: a dispatched record becomes outcome_unknown. A record that is already
 * outcome_unknown keeps that state, and a record that the owner or a racing caller settled keeps its decision.
 */
function unconfirmed(locator: Locator): EffectCommitOutcome {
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
    // The state graph refuses outcome_unknown -> outcome_unknown and intent -> outcome_unknown. The first is a state
    // that is already right, or that another caller may have settled terminal after the refused move; anything else is
    // a real error.
    const current = readEffectRecord(locator.stateDir, locator.scope, locator.key);
    if (!current || (current.state !== 'outcome_unknown' && !isTerminalState(current.state))) throw error;
    record = current;
  }
  if (isTerminalState(record.state)) return outcomeOf(record, true);
  return unknownOutcome(locator.key);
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
