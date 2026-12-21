/**
 * effect_commit: a protected effect is performed by the provider, never by the model's own tool call.
 *
 * The journal record is written before the provider is called. A key that was already dispatched, or whose outcome is
 * unknown, is only ever queried: the provider is never asked to accept the same key twice. A lost answer leaves the
 * record as outcome_unknown until the owner settles it with `omc effect resolve`.
 */

import { EFFECT_KIND_PATTERN, type EffectRule } from '../../../scripts/lib/effect-accept.mjs';
import { callProvider, PROVIDER_TIMEOUT_MS, readProviderDecision, readProviderDescription } from './provider.js';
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
import type { EffectDecision, EffectRecord } from './types.js';

const EFFECT_ID_MAX_CHARS = 200;
const ARGS_MAX_BYTES = 64 * 1024;

export type EffectErrorCode =
  | 'invalid_input'
  | 'provider_not_configured'
  | 'provider_not_qualified'
  | 'session_required'
  | 'binding_conflict'
  | 'outcome_unknown'
  | 'owner_decision_required'
  | 'effect_not_found'
  | 'effect_ambiguous'
  | 'effect_already_settled'
  | 'effect_in_flight';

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
  const problem = inputProblem(input);
  if (problem) return { ok: false, error: 'invalid_input', message: problem };
  if (!options.providerCommand) {
    return { ok: false, error: 'provider_not_configured', message: 'OMC_EFFECT_PROVIDER_CMD is not set' };
  }
  // The binding names the session, so an effect without one could not be told apart from another session's.
  if (!options.sessionId) {
    return { ok: false, error: 'session_required', message: 'no session id: set OMC_SESSION_ID; the effect was not sent' };
  }

  const binding = { effect_kind: input.effect_kind, args: input.args, session_id: options.sessionId ?? null };
  const locator: Locator = {
    stateDir: options.stateDir,
    scope: input.effect_kind,
    key: input.effect_id,
    bindingSha256: sha256Hex(canonicalJson(binding)),
    binding,
    providerCommand: options.providerCommand,
    timeoutMs: options.timeoutMs ?? PROVIDER_TIMEOUT_MS,
  };

  let record = readEffectRecord(locator.stateDir, locator.scope, locator.key);
  if (!record) {
    const guarantee = requiredGuarantee(options.rules, input.effect_kind);
    if (guarantee) {
      const refusal = await qualifyProvider(locator, guarantee);
      if (refusal) return refusal;
    }
    const fence = acquireAcceptFence(locator);
    if (!fence) return outcomeOfLockedRecord(locator, true);
    try {
      const began = beginEffect({ stateDir: locator.stateDir, scope: locator.scope, key: locator.key, bindingSha256: locator.bindingSha256 });
      if (began.status === 'created') return await dispatchAcceptWithFence(locator);
      record = began.record;
    } finally {
      releaseFileLockSync(fence);
    }
  }
  if (record.binding_sha256 !== locator.bindingSha256) {
    return { ok: false, error: 'binding_conflict', message: `effect ${locator.key} was already recorded with other arguments` };
  }
  if (isTerminalState(record.state)) return outcomeOf(record, true);
  return queryProvider(locator);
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
  const found = findEffectRecordsByKey(input.stateDir, input.effectId);
  if (found.length === 0) return { ok: false, error: 'effect_not_found', message: `no record for effect ${input.effectId}` };
  if (found.length > 1) {
    return { ok: false, error: 'effect_ambiguous', message: `effect ${input.effectId} exists in more than one scope` };
  }
  const [current] = found;
  if (isTerminalState(current.state)) {
    return { ok: false, error: 'effect_already_settled', message: `effect ${input.effectId} is already ${current.state}` };
  }
  // Only an unconfirmed effect is settled by the owner. An intent or dispatched effect may still be with the provider.
  if (current.state !== 'outcome_unknown') {
    return {
      ok: false,
      error: 'effect_in_flight',
      message:
        `effect ${input.effectId} is ${current.state}; only an outcome_unknown effect can be settled. ` +
        'Once the provider timeout has passed, retry effect_commit with the same effect_id and args (OMC_EFFECT_PROVIDER_CMD set) ' +
        'so the provider is asked and the record becomes outcome_unknown.',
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

/** Refuse before dispatch unless the provider declares the guarantee. Nothing is written and nothing is sent. */
async function qualifyProvider(locator: Locator, guarantee: string): Promise<EffectCommitOutcome | undefined> {
  const call = await callProvider(locator.providerCommand, { op: 'describe' }, locator.timeoutMs);
  const description = call.ok ? readProviderDescription(call.value) : undefined;
  if (description?.guarantees.includes(guarantee)) return undefined;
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

function acquireAcceptFence(locator: Locator): FileLockHandle | null {
  const fencePath = `${effectRecordPath(locator.stateDir, locator.scope, locator.key)}.accept.lock`;
  return acquireFileLockSync(fencePath, { timeoutMs: 0, staleLockMs: 0, retryDelayMs: 0 });
}

function outcomeOfLockedRecord(locator: Locator, replayed: boolean): EffectCommitOutcome {
  const current = readEffectRecord(locator.stateDir, locator.scope, locator.key);
  return current && isTerminalState(current.state) ? outcomeOf(current, replayed) : unknownOutcome(locator.key);
}

async function dispatchAcceptWithFence(locator: Locator): Promise<EffectCommitOutcome> {
  const dispatched = transitionEffect({ stateDir: locator.stateDir, scope: locator.scope, key: locator.key, bindingSha256: locator.bindingSha256, to: 'dispatched' });
  if (dispatched.status !== 'updated') {
    // The record moved on before dispatch: the provider is not asked again, and a terminal receipt is returned as it is.
    return isTerminalState(dispatched.record.state) ? outcomeOf(dispatched.record, true) : unknownOutcome(locator.key);
  }
  const call = await callProvider(
    locator.providerCommand,
    { op: 'accept', effect_id: locator.key, binding: locator.binding },
    locator.timeoutMs,
  );
  const decision = call.ok ? readProviderDecision(call.value) : undefined;
  if (decision) return settleWith(locator, decision, false);
  const unknown = transitionEffect({ stateDir: locator.stateDir, scope: locator.scope, key: locator.key, bindingSha256: locator.bindingSha256, to: 'outcome_unknown' });
  return isTerminalState(unknown.record.state) ? outcomeOf(unknown.record, true) : unknownOutcome(locator.key);
}

async function queryProvider(locator: Locator): Promise<EffectCommitOutcome> {
  const fence = acquireAcceptFence(locator);
  if (!fence) return outcomeOfLockedRecord(locator, true);
  try {
    const call = await callProvider(
      locator.providerCommand,
      { op: 'query', effect_id: locator.key, binding: locator.binding },
      locator.timeoutMs,
    );
    const known = call.ok ? readProviderDecision(call.value) : undefined;
    if (known) return settleWith(locator, known, true);
    const current = readEffectRecord(locator.stateDir, locator.scope, locator.key);
    if (!current || current.state === 'outcome_unknown' || isTerminalState(current.state)) {
      return current && isTerminalState(current.state) ? outcomeOf(current, true) : unknownOutcome(locator.key);
    }
    const unknown = transitionEffect({
      stateDir: locator.stateDir,
      scope: locator.scope,
      key: locator.key,
      bindingSha256: locator.bindingSha256,
      to: 'outcome_unknown',
    });
    if (isTerminalState(unknown.record.state)) return outcomeOf(unknown.record, true);
    return unknownOutcome(locator.key);
  } finally {
    releaseFileLockSync(fence);
  }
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
    message: `the provider did not confirm effect ${key}; a retry asks the provider and never accepts again; the owner settles it with omc effect resolve`,
  };
}
