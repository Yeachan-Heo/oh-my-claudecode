/**
 * Wiki Relations
 *
 * Graph-mode schema: the `## Relations` section of `.omc/wiki/SCHEMA.md`.
 * The table there is the only vocabulary of typed relations for the wiki.
 * Graph mode is on only when OMC_WIKI_GRAPH=1 and that section exists.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getWikiDir, readPage, resolvePageReference, SCHEMA_FILE } from './storage.js';
import type { WikiPage, WikiRejectedRelation, WikiRelation, WikiRelationInput } from './types.js';

export interface WikiRelationType {
  /** Relation name, uppercase, e.g. CONTRIBUTED_TO */
  rel: string;
  /** Tag the subject page must carry */
  from: string;
  /** Tag the target page must carry */
  to: string;
  notes: string;
}

export interface WikiRelationSchema {
  relations: WikiRelationType[];
  competencyQuestions: string[];
  /** Recurring relations proposed for later promotion; never valid relation names */
  candidates: string[];
}

/** Relation names are uppercase words. RELATED_TO is too vague to be a relation name. */
const RELATION_NAME = /^[A-Z][A-Z0-9_]*$/;
const REJECTED_RELATION_NAMES = new Set(['RELATED_TO']);

/**
 * Parse the `## Relations` section of a SCHEMA.md text.
 * Returns null when the section is absent, which means the wiki is not in graph mode.
 */
export function parseRelationSchema(text: string): WikiRelationSchema | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === '## Relations');
  if (start === -1) return null;

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const section = lines.slice(start + 1, end);

  const relations: WikiRelationType[] = [];
  const competencyQuestions: string[] = [];
  const candidates: string[] = [];
  let list: string[] | null = null;

  for (const raw of section) {
    const line = raw.trim();
    if (line.startsWith('|')) {
      list = null;
      const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
      if (cells.length < 3 || cells[0] === 'Relation' || cells.every(cell => /^:?-+:?$/.test(cell))) continue;
      const [rel, from, to, notes = ''] = cells;
      if (!RELATION_NAME.test(rel) || REJECTED_RELATION_NAMES.has(rel)) continue;
      relations.push({ rel, from, to, notes });
    } else if (/^Competency questions:$/i.test(line)) {
      list = competencyQuestions;
    } else if (/^Candidate relations:$/i.test(line)) {
      list = candidates;
    } else if (line.startsWith('- ') && list) {
      list.push(line.slice(2).trim());
    }
  }

  return { relations, competencyQuestions, candidates };
}

/** Read the relation schema of a wiki root. Null when there is no SCHEMA.md or no Relations section. */
export function readRelationSchema(root: string): WikiRelationSchema | null {
  const schemaPath = join(getWikiDir(root), SCHEMA_FILE);
  if (!existsSync(schemaPath)) return null;
  return parseRelationSchema(readFileSync(schemaPath, 'utf-8'));
}

/**
 * relation_types from `.omc/wiki/ontology.json`, if that file exists and has the list.
 * Used only to report vocabulary drift against the SCHEMA.md table.
 */
export function readOntologyRelationTypes(root: string): string[] | null {
  const ontologyPath = join(getWikiDir(root), 'ontology.json');
  if (!existsSync(ontologyPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(ontologyPath, 'utf-8'));
    const types = (parsed as { relation_types?: unknown } | null)?.relation_types;
    return Array.isArray(types) && types.every(t => typeof t === 'string') ? types : null;
  } catch {
    return null;
  }
}

/**
 * The relation schema when graph mode is on: OMC_WIKI_GRAPH=1 and SCHEMA.md has a Relations section.
 * Null means graph mode is off for this wiki.
 */
export function readGraphSchema(root: string): WikiRelationSchema | null {
  return process.env.OMC_WIKI_GRAPH === '1' ? readRelationSchema(root) : null;
}

/**
 * Check proposed relations against the schema and the pages they touch.
 * Each one is accepted or rejected with a reason; a rejection never stops the page write.
 * `page` is the page as it will be written, so its tags and content are the merged ones.
 */
export function checkRelations(
  root: string,
  schema: WikiRelationSchema,
  page: WikiPage,
  inputs: WikiRelationInput[],
  defaultSource: string | undefined,
): { accepted: WikiRelation[]; rejected: WikiRejectedRelation[] } {
  const accepted: WikiRelation[] = [];
  const rejected: WikiRejectedRelation[] = [];
  for (const input of inputs) {
    const outcome = checkRelation(root, schema, page, input, defaultSource);
    if (typeof outcome === 'string') rejected.push({ rel: input.rel, to: input.to, reason: outcome });
    else accepted.push(outcome);
  }
  return { accepted, rejected };
}

function checkRelation(
  root: string,
  schema: WikiRelationSchema,
  page: WikiPage,
  input: WikiRelationInput,
  defaultSource: string | undefined,
): WikiRelation | string {
  const type = schema.relations.find(r => r.rel === input.rel);
  if (!type) return `relation type not in schema: ${input.rel}`;
  if (!page.frontmatter.tags.includes(type.from)) return `domain: subject page lacks tag ${type.from}`;

  const targetFilename = resolvePageReference(root, input.to);
  const target = readPage(root, targetFilename);
  if (!target) return 'target page not found';
  if (!target.frontmatter.tags.includes(type.to)) return `range: target page lacks tag ${type.to}`;

  const source = input.source || defaultSource;
  if (!input.evidence || !source) return 'missing evidence or source';
  if (!page.content.includes(input.evidence)) return 'evidence not found';

  return {
    rel: input.rel,
    to: targetFilename,
    source,
    evidence: input.evidence,
    ...(input.since ? { since: input.since } : {}),
    ...(input.confidence ? { confidence: input.confidence } : {}),
  };
}

/** Add accepted relations to the existing ones, skipping exact duplicates (same rel, target and evidence). */
export function addRelations(existing: WikiRelation[], accepted: WikiRelation[]): WikiRelation[] {
  const keys = new Set(existing.map(relationKey));
  const merged = [...existing];
  for (const relation of accepted) {
    const key = relationKey(relation);
    if (keys.has(key)) continue;
    keys.add(key);
    merged.push(relation);
  }
  return merged;
}

function relationKey(relation: WikiRelation): string {
  return JSON.stringify([relation.rel, relation.to, relation.evidence]);
}
