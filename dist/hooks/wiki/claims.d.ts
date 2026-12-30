/**
 * Wiki claims (OMC_WIKI_CLAIMS=1): statements about a page, each with the evidence it rests on.
 *
 * A claim is one file, .omc/wiki/claims/<id>.md: a flat frontmatter block, then the statement.
 * Claims are not pages: listPages reads only top-level .md files, so a claim never shows up as a page.
 * The frontmatter is read by this module's own reader (parseClaim), not by the page parser.
 */
/** Claim and evidence ids are file names, so they use only letters, digits, dots, dashes and underscores. */
export declare const CLAIM_ID_PATTERN: RegExp;
/** True when claims are on: OMC_WIKI_CLAIMS=1. */
export declare function claimsEnabled(): boolean;
export declare const CLAIM_LIFECYCLES: readonly ["active", "superseded", "withdrawn"];
export type ClaimLifecycle = (typeof CLAIM_LIFECYCLES)[number];
export declare const ASSERTION_ORIGINS: readonly ["source", "user_belief", "agent_inference"];
export type AssertionOrigin = (typeof ASSERTION_ORIGINS)[number];
export declare const CLAIM_CONFIDENCES: readonly ["high", "medium", "low"];
export type ClaimConfidence = (typeof CLAIM_CONFIDENCES)[number];
export declare const CLAIM_RELATIONS: readonly ["reaffirms", "updates", "contradicts"];
export type ClaimRelation = (typeof CLAIM_RELATIONS)[number];
/** The frontmatter of a claim record. Lists and numbers are written as JSON, which YAML reads as flow values. */
export interface ClaimFrontmatter {
    format: 1;
    id: string;
    revision: number;
    lifecycle: ClaimLifecycle;
    /** Filename of the page the claim is about */
    subject: string;
    /** Kind from the ontology; the default kinds are listed in ontology.ts */
    claim_kind: string;
    assertion_origin: AssertionOrigin;
    attribution?: string;
    confidence?: ClaimConfidence;
    occurred_at?: string;
    due_at?: string;
    valid_from?: string;
    valid_until?: string;
    expires_at?: string;
    /** Ids of the evidence descriptors that back the claim (at least one for a new claim) */
    evidence: string[];
    /** Ids of the claims this one replaces */
    supersedes?: string[];
    /** Ids of the claims that replaced this one */
    superseded_by?: string[];
    /** Id of the claim this one annotates, with the relation to it */
    annotates?: string;
    relation?: ClaimRelation;
    /** Relation claims: the page the relation starts from and the page it points to, and its type */
    from?: string;
    to?: string;
    relation_type?: string;
    recall_summary?: string;
    recall_triggers?: string[];
    recall_importance?: number;
    recall_projects?: string[];
    recorded_at: string;
    updated_at: string;
}
export interface Claim {
    frontmatter: ClaimFrontmatter;
    /** The statement itself */
    text: string;
}
/** The text of a claim record: the frontmatter, then the statement. */
export declare function serializeClaim(claim: Claim): string;
/** Parse a claim record. Null when the frontmatter is missing or does not hold a valid claim. */
export declare function parseClaim(raw: string): Claim | null;
/** Read one claim by id. Null when it does not exist or its record is not valid. */
export declare function readClaim(root: string, id: string): Claim | null;
/** Every valid claim of a wiki root, sorted by id. Records that do not parse are skipped. */
export declare function listClaims(root: string): Claim[];
/**
 * The claims that count: active ones, and for a reaffirms annotation, only while the claim it confirms counts too.
 * A confirmation of a withdrawn, corrected or superseded claim drops out with it. A contradiction stays on record: it
 * is a statement of its own, and it stays visible when the claim it contradicts is withdrawn or replaced.
 */
export declare function listLiveClaims(root: string): Claim[];
/** Write a claim record. MUST be called inside withWikiLock. */
export declare function writeClaimUnsafe(root: string, claim: Claim): void;
/** One write request. A field that the action does not use is ignored; the checks name the ones it needs. */
export interface ClaimWriteInput {
    action: 'add' | 'annotate' | 'correct' | 'withdraw';
    requestId: string;
    /** annotate, correct, withdraw: the claim the request changes */
    id?: string;
    /** add: filename or slug of the page the claim is about */
    subject?: string;
    /** add, annotate, correct: the statement */
    text?: string;
    claimKind?: string;
    assertionOrigin?: AssertionOrigin;
    attribution?: string;
    confidence?: ClaimConfidence;
    occurredAt?: string;
    dueAt?: string;
    validFrom?: string;
    validUntil?: string;
    expiresAt?: string;
    /** Evidence ids. add and annotate need at least one; correct keeps the old ones when none are given */
    evidence?: string[];
    /** relation claims: the page the relation points to */
    to?: string;
    relationType?: string;
    /** annotate: how the new claim relates to the claim it annotates */
    relation?: ClaimRelation;
    recallSummary?: string;
    recallTriggers?: string[];
    recallImportance?: number;
    recallProjects?: string[];
    /** correct, withdraw: the revision the claim must be at. annotate: optional. */
    expectedRevision?: number;
    /** Required for add, correct and annotate while ontology.json exists: its fingerprint from wiki_status. withdraw writes no claim record and does not check it. */
    expectedOntologyFingerprint?: string;
    /** Why the change is made; kept in the receipt */
    reason?: string;
}
/** What a write did. A repeated request id returns the receipt it wrote the first time. */
export interface ClaimReceipt {
    requestId: string;
    action: ClaimWriteInput['action'];
    request: ClaimWriteInput;
    recordedAt: string;
    /** The claims the request wrote: the new one first, then the one it changed */
    claimIds: string[];
}
export type ClaimWriteOutcome = {
    status: 'written';
    receipt: ClaimReceipt;
} | {
    status: 'replayed';
    receipt: ClaimReceipt;
} | {
    status: 'reused';
    id: string;
};
/**
 * One statement written two ways compares equal: case, whitespace, Unicode composition and final punctuation are
 * ignored. Symbols and digits stay, so "x > 5" and "x < 5" are different statements.
 */
export declare function normalizeClaimText(text: string): string;
/**
 * Run one claim write under the wiki lock and return its outcome. A request id used before returns the stored
 * receipt when the request is the same, and is refused when it is not. An add whose text the subject already
 * has as an active claim writes nothing and returns that claim.
 */
export declare function runClaimWrite(root: string, input: ClaimWriteInput): ClaimWriteOutcome;
