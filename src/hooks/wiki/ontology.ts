/**
 * Ontology of the claims (OMC_WIKI_CLAIMS=1): the kinds and relation types a claim may use.
 *
 * The built-in dictionary is DEFAULT_CLAIM_KINDS. .omc/wiki/ontology.json adds to it. Its canonical JSON has a
 * sha256 fingerprint; while the file exists, every write that adds or changes a claim record (add, correct, annotate) must name that fingerprint, so a change to the
 * vocabulary is seen by the writer. Relation types come from the Relations table of SCHEMA.md when there is one.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { sha256Hex } from './history.js';
import { canonical } from './lifecycle.js';
import { readRelationSchema, relationNameOf } from './relations.js';
import { getWikiDir } from './storage.js';

const ONTOLOGY_FILE = 'ontology.json';

export const DEFAULT_CLAIM_KINDS = [
  'fact', 'decision', 'preference', 'constraint', 'hypothesis', 'event', 'task', 'relation',
] as const;

export interface OntologyFile {
  /** Name of the built-in dictionary the file extends; only "default" exists */
  extends?: string;
  claim_kinds?: string[];
  relation_types?: string[];
  page_categories?: string[];
}

export interface OntologyState {
  ontology: OntologyFile;
  /** sha256 of the canonical JSON of the file */
  fingerprint: string;
}

const LOWER_NAME = /^[a-z][a-z0-9_-]*$/;

/** RELATED_TO is not a relation name (relationNameOf refuses it), but older ontology.json files list it. */
const VAGUE_RELATION_NAME = 'RELATED_TO';

/** A relation name as written: relationNameOf gives the same text back, so a lowercase or padded name is refused. */
function isRelationName(name: string): boolean {
  return relationNameOf(name) === name;
}

/** A relation_types entry: a relation name, or RELATED_TO, which validate reads and drops. */
function isListedRelationName(name: string): boolean {
  return name === VAGUE_RELATION_NAME || isRelationName(name);
}

function isLowerName(name: string): boolean {
  return LOWER_NAME.test(name);
}

function names(record: Record<string, unknown>, key: string, accepts: (name: string) => boolean): string[] | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  const example = key === 'relation_types' ? 'OWNS' : 'incident';
  if (!Array.isArray(value)) {
    throw new Error(`ontology.json ${key} must be a list of names, for example ${example}`);
  }
  const bad = value.find(item => typeof item !== 'string' || !accepts(item));
  if (bad !== undefined) {
    throw new Error(`ontology.json ${key} has a name that is not allowed: ${JSON.stringify(bad)}; for example ${example}`);
  }
  return value as string[];
}

function validate(value: unknown): OntologyFile {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('ontology.json must hold a JSON object');
  }
  const record = value as Record<string, unknown>;
  if (record.extends !== undefined && record.extends !== 'default') {
    throw new Error(`ontology.json extends an unknown dictionary: ${String(record.extends)}`);
  }
  const ontology: OntologyFile = {};
  if (record.extends !== undefined) ontology.extends = 'default';
  const claimKinds = names(record, 'claim_kinds', isLowerName);
  if (claimKinds !== undefined) ontology.claim_kinds = claimKinds;
  const relationTypes = names(record, 'relation_types', isListedRelationName)
    ?.filter(type => type !== VAGUE_RELATION_NAME);
  if (relationTypes !== undefined) ontology.relation_types = relationTypes;
  const categories = names(record, 'page_categories', isLowerName);
  if (categories !== undefined) ontology.page_categories = categories;
  return ontology;
}

/** The ontology file and its fingerprint; null when there is no ontology.json. Throws when the file is not valid. */
export function readOntology(root: string): OntologyState | null {
  const path = join(getWikiDir(root), ONTOLOGY_FILE);
  if (!existsSync(path)) return null;
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  return { ontology: validate(parsed), fingerprint: sha256Hex(canonical(parsed)) };
}

/** The fingerprint of ontology.json, or null when there is no such file. */
export function ontologyFingerprint(root: string): string | null {
  return readOntology(root)?.fingerprint ?? null;
}

/** The claim kinds a write may use: the built-in ones and those ontology.json adds. */
export function effectiveClaimKinds(root: string): string[] {
  const extra = readOntology(root)?.ontology.claim_kinds ?? [];
  return [...new Set([...DEFAULT_CLAIM_KINDS, ...extra])];
}

/** Throws unless the claim kind is in the ontology. */
export function requireClaimKind(root: string, claimKind: string): void {
  if (!effectiveClaimKinds(root).includes(claimKind)) {
    throw new Error(`claim_kind_unknown: ${claimKind} is not in the ontology`);
  }
}

/**
 * Throws unless a write that names `expected` may go on. With no ontology.json nothing is checked.
 * With one, the write must carry its current fingerprint.
 */
export function requireOntologyFingerprint(root: string, expected: string | undefined): void {
  const state = readOntology(root);
  if (state === null) return;
  if (expected === undefined) {
    throw new Error('ontology_fingerprint_required: ontology.json exists; pass expectedOntologyFingerprint from wiki_status');
  }
  if (expected !== state.fingerprint) {
    throw new Error('ontology_fingerprint_mismatch: the ontology changed; read its fingerprint with wiki_status');
  }
}

/**
 * Throws unless the relation type is allowed: a row of the SCHEMA.md Relations table when there is one,
 * otherwise a relation_types entry of ontology.json when that lists them.
 */
export function requireRelationType(root: string, relationType: string | undefined): void {
  if (!relationType) throw new Error('relation claims need relation_type');
  const schema = readRelationSchema(root);
  if (schema) {
    if (!schema.relations.some(relation => relation.rel === relationType)) {
      throw new Error(`relation_type_not_in_schema: ${relationType} is not in the Relations table of SCHEMA.md`);
    }
    return;
  }
  const allowed = readOntology(root)?.ontology.relation_types;
  if (allowed !== undefined && !allowed.includes(relationType)) {
    throw new Error(`relation_type_not_in_schema: ${relationType} is not in the relation_types of ontology.json`);
  }
}
