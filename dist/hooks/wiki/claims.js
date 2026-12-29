/**
 * Wiki claims (OMC_WIKI_CLAIMS=1): statements about a page, each with the evidence it rests on.
 *
 * A claim is one file, .omc/wiki/claims/<id>.md: a flat frontmatter block, then the statement.
 * Claims are not pages: listPages reads only top-level .md files, so a claim never shows up as a page.
 * The frontmatter is read by this module's own reader (parseClaim), not by the page parser.
 */
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { readEvidence } from './wiki-evidence.js';
import { canonical, RECEIPTS_DIR, REQUEST_ID_PATTERN } from './lifecycle.js';
import { requireClaimKind, requireOntologyFingerprint, requireRelationType } from './ontology.js';
import { getWikiDir, readPage, withWikiLock } from './storage.js';
const CLAIMS_DIR = 'claims';
/** Claim and evidence ids are file names, so they use only letters, digits, dots, dashes and underscores. */
export const CLAIM_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
/** True when claims are on: OMC_WIKI_CLAIMS=1. */
export function claimsEnabled() {
    return process.env.OMC_WIKI_CLAIMS === '1';
}
export const CLAIM_LIFECYCLES = ['active', 'superseded', 'withdrawn'];
export const ASSERTION_ORIGINS = ['source', 'user_belief', 'agent_inference'];
export const CLAIM_CONFIDENCES = ['high', 'medium', 'low'];
export const CLAIM_RELATIONS = ['reaffirms', 'updates', 'contradicts'];
/** Frontmatter keys in the order they are written, with the value of each. */
function entries(fm) {
    return [
        ['format', fm.format],
        ['id', fm.id],
        ['revision', fm.revision],
        ['lifecycle', fm.lifecycle],
        ['subject', fm.subject],
        ['claim_kind', fm.claim_kind],
        ['assertion_origin', fm.assertion_origin],
        ['attribution', fm.attribution],
        ['confidence', fm.confidence],
        ['occurred_at', fm.occurred_at],
        ['due_at', fm.due_at],
        ['valid_from', fm.valid_from],
        ['valid_until', fm.valid_until],
        ['expires_at', fm.expires_at],
        ['evidence', fm.evidence],
        ['supersedes', fm.supersedes],
        ['superseded_by', fm.superseded_by],
        ['annotates', fm.annotates],
        ['relation', fm.relation],
        ['from', fm.from],
        ['to', fm.to],
        ['relation_type', fm.relation_type],
        ['recall_summary', fm.recall_summary],
        ['recall_triggers', fm.recall_triggers],
        ['recall_importance', fm.recall_importance],
        ['recall_projects', fm.recall_projects],
        ['recorded_at', fm.recorded_at],
        ['updated_at', fm.updated_at],
    ];
}
function renderValue(value) {
    return typeof value === 'number' ? String(value) : JSON.stringify(value);
}
/** The text of a claim record: the frontmatter, then the statement. */
export function serializeClaim(claim) {
    const yaml = entries(claim.frontmatter)
        .filter((entry) => entry[1] !== undefined)
        .map(([key, value]) => `${key}: ${renderValue(value)}`)
        .join('\n');
    return `---\n${yaml}\n---\n${claim.text}\n`;
}
/** Parse a claim record. Null when the frontmatter is missing or does not hold a valid claim. */
export function parseClaim(raw) {
    const match = FRONTMATTER.exec(raw.replace(/\r\n/g, '\n'));
    if (!match)
        return null;
    const frontmatter = toFrontmatter(parseFlat(match[1]));
    if (!frontmatter)
        return null;
    return { frontmatter, text: match[2].replace(/\n$/, '') };
}
function parseFlat(yaml) {
    const values = new Map();
    for (const line of yaml.split('\n')) {
        const match = /^([a-z_][a-z0-9_]*):\s?(.*)$/.exec(line);
        if (match)
            values.set(match[1], parseScalar(match[2]));
    }
    return values;
}
function parseScalar(raw) {
    const value = raw.trim();
    if (value.startsWith('"') || value.startsWith('[')) {
        try {
            return JSON.parse(value);
        }
        catch {
            return undefined;
        }
    }
    return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}
function text(values, key) {
    const value = values.get(key);
    return typeof value === 'string' ? value : undefined;
}
function texts(values, key) {
    const value = values.get(key);
    return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;
}
function number(values, key) {
    const value = values.get(key);
    return typeof value === 'number' ? value : undefined;
}
function oneOf(value, options) {
    return options.find(option => option === value);
}
function toFrontmatter(values) {
    const id = text(values, 'id');
    const revision = number(values, 'revision');
    const lifecycle = oneOf(text(values, 'lifecycle'), CLAIM_LIFECYCLES);
    const subject = text(values, 'subject');
    const claimKind = text(values, 'claim_kind');
    const origin = oneOf(text(values, 'assertion_origin'), ASSERTION_ORIGINS);
    const evidence = texts(values, 'evidence');
    const recordedAt = text(values, 'recorded_at');
    const updatedAt = text(values, 'updated_at');
    if (number(values, 'format') !== 1 || id === undefined || !CLAIM_ID_PATTERN.test(id) || revision === undefined ||
        lifecycle === undefined || !subject || !claimKind || origin === undefined || evidence === undefined ||
        recordedAt === undefined || updatedAt === undefined) {
        return null;
    }
    const fm = {
        format: 1,
        id,
        revision,
        lifecycle,
        subject,
        claim_kind: claimKind,
        assertion_origin: origin,
        evidence,
        recorded_at: recordedAt,
        updated_at: updatedAt,
    };
    const attribution = text(values, 'attribution');
    if (attribution !== undefined)
        fm.attribution = attribution;
    const confidence = oneOf(text(values, 'confidence'), CLAIM_CONFIDENCES);
    if (confidence !== undefined)
        fm.confidence = confidence;
    for (const key of ['occurred_at', 'due_at', 'valid_from', 'valid_until', 'expires_at']) {
        const value = text(values, key);
        if (value !== undefined)
            fm[key] = value;
    }
    const supersedes = texts(values, 'supersedes');
    if (supersedes !== undefined)
        fm.supersedes = supersedes;
    const supersededBy = texts(values, 'superseded_by');
    if (supersededBy !== undefined)
        fm.superseded_by = supersededBy;
    const annotates = text(values, 'annotates');
    if (annotates !== undefined)
        fm.annotates = annotates;
    const relation = oneOf(text(values, 'relation'), CLAIM_RELATIONS);
    if (relation !== undefined)
        fm.relation = relation;
    for (const key of ['from', 'to', 'relation_type', 'recall_summary']) {
        const value = text(values, key);
        if (value !== undefined)
            fm[key] = value;
    }
    const triggers = texts(values, 'recall_triggers');
    if (triggers !== undefined)
        fm.recall_triggers = triggers;
    const importance = number(values, 'recall_importance');
    if (importance !== undefined)
        fm.recall_importance = importance;
    const projects = texts(values, 'recall_projects');
    if (projects !== undefined)
        fm.recall_projects = projects;
    return fm;
}
function claimPath(root, id) {
    return join(getWikiDir(root), CLAIMS_DIR, `${id}.md`);
}
/** Read one claim by id. Null when it does not exist or its record is not valid. */
export function readClaim(root, id) {
    if (!CLAIM_ID_PATTERN.test(id))
        return null;
    const path = claimPath(root, id);
    if (!existsSync(path))
        return null;
    const claim = parseClaim(readFileSync(path, 'utf-8'));
    return claim?.frontmatter.id === id ? claim : null;
}
/** Every valid claim of a wiki root, sorted by id. Records that do not parse are skipped. */
export function listClaims(root) {
    const dir = join(getWikiDir(root), CLAIMS_DIR);
    if (!existsSync(dir))
        return [];
    return readdirSync(dir)
        .filter(name => name.endsWith('.md'))
        .sort()
        .flatMap(name => {
        const claim = readClaim(root, name.slice(0, -'.md'.length));
        return claim ? [claim] : [];
    });
}
/**
 * The claims that count: active ones, and for a reaffirms annotation, only while the claim it confirms counts too.
 * A confirmation of a withdrawn, corrected or superseded claim drops out with it. A contradiction stays on record: it
 * is a statement of its own, and it stays visible when the claim it contradicts is withdrawn or replaced.
 */
export function listLiveClaims(root) {
    const all = listClaims(root);
    const byId = new Map(all.map(claim => [claim.frontmatter.id, claim]));
    const live = (claim) => {
        const fm = claim.frontmatter;
        if (fm.lifecycle !== 'active')
            return false;
        if (fm.relation !== 'reaffirms')
            return true;
        const target = fm.annotates === undefined ? undefined : byId.get(fm.annotates);
        return target !== undefined && live(target);
    };
    return all.filter(live);
}
/** Write a claim record. MUST be called inside withWikiLock. */
export function writeClaimUnsafe(root, claim) {
    const dir = join(getWikiDir(root), CLAIMS_DIR);
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(claimPath(root, claim.frontmatter.id), serializeClaim(claim));
}
/**
 * One statement written two ways compares equal: case, whitespace, Unicode composition and final punctuation are
 * ignored. Symbols and digits stay, so "x > 5" and "x < 5" are different statements.
 */
export function normalizeClaimText(text) {
    return text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim().replace(/[.!?;:,]+$/u, '').trim();
}
function nowIso() {
    return new Date().toISOString();
}
function requireString(value, field) {
    const text = value?.trim();
    if (!text)
        throw new Error(`${field} is needed`);
    return text;
}
/** The filename of an existing page named by a filename or slug. */
function requirePage(root, value, field, code) {
    const named = requireString(value, field);
    const filename = named.endsWith('.md') ? named : `${named}.md`;
    if (!readPage(root, filename))
        throw new Error(`${code}: no wiki page ${filename}`);
    return filename;
}
function requireEvidence(root, ids) {
    if (ids === undefined || ids.length === 0) {
        throw new Error('evidence_required: a claim needs at least one evidence id from wiki_evidence attach');
    }
    const unique = [...new Set(ids)];
    for (const id of unique) {
        if (!readEvidence(root, id))
            throw new Error(`evidence_not_found: ${id}`);
    }
    return unique;
}
function requireClaimRecord(root, id) {
    const claim = id === undefined ? null : readClaim(root, id);
    if (!claim)
        throw new Error(`claim not found: ${id ?? ''}`);
    return claim;
}
function requireActiveClaim(claim) {
    if (claim.frontmatter.lifecycle !== 'active') {
        throw new Error(`${claim.frontmatter.id} is ${claim.frontmatter.lifecycle}, not active`);
    }
}
function requireRevisionOf(claim, expected) {
    if (expected !== undefined && claim.frontmatter.revision !== expected) {
        throw new Error(`revision_mismatch: ${claim.frontmatter.id} is at revision ${claim.frontmatter.revision}, expected ${expected}`);
    }
}
function receiptPath(root, requestId) {
    return join(getWikiDir(root), RECEIPTS_DIR, `${requestId}.json`);
}
function readReceiptFile(root, requestId) {
    const path = receiptPath(root, requestId);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : null;
}
function writeReceiptFile(root, receipt) {
    mkdirSync(join(getWikiDir(root), RECEIPTS_DIR), { recursive: true });
    atomicWriteFileSync(receiptPath(root, receipt.requestId), `${JSON.stringify(receipt, null, 2)}\n`);
}
/** The text a write stores that the memory guard checks: the statement, the author and the recall fields. */
function guardedTexts(text, input) {
    return [text, input.attribution, input.recallSummary, ...(input.recallTriggers ?? [])]
        .filter((part) => part !== undefined);
}
/** A correction may give the relation fields of a relation claim; other claims have none. */
function applyRelationChange(root, fm, input) {
    if (input.to === undefined && input.relationType === undefined)
        return;
    if (fm.claim_kind !== 'relation')
        throw new Error('to and relationType apply to relation claims only');
    if (input.to !== undefined)
        fm.to = requirePage(root, input.to, 'to', 'relation_target_not_found');
    if (input.relationType !== undefined) {
        requireRelationType(root, input.relationType);
        fm.relation_type = input.relationType;
    }
}
/** The fields a new claim takes from an add request. */
function copyAddFields(fm, input) {
    if (input.attribution !== undefined)
        fm.attribution = input.attribution;
    if (input.confidence !== undefined)
        fm.confidence = input.confidence;
    if (input.occurredAt !== undefined)
        fm.occurred_at = input.occurredAt;
    if (input.dueAt !== undefined)
        fm.due_at = input.dueAt;
    if (input.validFrom !== undefined)
        fm.valid_from = input.validFrom;
    if (input.validUntil !== undefined)
        fm.valid_until = input.validUntil;
    if (input.expiresAt !== undefined)
        fm.expires_at = input.expiresAt;
    if (input.recallSummary !== undefined)
        fm.recall_summary = input.recallSummary;
    if (input.recallTriggers !== undefined)
        fm.recall_triggers = input.recallTriggers;
    if (input.recallImportance !== undefined)
        fm.recall_importance = input.recallImportance;
    if (input.recallProjects !== undefined)
        fm.recall_projects = input.recallProjects;
}
/**
 * A new active claim that carries the fields of `base`, without the supersession links of the claim it replaces.
 * An annotation keeps its link to the claim it annotates and its relation: a corrected confirmation still confirms it.
 */
function successor(base, id, now, evidence) {
    const fm = { ...base, id, revision: 1, lifecycle: 'active', evidence, recorded_at: now, updated_at: now };
    delete fm.supersedes;
    delete fm.superseded_by;
    return fm;
}
/** Mark a claim superseded by another one. MUST be called inside withWikiLock. */
function markSuperseded(root, target, by, now) {
    writeClaimUnsafe(root, {
        frontmatter: {
            ...target.frontmatter,
            lifecycle: 'superseded',
            superseded_by: [...(target.frontmatter.superseded_by ?? []), by],
            revision: target.frontmatter.revision + 1,
            updated_at: now,
        },
        text: target.text,
    });
}
function addClaim(root, input) {
    const subject = requirePage(root, input.subject, 'subject', 'subject_not_found');
    const text = requireString(input.text, 'text');
    const claimKind = requireString(input.claimKind, 'claimKind');
    if (input.assertionOrigin === undefined) {
        throw new Error('assertionOrigin is needed: source, user_belief or agent_inference');
    }
    requireOntologyFingerprint(root, input.expectedOntologyFingerprint);
    requireClaimKind(root, claimKind);
    const evidence = requireEvidence(root, input.evidence);
    const isRelation = claimKind === 'relation';
    const to = isRelation ? requirePage(root, input.to, 'to', 'relation_target_not_found') : undefined;
    if (isRelation)
        requireRelationType(root, input.relationType);
    const normalized = normalizeClaimText(text);
    // A confirmation repeats the statement of its claim, so the claim is reused, not the confirmation. An update or a
    // contradiction states its own text, so re-adding that text reuses it.
    const existing = listLiveClaims(root).find(claim => claim.frontmatter.relation !== 'reaffirms' &&
        claim.frontmatter.subject === subject &&
        claim.frontmatter.claim_kind === claimKind &&
        claim.frontmatter.to === to &&
        claim.frontmatter.relation_type === (isRelation ? input.relationType : undefined) &&
        normalizeClaimText(claim.text) === normalized);
    if (existing)
        return { reused: existing.frontmatter.id };
    const now = nowIso();
    const frontmatter = {
        format: 1,
        id: randomUUID(),
        revision: 1,
        lifecycle: 'active',
        subject,
        claim_kind: claimKind,
        assertion_origin: input.assertionOrigin,
        evidence,
        recorded_at: now,
        updated_at: now,
    };
    copyAddFields(frontmatter, input);
    if (to !== undefined) {
        frontmatter.from = subject;
        frontmatter.to = to;
        frontmatter.relation_type = input.relationType;
    }
    assertNotBlacklisted(root, guardedTexts(text, input));
    writeClaimUnsafe(root, { frontmatter, text });
    return { claimIds: [frontmatter.id] };
}
function withdrawClaim(root, target) {
    writeClaimUnsafe(root, {
        frontmatter: {
            ...target.frontmatter,
            lifecycle: 'withdrawn',
            revision: target.frontmatter.revision + 1,
            updated_at: nowIso(),
        },
        text: target.text,
    });
    return { claimIds: [target.frontmatter.id] };
}
/** A confirmation or a contradiction: it annotates a claim and keeps the relation of that claim. */
function isAnnotation(fm) {
    return fm.annotates !== undefined && (fm.relation === 'reaffirms' || fm.relation === 'contradicts');
}
function correctClaim(root, target, input) {
    const text = requireString(input.text, 'text');
    if (isAnnotation(target.frontmatter)) {
        if (input.to !== undefined || input.relationType !== undefined) {
            throw new Error('correct does not change to or relationType of an annotation: an annotation keeps the relation of its claim');
        }
        if (target.frontmatter.relation === 'reaffirms' && normalizeClaimText(text) !== normalizeClaimText(target.text)) {
            throw new Error('reaffirms keeps the statement of the claim: correct it with the same text');
        }
    }
    assertNotBlacklisted(root, guardedTexts(text, input));
    const evidence = input.evidence === undefined ? target.frontmatter.evidence : requireEvidence(root, input.evidence);
    const now = nowIso();
    const orphan = activeSuccessorOf(root, target);
    if (orphan) {
        // A replacement written by an earlier run that stopped before the target was marked: finish the mark, do not write a second one.
        markSuperseded(root, target, orphan, now);
        return { claimIds: [orphan, target.frontmatter.id] };
    }
    const id = randomUUID();
    const replacement = successor(target.frontmatter, id, now, evidence);
    replacement.supersedes = [target.frontmatter.id];
    copyAddFields(replacement, input);
    applyRelationChange(root, replacement, input);
    writeClaimUnsafe(root, { frontmatter: replacement, text });
    markSuperseded(root, target, id, now);
    return { claimIds: [id, target.frontmatter.id] };
}
/** The id of an active claim that supersedes the target while the target is still active: a write that stopped half way. */
function activeSuccessorOf(root, target) {
    return listClaims(root).find(claim => claim.frontmatter.lifecycle === 'active' && claim.frontmatter.supersedes?.includes(target.frontmatter.id) === true)
        ?.frontmatter.id;
}
function annotateClaim(root, target, input) {
    if (input.relation === undefined)
        throw new Error('annotate needs relation: reaffirms, updates or contradicts');
    requireRevisionOf(target, input.expectedRevision);
    if (input.to !== undefined || input.relationType !== undefined) {
        throw new Error('annotate does not change to or relationType: an annotation keeps the relation of its claim');
    }
    if (input.assertionOrigin === undefined) {
        throw new Error('assertionOrigin is needed: source, user_belief or agent_inference');
    }
    if (input.relation === 'updates' && input.text === undefined) {
        throw new Error('updates needs text: the statement that replaces the claim');
    }
    if (input.relation === 'contradicts' && input.text === undefined) {
        throw new Error('contradicts needs text: the statement that contradicts the claim');
    }
    if (input.relation === 'reaffirms' && input.text !== undefined
        && normalizeClaimText(input.text) !== normalizeClaimText(target.text)) {
        throw new Error('reaffirms keeps the statement of the claim: omit text');
    }
    const text = input.text === undefined ? target.text : requireString(input.text, 'text');
    if (input.relation === 'updates' && isAnnotation(target.frontmatter) && target.frontmatter.relation === 'reaffirms'
        && normalizeClaimText(text) !== normalizeClaimText(target.text)) {
        throw new Error('reaffirms keeps the statement of the claim: an update of a confirmation needs the same text');
    }
    assertNotBlacklisted(root, guardedTexts(text, input));
    const evidence = requireEvidence(root, input.evidence);
    const now = nowIso();
    if (input.relation === 'updates') {
        const orphan = activeSuccessorOf(root, target);
        if (orphan) {
            markSuperseded(root, target, orphan, now);
            return { claimIds: [orphan, target.frontmatter.id] };
        }
    }
    // An annotation takes its subject, kind and links from the claim it annotates. Its author, confidence and dates come from the request.
    const id = randomUUID();
    const frontmatter = {
        format: 1,
        id,
        revision: 1,
        lifecycle: 'active',
        subject: target.frontmatter.subject,
        claim_kind: target.frontmatter.claim_kind,
        assertion_origin: input.assertionOrigin,
        evidence,
        annotates: target.frontmatter.id,
        relation: input.relation,
        recorded_at: now,
        updated_at: now,
    };
    copyAddFields(frontmatter, input);
    if (input.relation === 'updates') {
        // The replacement states a new text of the same claim, so it keeps the links of a relation claim.
        frontmatter.supersedes = [target.frontmatter.id];
        frontmatter.from = target.frontmatter.from;
        frontmatter.to = target.frontmatter.to;
        frontmatter.relation_type = target.frontmatter.relation_type;
        if (isAnnotation(target.frontmatter)) {
            // An update of a confirmation or contradiction stays one of the claim it annotates, so that claim keeps one live hit.
            frontmatter.annotates = target.frontmatter.annotates;
            frontmatter.relation = target.frontmatter.relation;
        }
    }
    writeClaimUnsafe(root, { frontmatter, text });
    if (input.relation !== 'updates')
        return { claimIds: [id] };
    markSuperseded(root, target, id, now);
    return { claimIds: [id, target.frontmatter.id] };
}
function changeClaim(root, input) {
    const target = requireClaimRecord(root, input.id);
    requireActiveClaim(target);
    if (input.action !== 'withdraw')
        requireOntologyFingerprint(root, input.expectedOntologyFingerprint);
    if (input.action === 'annotate')
        return annotateClaim(root, target, input);
    if (input.expectedRevision === undefined)
        throw new Error(`${input.action} needs expectedRevision`);
    requireRevisionOf(target, input.expectedRevision);
    return input.action === 'correct' ? correctClaim(root, target, input) : withdrawClaim(root, target);
}
/**
 * Run one claim write under the wiki lock and return its outcome. A request id used before returns the stored
 * receipt when the request is the same, and is refused when it is not. An add whose text the subject already
 * has as an active claim writes nothing and returns that claim.
 */
export function runClaimWrite(root, input) {
    if (!REQUEST_ID_PATTERN.test(input.requestId)) {
        throw new Error('requestId: use 1 to 128 letters, digits, dots, dashes or underscores');
    }
    return withWikiLock(root, () => {
        const stored = readReceiptFile(root, input.requestId);
        if (stored) {
            if (canonical(stored.request) !== canonical(input)) {
                throw new Error(`requestId ${input.requestId} was already used for a different request`);
            }
            return { status: 'replayed', receipt: stored };
        }
        const applied = input.action === 'add' ? addClaim(root, input) : changeClaim(root, input);
        if ('reused' in applied)
            return { status: 'reused', id: applied.reused };
        const receipt = {
            requestId: input.requestId,
            action: input.action,
            request: input,
            recordedAt: nowIso(),
            claimIds: applied.claimIds,
        };
        writeReceiptFile(root, receipt);
        return { status: 'written', receipt };
    });
}
