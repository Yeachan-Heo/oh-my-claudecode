/**
 * Wiki Merge
 *
 * Alias merging for graph mode. `propose` lists likely duplicate pages with their evidence;
 * `apply` merges only pairs the user approved explicitly, and needs OMC_WIKI_HISTORY=1.
 * Merges are never automatic.
 */

import { randomUUID } from 'crypto';
import { readGraphSchema } from './relations.js';
import { runWikiLifecycle } from './lifecycle.js';
import { readAllPages, resolveStoredLinks } from './storage.js';
import type { WikiPage } from './types.js';

/** Aliases up to this length may be matched as an acronym (e.g. SEU for Southeast University). */
const MAX_ACRONYM_LENGTH = 6;

export interface WikiMergePair {
  a: string;
  b: string;
}

export interface WikiMergeProposal {
  a: string;
  b: string;
  evidence: string[];
  confidence: 'high' | 'medium' | 'low';
}

export type WikiMergeInput =
  | { op: 'propose' }
  | { op: 'apply'; approved: WikiMergePair[] };

/** Run a merge operation on a wiki root. Throws with the reason when it cannot run. */
export function runWikiMerge(root: string, input: WikiMergeInput): string {
  if (!readGraphSchema(root)) {
    throw new Error('graph mode off: set OMC_WIKI_GRAPH=1 and add a ## Relations section to .omc/wiki/SCHEMA.md');
  }
  if (input.op === 'propose') {
    const proposals = proposeMerges(root);
    if (proposals.length === 0) return 'no merge candidates';
    return proposals
      .map(p => `${p.a} + ${p.b} | confidence: ${p.confidence} | ${p.evidence.join('; ')}`)
      .join('\n');
  }
  return applyApproved(root, input.approved);
}

/**
 * Pairs of pages that share a tag and a name key (same name, an alias equal to a name,
 * or a short alias that is a subsequence of a name), and that do not have disjoint neighbours.
 */
function proposeMerges(root: string): WikiMergeProposal[] {
  const pages = readAllPages(root);
  const byFilename = new Map(pages.map(p => [p.filename, p]));
  const neighbours = new Map(pages.map(p => [p.filename, neighbourSet(p, byFilename)]));
  const proposals: WikiMergeProposal[] = [];

  for (let i = 0; i < pages.length; i++) {
    for (let j = i + 1; j < pages.length; j++) {
      const a = pages[i];
      const b = pages[j];
      if (!a.frontmatter.tags.some(tag => b.frontmatter.tags.includes(tag))) continue;

      const keys = nameKeys(a, b);
      if (keys.evidence.length === 0) continue;

      const na = neighbours.get(a.filename)!;
      const nb = neighbours.get(b.filename)!;
      const shared = [...na].filter(n => nb.has(n) && n !== a.filename && n !== b.filename).sort();
      if (na.size > 0 && nb.size > 0 && shared.length === 0) continue;

      const evidence = [...keys.evidence];
      if (shared.length > 0) evidence.push(`shared neighbours: ${shared.join(', ')}`);
      const hasNeighbourInfo = na.size > 0 && nb.size > 0;
      const confidence: WikiMergeProposal['confidence'] =
        keys.exact && shared.length > 0 ? 'high'
          : (keys.exact && !hasNeighbourInfo) || (!keys.exact && shared.length > 0) ? 'medium'
            : 'low';
      proposals.push({ a: a.filename, b: b.filename, evidence, confidence });
    }
  }
  return proposals;
}

/** Name evidence for a pair. `exact` is true for equal names or an alias equal to a name. */
function nameKeys(a: WikiPage, b: WikiPage): { evidence: string[]; exact: boolean } {
  const evidence: string[] = [];
  let exact = false;
  const nameA = normalizeName(a.frontmatter.title);
  const nameB = normalizeName(b.frontmatter.title);
  if (nameA && nameA === nameB) {
    evidence.push(`same name "${a.frontmatter.title}"`);
    exact = true;
  }
  for (const [x, y] of [[a, b], [b, a]] as const) {
    const yNames = [normalizeName(y.frontmatter.title), ...(y.frontmatter.aliases ?? []).map(normalizeName)];
    for (const alias of x.frontmatter.aliases ?? []) {
      const key = normalizeName(alias);
      if (!key) continue;
      if (yNames.includes(key)) {
        evidence.push(`alias ${alias} matches "${y.frontmatter.title}"`);
        exact = true;
      } else if (key.length >= 2 && key.length <= MAX_ACRONYM_LENGTH && isAcronymOf(key, normalizeName(y.frontmatter.title))) {
        evidence.push(`alias ${alias} is a subsequence of "${y.frontmatter.title}"`);
      }
    }
  }
  return { evidence, exact };
}

/** The first letter matches and the alias letters appear in order in the name. */
function isAcronymOf(alias: string, name: string): boolean {
  if (!name || alias[0] !== name[0]) return false;
  let position = 0;
  for (const letter of alias) {
    position = name.indexOf(letter, position);
    if (position === -1) return false;
    position += 1;
  }
  return true;
}

function normalizeName(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Filenames of pages linked from or linked by a page: [[links]] and typed relations, both directions. */
function neighbourSet(page: WikiPage, byFilename: Map<string, WikiPage>): Set<string> {
  const names = new Set<string>(resolveStoredLinks(page, filename => byFilename.get(filename)));
  for (const relation of page.frontmatter.relations ?? []) names.add(relation.to);
  return names;
}

/**
 * apply: merges each approved pair with the wiki lifecycle merge. The first page of a pair
 * survives and the second is archived. Only with OMC_WIKI_HISTORY=1.
 */
function applyApproved(root: string, approved: WikiMergePair[]): string {
  if (approved.length === 0) throw new Error('not approved: list the pairs to merge in approved');
  if (process.env.OMC_WIKI_HISTORY !== '1') throw new Error('requires OMC_WIKI_HISTORY=1');
  return approved.map(pair => {
    const receipt = runWikiLifecycle(root, {
      action: 'merge',
      page: pair.a,
      other: pair.b,
      requestId: `merge-${randomUUID()}`,
      reason: 'approved merge',
    });
    return `merged ${pair.b} into ${pair.a} (receipt ${receipt.requestId})`;
  }).join('\n');
}
