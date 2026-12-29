/**
 * Effect journal: one record per protected effect key, written under a lock before the provider is called.
 *
 * A record holds hashes and the provider's receipt only. Argument payloads are never written. Once a record is terminal
 * (accepted, rejected or no_change) it is not changed again, so a replay returns the stored decision.
 *
 * Contract source: docs/architecture/rfcs/provider-effect-acceptance-v0.md in the loopx project (Apache-2.0). The
 * journal keeps the provider's decision as its own fact and never decides for the provider.
 */
import { createHash } from 'crypto';
import { existsSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteJsonSync, ensureDirSync } from '../../lib/atomic-write.js';
import { readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { EFFECT_LOCK_TIMEOUT_MS, EFFECT_TRANSITIONS } from './constants.js';
import { EffectKeySchema, EffectScopeSchema } from './schemas.js';
export function sha256Hex(text) {
    return createHash('sha256').update(text).digest('hex');
}
export function isTerminalState(state) {
    return state === 'accepted' || state === 'rejected' || state === 'no_change';
}
/** Hash of a key that passed the schema check. */
function effectKeyHash(key) {
    return sha256Hex(EffectKeySchema.parse(key));
}
/** Path of the record of one key in one scope: state/effects/<scope>/<sha256(key)>.json. */
export function effectRecordPath(stateDir, scope, key) {
    return join(stateDir, 'effects', EffectScopeSchema.parse(scope), `${effectKeyHash(key)}.json`);
}
export function readEffectRecord(stateDir, scope, key) {
    return readRecordAt(effectRecordPath(stateDir, scope, key));
}
/** Every record of one key, across scopes. Used by the owner command, which gets the key without the scope. */
export function findEffectRecordsByKey(stateDir, key) {
    const fileName = `${effectKeyHash(key)}.json`;
    const root = join(stateDir, 'effects');
    if (!existsSync(root))
        return [];
    const records = [];
    for (const scope of readdirSync(root)) {
        const record = readRecordAt(join(root, scope, fileName));
        if (record)
            records.push(record);
    }
    return records;
}
/**
 * Create the intent record for a key, or return the record that already holds it. The same key with another binding
 * is reported as binding_conflict and nothing is written.
 */
export function beginEffect(input) {
    const path = effectRecordPath(input.stateDir, input.scope, input.key);
    return withRecordLock(path, () => {
        const existing = readRecordAt(path);
        if (existing) {
            return {
                status: existing.binding_sha256 === input.bindingSha256 ? 'existing' : 'binding_conflict',
                record: existing,
            };
        }
        const record = {
            scope: input.scope,
            key: input.key,
            binding_sha256: input.bindingSha256,
            state: 'intent',
            updated_at: new Date().toISOString(),
        };
        atomicWriteJsonSync(path, record);
        return { status: 'created', record };
    });
}
/**
 * Move a record to a new state under the lock. A terminal record is never changed. When bindingSha256 is given, a record
 * with another binding is left alone and reported as binding_conflict. The owner command omits the binding.
 * A move follows EFFECT_TRANSITIONS; `intent` is set only by beginEffect. A terminal state needs a receipt whose decision is that
 * state, and a non-terminal state takes no receipt.
 */
export function transitionEffect(input) {
    const path = effectRecordPath(input.stateDir, input.scope, input.key);
    return withRecordLock(path, () => {
        const record = readRecordAt(path);
        if (!record)
            throw new Error(`effect record not found for scope ${input.scope}`);
        if (input.bindingSha256 !== undefined && record.binding_sha256 !== input.bindingSha256) {
            return { status: 'binding_conflict', changed: false, record };
        }
        if (isTerminalState(record.state))
            return { status: 'unchanged', changed: false, record };
        const terminal = isTerminalState(input.to);
        if (terminal && input.receipt?.decision !== input.to) {
            throw new Error(`terminal state ${input.to} needs a receipt with decision ${input.to}`);
        }
        if (!terminal && input.receipt)
            throw new Error(`state ${input.to} takes no receipt`);
        if (!EFFECT_TRANSITIONS[record.state].includes(input.to)) {
            throw new Error(`no transition from ${record.state} to ${input.to}`);
        }
        const next = {
            ...record,
            state: input.to,
            updated_at: new Date().toISOString(),
            ...(input.receipt ? { receipt: input.receipt } : {}),
        };
        atomicWriteJsonSync(path, next);
        return { status: 'updated', changed: true, record: next };
    });
}
function readRecordAt(path) {
    let text;
    try {
        text = readRegularFile(path);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw new Error(`effect record ${path} is not a readable regular file: ${error.message}`);
    }
    return JSON.parse(text);
}
function withRecordLock(path, fn) {
    ensureDirSync(dirname(path));
    return withFileLockSync(lockPathFor(path), fn, { timeoutMs: EFFECT_LOCK_TIMEOUT_MS });
}
