/**
 * Standing consents: an advance approval, given by the user in a terminal, of one exact Bash command, one edited path or
 * one WebFetch host, with a use limit and an optional expiry. Protocol: decision-scope-v0 (Apache-2.0,
 * docs/reference/protocols/decision-scope-v0.md in loopx). This is an independent implementation of the scope and record
 * rules; the use counter is an addition of this implementation.
 *
 * The log is consents.jsonl in the Claude config directory, never in a project: the host accepts edits in the working
 * directory without a prompt in acceptEdits mode, so a log there could be written by the model. A record is one JSON line:
 *   grant  {type, id, kind, granularity, scope_key, max_uses, expires_at?, ts}
 *   revoke {type, id, ts}                     (id of a grant)
 *   use    {type, id, ts, command_hash}       (id of a grant)
 * A scope is active when its latest grant or revoke by ts is a grant, the grant has not expired and fewer than max_uses
 * uses are recorded for it. Two records with the same latest ts that disagree make the scope a conflict: no consent.
 * Lines that do not read as a record are ignored.
 */
import { createHash, randomUUID } from 'crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { getGitTopLevel } from './worktree-paths.js';
import { lockPathFor, withFileLockSync } from './file-lock.js';
// The hook gives up on a log that stays locked this long: it decides nothing and the normal permission flow asks.
const LOCK_TIMEOUT_MS = 1000;
const KINDS = new Set(['bash', 'edit', 'webfetch']);
const GRANULARITIES = new Set(['project', 'global']);
// Keep in sync with OMC_STANDING_CONSENTS' log protection in scripts/pre-tool-enforcer.mjs, which names the same file.
export function consentsLogPath() {
    return join(getClaudeConfigDir(), 'consents.jsonl');
}
// The project a directory belongs to: its git top level, or the directory itself outside git, with symlinks resolved.
export function projectRootOf(directory) {
    const resolved = resolve(directory);
    return realpathSync(getGitTopLevel(resolved) ?? resolved);
}
// The scope key of a grant: the kind, the project root for project scope, and the subject. A global scope names no root,
// so a grant made in one project applies in every project.
function scopeKeyOf(kind, subject, granularity, projectRoot) {
    return granularity === 'project' ? JSON.stringify([kind, projectRoot, subject]) : JSON.stringify([kind, subject]);
}
function subjectOf(scopeKey) {
    const parts = JSON.parse(scopeKey);
    return parts[parts.length - 1];
}
function isRecord(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const record = value;
    if (typeof record.id !== 'string' || Number.isNaN(Date.parse(String(record.ts))))
        return false;
    if (record.type === 'revoke')
        return true;
    if (record.type === 'use')
        return typeof record.command_hash === 'string';
    if (record.type !== 'grant')
        return false;
    return (KINDS.has(String(record.kind)) &&
        GRANULARITIES.has(String(record.granularity)) &&
        typeof record.scope_key === 'string' &&
        Number.isInteger(record.max_uses) &&
        record.max_uses >= 1 &&
        (record.expires_at === undefined || !Number.isNaN(Date.parse(String(record.expires_at)))));
}
function readRecords() {
    const path = consentsLogPath();
    if (!existsSync(path))
        return [];
    const records = [];
    for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (line.trim() === '')
            continue;
        try {
            const parsed = JSON.parse(line);
            if (isRecord(parsed))
                records.push(parsed);
        }
        catch {
            // A line that is not JSON is not a record.
        }
    }
    return records;
}
// Whether the log ends with a newline (an empty or missing log does). A last line cut short by a crash has none.
function endsInNewline(path) {
    if (!existsSync(path))
        return true;
    const size = statSync(path).size;
    if (size === 0)
        return true;
    const fd = openSync(path, 'r');
    try {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, size - 1);
        return last[0] === 0x0a;
    }
    finally {
        closeSync(fd);
    }
}
function appendRecord(record) {
    const path = consentsLogPath();
    mkdirSync(dirname(path), { recursive: true });
    // A line break first when the last line is cut short, so the record is not glued to the fragment and lost with it.
    const lead = endsInNewline(path) ? '' : '\n';
    appendFileSync(path, `${lead}${JSON.stringify(record)}\n`, { mode: 0o600 });
}
function resolveScopes(records) {
    const grants = new Map();
    for (const record of records) {
        if (record.type === 'grant')
            grants.set(record.id, record);
    }
    const events = new Map();
    const push = (scopeKey, event) => {
        const list = events.get(scopeKey) ?? [];
        list.push(event);
        events.set(scopeKey, list);
    };
    for (const record of records) {
        if (record.type === 'grant') {
            push(record.scope_key, { ts: Date.parse(record.ts), grant: record, revoke: false });
        }
        else if (record.type === 'revoke') {
            const grant = grants.get(record.id);
            if (grant)
                push(grant.scope_key, { ts: Date.parse(record.ts), grant, revoke: true });
        }
    }
    const resolved = new Map();
    for (const [scopeKey, list] of events) {
        const latest = Math.max(...list.map((event) => event.ts));
        const atLatest = list.filter((event) => event.ts === latest);
        const hasRevoke = atLatest.some((event) => event.revoke);
        const hasGrant = atLatest.some((event) => !event.revoke);
        if (hasRevoke && hasGrant) {
            resolved.set(scopeKey, { winner: 'conflict', grant: null });
        }
        else if (hasRevoke) {
            resolved.set(scopeKey, { winner: 'revoke', grant: null });
        }
        else {
            resolved.set(scopeKey, { winner: 'grant', grant: atLatest[atLatest.length - 1].grant });
        }
    }
    return resolved;
}
function countUses(records) {
    const uses = new Map();
    for (const record of records) {
        if (record.type === 'use')
            uses.set(record.id, (uses.get(record.id) ?? 0) + 1);
    }
    return uses;
}
function statusOf(grant, resolution, uses, now, lastGrantId) {
    if (resolution?.winner === 'conflict' && lastGrantId !== undefined && lastGrantId !== grant.id)
        return 'superseded';
    if (!resolution || resolution.winner === 'conflict')
        return 'conflict';
    if (resolution.winner === 'revoke')
        return 'revoked';
    if (resolution.grant?.id !== grant.id)
        return 'superseded';
    if (grant.expires_at !== undefined && now.getTime() >= Date.parse(grant.expires_at))
        return 'expired';
    if (uses >= grant.max_uses)
        return 'exhausted';
    return 'active';
}
export function grantConsent(input) {
    if (!Number.isInteger(input.maxUses) || input.maxUses < 1) {
        throw new RangeError(`max_uses must be a whole number of at least 1, got ${input.maxUses}`);
    }
    const grant = {
        type: 'grant',
        id: randomUUID(),
        kind: input.kind,
        granularity: input.granularity,
        scope_key: scopeKeyOf(input.kind, input.subject, input.granularity, input.projectRoot),
        max_uses: input.maxUses,
        ...(input.expiresAt ? { expires_at: input.expiresAt.toISOString() } : {}),
        ts: input.now.toISOString(),
    };
    withFileLockSync(lockPathFor(consentsLogPath()), () => appendRecord(grant), { timeoutMs: LOCK_TIMEOUT_MS });
    return grant;
}
// True when a grant with this id exists and the revoke is recorded; false for an unknown id. A revoke ends the scope of
// the grant it names, so the other grants of that scope stop too (by design: the safer side). The revoke is stamped after
// the latest record of its scope, so a clock that stepped back cannot leave the grant active.
export function revokeConsent(id, now) {
    return withFileLockSync(lockPathFor(consentsLogPath()), () => {
        const records = readRecords();
        const grant = records.find((record) => record.type === 'grant' && record.id === id);
        if (!grant)
            return false;
        const scopeOfGrant = new Map();
        for (const record of records) {
            if (record.type === 'grant')
                scopeOfGrant.set(record.id, record.scope_key);
        }
        let latest = Number.NEGATIVE_INFINITY;
        for (const record of records) {
            const scope = record.type === 'grant' ? record.scope_key : record.type === 'revoke' ? scopeOfGrant.get(record.id) : undefined;
            if (scope === grant.scope_key)
                latest = Math.max(latest, Date.parse(record.ts));
        }
        appendRecord({ type: 'revoke', id, ts: new Date(Math.max(now.getTime(), latest + 1)).toISOString() });
        return true;
    }, { timeoutMs: LOCK_TIMEOUT_MS });
}
export function listConsents(now) {
    const records = readRecords();
    const resolved = resolveScopes(records);
    const uses = countUses(records);
    // The last grant of each scope in log order: in a conflict, the older grants of the scope are superseded.
    const lastGrantOf = new Map();
    for (const record of records) {
        if (record.type === 'grant')
            lastGrantOf.set(record.scope_key, record.id);
    }
    return records
        .filter((record) => record.type === 'grant')
        .map((grant) => ({
        grant,
        status: statusOf(grant, resolved.get(grant.scope_key), uses.get(grant.id) ?? 0, now, lastGrantOf.get(grant.scope_key)),
        uses: uses.get(grant.id) ?? 0,
    }));
}
// The subject a grant covers, for display.
export function consentSubject(grant) {
    return subjectOf(grant.scope_key);
}
// Takes one use of an active consent for the exact subject: the project scope of projectRoot first, then the global scope.
// Returns the grant used, or null when no consent covers the subject. Throws when the log lock cannot be taken in time;
// the caller then decides nothing.
export function consumeConsent(input) {
    const scopeKeys = [
        scopeKeyOf(input.kind, input.subject, 'project', input.projectRoot),
        scopeKeyOf(input.kind, input.subject, 'global', input.projectRoot),
    ];
    return withFileLockSync(lockPathFor(consentsLogPath()), () => {
        const records = readRecords();
        const resolved = resolveScopes(records);
        const uses = countUses(records);
        for (const scopeKey of scopeKeys) {
            const grant = resolved.get(scopeKey)?.grant;
            if (!grant || statusOf(grant, resolved.get(scopeKey), uses.get(grant.id) ?? 0, input.now) !== 'active')
                continue;
            appendRecord({
                type: 'use',
                id: grant.id,
                ts: input.now.toISOString(),
                command_hash: createHash('sha256').update(input.subject).digest('hex'),
            });
            return grant;
        }
        return null;
    }, { timeoutMs: LOCK_TIMEOUT_MS });
}
