/**
 * Wiki Relations
 *
 * Graph-mode schema: the `## Relations` section of `.omc/wiki/SCHEMA.md`.
 * The table there is the only vocabulary of typed relations for the wiki.
 * Graph mode is on only when OMC_WIKI_GRAPH=1 and that section exists.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getWikiDir, SCHEMA_FILE } from './storage.js';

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
 * Graph mode for a wiki root: the OMC_WIKI_GRAPH switch is on and SCHEMA.md has a Relations section.
 */
export function graphModeEnabled(root: string): boolean {
  return process.env.OMC_WIKI_GRAPH === '1' && readRelationSchema(root) !== null;
}
