/**
 * Wiki claims (OMC_WIKI_CLAIMS=1): statements about a page, each with the evidence it rests on.
 *
 * A claim is one file, .omc/wiki/claims/<id>.md: a flat frontmatter block, then the statement.
 * Claims are not pages: listPages reads only top-level .md files, so a claim never shows up as a page.
 * The frontmatter is read by this module's own reader (parseClaim), not by the page parser.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getWikiDir } from './storage.js';

const CLAIMS_DIR = 'claims';
/** Claim and evidence ids are file names, so they use only letters, digits, dots, dashes and underscores. */
export const CLAIM_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

/** True when claims are on: OMC_WIKI_CLAIMS=1. */
export function claimsEnabled(): boolean {
  return process.env.OMC_WIKI_CLAIMS === '1';
}

export const CLAIM_LIFECYCLES = ['active', 'superseded', 'withdrawn'] as const;
export type ClaimLifecycle = (typeof CLAIM_LIFECYCLES)[number];
export const ASSERTION_ORIGINS = ['source', 'user_belief', 'agent_inference'] as const;
export type AssertionOrigin = (typeof ASSERTION_ORIGINS)[number];
export const CLAIM_CONFIDENCES = ['high', 'medium', 'low'] as const;
export type ClaimConfidence = (typeof CLAIM_CONFIDENCES)[number];
export const CLAIM_RELATIONS = ['reaffirms', 'updates', 'contradicts'] as const;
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

type Scalar = string | number | string[];

/** Frontmatter keys in the order they are written, with the value of each. */
function entries(fm: ClaimFrontmatter): Array<[string, Scalar | undefined]> {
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

function renderValue(value: Scalar): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}

/** The text of a claim record: the frontmatter, then the statement. */
export function serializeClaim(claim: Claim): string {
  const yaml = entries(claim.frontmatter)
    .filter((entry): entry is [string, Scalar] => entry[1] !== undefined)
    .map(([key, value]) => `${key}: ${renderValue(value)}`)
    .join('\n');
  return `---\n${yaml}\n---\n${claim.text}\n`;
}

/** Parse a claim record. Null when the frontmatter is missing or does not hold a valid claim. */
export function parseClaim(raw: string): Claim | null {
  const match = FRONTMATTER.exec(raw.replace(/\r\n/g, '\n'));
  if (!match) return null;
  const frontmatter = toFrontmatter(parseFlat(match[1]));
  if (!frontmatter) return null;
  return { frontmatter, text: match[2].replace(/\n$/, '') };
}

function parseFlat(yaml: string): Map<string, unknown> {
  const values = new Map<string, unknown>();
  for (const line of yaml.split('\n')) {
    const match = /^([a-z_][a-z0-9_]*):\s?(.*)$/.exec(line);
    if (match) values.set(match[1], parseScalar(match[2]));
  }
  return values;
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value.startsWith('"') || value.startsWith('[')) {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}

function text(values: Map<string, unknown>, key: string): string | undefined {
  const value = values.get(key);
  return typeof value === 'string' ? value : undefined;
}

function texts(values: Map<string, unknown>, key: string): string[] | undefined {
  const value = values.get(key);
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? (value as string[]) : undefined;
}

function number(values: Map<string, unknown>, key: string): number | undefined {
  const value = values.get(key);
  return typeof value === 'number' ? value : undefined;
}

function oneOf<T extends string>(value: string | undefined, options: readonly T[]): T | undefined {
  return options.find(option => option === value);
}

function toFrontmatter(values: Map<string, unknown>): ClaimFrontmatter | null {
  const id = text(values, 'id');
  const revision = number(values, 'revision');
  const lifecycle = oneOf(text(values, 'lifecycle'), CLAIM_LIFECYCLES);
  const subject = text(values, 'subject');
  const claimKind = text(values, 'claim_kind');
  const origin = oneOf(text(values, 'assertion_origin'), ASSERTION_ORIGINS);
  const evidence = texts(values, 'evidence');
  const recordedAt = text(values, 'recorded_at');
  const updatedAt = text(values, 'updated_at');
  if (
    number(values, 'format') !== 1 || id === undefined || !CLAIM_ID_PATTERN.test(id) || revision === undefined ||
    lifecycle === undefined || !subject || !claimKind || origin === undefined || evidence === undefined ||
    recordedAt === undefined || updatedAt === undefined
  ) {
    return null;
  }
  const fm: ClaimFrontmatter = {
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
  if (attribution !== undefined) fm.attribution = attribution;
  const confidence = oneOf(text(values, 'confidence'), CLAIM_CONFIDENCES);
  if (confidence !== undefined) fm.confidence = confidence;
  for (const key of ['occurred_at', 'due_at', 'valid_from', 'valid_until', 'expires_at'] as const) {
    const value = text(values, key);
    if (value !== undefined) fm[key] = value;
  }
  const supersedes = texts(values, 'supersedes');
  if (supersedes !== undefined) fm.supersedes = supersedes;
  const supersededBy = texts(values, 'superseded_by');
  if (supersededBy !== undefined) fm.superseded_by = supersededBy;
  const annotates = text(values, 'annotates');
  if (annotates !== undefined) fm.annotates = annotates;
  const relation = oneOf(text(values, 'relation'), CLAIM_RELATIONS);
  if (relation !== undefined) fm.relation = relation;
  for (const key of ['from', 'to', 'relation_type', 'recall_summary'] as const) {
    const value = text(values, key);
    if (value !== undefined) fm[key] = value;
  }
  const triggers = texts(values, 'recall_triggers');
  if (triggers !== undefined) fm.recall_triggers = triggers;
  const importance = number(values, 'recall_importance');
  if (importance !== undefined) fm.recall_importance = importance;
  const projects = texts(values, 'recall_projects');
  if (projects !== undefined) fm.recall_projects = projects;
  return fm;
}

function claimPath(root: string, id: string): string {
  return join(getWikiDir(root), CLAIMS_DIR, `${id}.md`);
}

/** Read one claim by id. Null when it does not exist or its record is not valid. */
export function readClaim(root: string, id: string): Claim | null {
  if (!CLAIM_ID_PATTERN.test(id)) return null;
  const path = claimPath(root, id);
  if (!existsSync(path)) return null;
  const claim = parseClaim(readFileSync(path, 'utf-8'));
  return claim?.frontmatter.id === id ? claim : null;
}

/** Every valid claim of a wiki root, sorted by id. Records that do not parse are skipped. */
export function listClaims(root: string): Claim[] {
  const dir = join(getWikiDir(root), CLAIMS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(name => name.endsWith('.md'))
    .sort()
    .flatMap(name => {
      const claim = readClaim(root, name.slice(0, -'.md'.length));
      return claim ? [claim] : [];
    });
}

/** Write a claim record. MUST be called inside withWikiLock. */
export function writeClaimUnsafe(root: string, claim: Claim): void {
  const dir = join(getWikiDir(root), CLAIMS_DIR);
  mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(claimPath(root, claim.frontmatter.id), serializeClaim(claim));
}
