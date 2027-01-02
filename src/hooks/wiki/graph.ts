/**
 * Wiki Graph
 *
 * Queries over the typed relations of live wiki pages (graph mode). Queries read the pages only; export also
 * writes the whole graph to a file in the wiki directory.
 * The graph is built from the pages on every query; there is no separate store.
 * A relation whose evidence quote is gone from its page is hidden unless includeStale is set.
 */

import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { claimsEnabled, listClaims } from './claims.js';
import { readEvidence } from './wiki-evidence.js';
import { readGraphSchema } from './relations.js';
import {
  ensureWikiDir,
  getWikiDir,
  isActivePage,
  readAllPages,
  resolvePageReference,
  resolveStoredLinks,
  type WikiRoot,
} from './storage.js';
import type { WikiPage } from './types.js';

/** Text results other than export are cut to this many bytes. */
const MAX_RESULT_BYTES = 4096;
const EXPORT_EXTENSION: Record<WikiGraphFormat, string> = { json: 'json', graphml: 'graphml', jsonld: 'jsonld' };
/** Past two hops, results turn to noise. */
const MAX_HOPS = 2;
/** Steps a neighbours query walks from its page. */
export const NEIGHBOR_MAX_HOPS = 3;
/** Most relations a neighbours query returns. */
export const NEIGHBOR_LIMIT = 50;

export type WikiGraphOp = 'neighbors' | 'backlinks' | 'traverse' | 'path' | 'timeline' | 'communities' | 'export';
export type WikiGraphFormat = 'json' | 'graphml' | 'jsonld';

export interface WikiGraphQuery {
  op: WikiGraphOp;
  /** Page for neighbors and backlinks (title or filename) */
  node?: string;
  /** Start page for traverse and path */
  from?: string;
  /** End page for path */
  to?: string;
  /** Hops for traverse: 1 or 2 */
  hops?: number;
  /** Timeline: only relations with since on or after this date */
  since?: string;
  /** Export format */
  format?: WikiGraphFormat;
  /** Keep relations whose evidence is no longer in the page */
  includeStale?: boolean;
}

export interface GraphEdge {
  from: string;
  to: string;
  rel: string;
  source: string;
  evidence: string;
  since?: string;
}

interface GraphLink {
  from: string;
  to: string;
}

interface WikiGraph {
  pages: Map<string, WikiPage>;
  edges: GraphEdge[];
  links: GraphLink[];
}

/** Live relations of a wiki root: the edges a graph query sees by default. */
export function liveRelations(root: WikiRoot): GraphEdge[] {
  return buildGraph(root, readAllPages(root), false).edges;
}

/**
 * The live relations one step from a page, in either direction: the edges that start or end at it. Edges to a
 * missing, withdrawn or superseded page are not returned. Needs no graph switch. `id` is the page filename.
 */
export function neighborsOf(root: WikiRoot, id: string): GraphEdge[] {
  return liveRelations(root).filter(edge => edge.from === id || edge.to === id);
}

/** A relation a neighbours query lists, with the hop it is listed at: the steps from the page to the page it was walked from. */
export interface NeighborEdge {
  hop: number;
  edge: GraphEdge;
}

export interface Neighborhood {
  edges: NeighborEdge[];
  /** True when more relations exist than NEIGHBOR_LIMIT allows, so the list is cut */
  limited: boolean;
}

/**
 * The live relations within `hops` steps of a page, in either direction. A page `visible` refuses is neither listed nor
 * walked through, so nothing beyond it is reached by way of it. The page itself is not checked. A page is walked once,
 * so a loop ends. At most NEIGHBOR_LIMIT relations are returned, and `limited` says whether any were left out.
 */
export function neighborhoodOf(
  root: WikiRoot,
  id: string,
  options: { hops: number; visible: (filename: string) => boolean },
): Neighborhood {
  if (!Number.isInteger(options.hops) || options.hops < 1 || options.hops > NEIGHBOR_MAX_HOPS) {
    throw new Error(`hops must be 1 to ${NEIGHBOR_MAX_HOPS}`);
  }
  const edges = liveRelations(root);
  const incident = new Map<string, number[]>();
  edges.forEach((edge, index) => {
    incident.set(edge.from, [...(incident.get(edge.from) ?? []), index]);
    incident.set(edge.to, [...(incident.get(edge.to) ?? []), index]);
  });

  const listed = new Set<number>();
  const reached = new Set([id]);
  const found: NeighborEdge[] = [];
  let frontier = [id];
  let limited = false;
  for (let hop = 1; hop <= options.hops && !limited; hop++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const index of incident.get(node) ?? []) {
        if (listed.has(index)) continue;
        const edge = edges[index];
        const other = edge.from === node ? edge.to : edge.from;
        // The page the query starts from is always reachable back to; any other page must be visible.
        if (other !== id && !options.visible(other)) continue;
        if (found.length === NEIGHBOR_LIMIT) {
          limited = true;
          break;
        }
        listed.add(index);
        found.push({ hop, edge });
        if (!reached.has(other)) {
          reached.add(other);
          next.push(other);
        }
      }
      if (limited) break;
    }
    frontier = next;
  }
  return { edges: found, limited };
}

/** The source of an evidence list: the first readable evidence's attribution, path or reference. */
function evidenceSource(root: string, evidenceIds: string[]): string {
  for (const id of evidenceIds) {
    const descriptor = readEvidence(root, id);
    if (descriptor) return descriptor.attribution ?? descriptor.path ?? descriptor.ref ?? id;
  }
  return 'claim';
}

/** Build the graph from pages: typed relations as edges, [[wikilinks]] kept apart for backlinks. */
function buildGraph(root: WikiRoot, pages: WikiPage[], includeStale: boolean): WikiGraph {
  const byFilename = new Map(pages.map(page => [page.filename, page]));
  const edges: GraphEdge[] = [];
  const links: GraphLink[] = [];
  // A relation from or to a missing, withdrawn or superseded page is not a fact the graph serves.
  const isLiveEnd = (filename: string): boolean => {
    const page = byFilename.get(filename);
    return page !== undefined && isActivePage(page);
  };
  // Claims are kept in project wikis only; the library has none to add.
  if (typeof root === 'string' && claimsEnabled()) {
    // Active relation claims are edges too; their evidence and their expires_at are checked by the claim-health lint, not here,
    // so an expired claim still gives its edge. One edge per from, to and relation: a reaffirm adds a claim with the same triple.
    const seen = new Set<string>();
    for (const claim of listClaims(root)) {
      const fm = claim.frontmatter;
      if (fm.lifecycle !== 'active' || fm.claim_kind !== 'relation') continue;
      // A reaffirms or contradicts annotation carries no from or to, so it is not an edge of its own.
      if (fm.from === undefined || fm.to === undefined || fm.relation_type === undefined) continue;
      // A merge can make both ends one page; a page related to itself is not an edge.
      if (fm.from === fm.to) continue;
      if (!isLiveEnd(fm.from) || !isLiveEnd(fm.to)) continue;
      const key = `${fm.from}\n${fm.to}\n${fm.relation_type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        from: fm.from,
        to: fm.to,
        rel: fm.relation_type,
        source: evidenceSource(root, fm.evidence),
        evidence: claim.text,
      });
    }
  }
  for (const page of pages) {
    const relations = isLiveEnd(page.filename) ? page.frontmatter.relations ?? [] : [];
    for (const relation of relations) {
      if (!isLiveEnd(relation.to)) continue;
      if (!includeStale && !page.content.includes(relation.evidence)) continue;
      edges.push({
        from: page.filename,
        to: relation.to,
        rel: relation.rel,
        source: relation.source,
        evidence: relation.evidence,
        ...(relation.since ? { since: relation.since } : {}),
      });
    }
    for (const target of resolveStoredLinks(page, filename => byFilename.get(filename))) {
      links.push({ from: page.filename, to: target });
    }
  }
  return { pages: byFilename, edges, links };
}

/** Run one graph query on a wiki root. Throws with the reason when the query cannot run. */
export function runWikiGraph(root: string, query: WikiGraphQuery): string {
  if (!readGraphSchema(root)) {
    throw new Error('graph mode off: set OMC_WIKI_GRAPH=1 and add a ## Relations section to .omc/wiki/SCHEMA.md');
  }
  const graph = buildGraph(root, readAllPages(root), query.includeStale === true);
  const resolve = (name: string): string => {
    const filename = resolvePageReference(root, name);
    if (!graph.pages.has(filename)) throw new Error(`page not found: ${name}`);
    return filename;
  };

  let text: string;
  switch (query.op) {
    case 'neighbors': {
      const node = resolve(requireArg(query.node, 'node'));
      text = [
        ...graph.edges.filter(e => e.from === node).map(e => `out  ${edgeLine(e)}`),
        ...graph.edges.filter(e => e.to === node).map(e => `in   ${edgeLine(e)}`),
      ].join('\n') || 'no relations';
      break;
    }
    case 'backlinks': {
      const node = resolve(requireArg(query.node, 'node'));
      text = [
        ...graph.edges.filter(e => e.to === node).map(e => `relation ${edgeLine(e)}`),
        ...graph.links.filter(l => l.to === node).map(l => `link ${l.from} -> ${l.to}`),
      ].join('\n') || 'no backlinks';
      break;
    }
    case 'traverse':
      text = traverse(graph, resolve(requireArg(query.from, 'from')), query.hops ?? 1);
      break;
    case 'path':
      text = shortestPath(graph, resolve(requireArg(query.from, 'from')), resolve(requireArg(query.to, 'to')));
      break;
    case 'timeline':
      text = timeline(graph, query.since);
      break;
    case 'communities':
      text = communities(graph);
      break;
    case 'export':
      return exportToFile(root, graph, query.format ?? 'json');
  }
  return capResult(text);
}

function requireArg(value: string | undefined, name: string): string {
  if (!value) throw new Error(`missing argument: ${name}`);
  return value;
}

export function edgeLine(edge: GraphEdge): string {
  return `${edge.from} -[${edge.rel}]-> ${edge.to} | source: ${edge.source} | evidence: "${edge.evidence}"`;
}

/** Breadth-first walk along outgoing relations, one line per edge, labelled with its hop. */
function traverse(graph: WikiGraph, start: string, hops: number): string {
  if (!Number.isInteger(hops) || hops < 1 || hops > MAX_HOPS) {
    throw new Error(`hops must be 1 or ${MAX_HOPS}: past ${MAX_HOPS} hops results turn to noise`);
  }
  const seen = new Set([start]);
  let frontier = [start];
  const lines: string[] = [];
  for (let hop = 1; hop <= hops; hop++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const edge of graph.edges.filter(e => e.from === node)) {
        lines.push(`hop ${hop}: ${edgeLine(edge)}`);
        if (!seen.has(edge.to)) {
          seen.add(edge.to);
          next.push(edge.to);
        }
      }
    }
    frontier = next;
  }
  return lines.join('\n') || 'no relations from this page';
}

/** Shortest directed path of relations, up to MAX_HOPS. */
function shortestPath(graph: WikiGraph, start: string, goal: string): string {
  if (start === goal) return `${start} is the same page`;
  const arrivedBy = new Map<string, GraphEdge>();
  const seen = new Set([start]);
  let frontier = [start];
  for (let hop = 1; hop <= MAX_HOPS && !arrivedBy.has(goal); hop++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const edge of graph.edges.filter(e => e.from === node)) {
        if (seen.has(edge.to)) continue;
        seen.add(edge.to);
        arrivedBy.set(edge.to, edge);
        next.push(edge.to);
      }
    }
    frontier = next;
  }
  if (!arrivedBy.has(goal)) return `no path within ${MAX_HOPS} hops`;

  const path: GraphEdge[] = [];
  for (let node = goal; node !== start; node = arrivedBy.get(node)!.from) {
    path.unshift(arrivedBy.get(node)!);
  }
  return path.map(edgeLine).join('\n');
}

/** Dated relations in ascending order of their since date. */
function timeline(graph: WikiGraph, since: string | undefined): string {
  const dated = graph.edges
    .filter((e): e is GraphEdge & { since: string } => e.since !== undefined && (!since || e.since >= since))
    .sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
  return dated.map(e => `${e.since}  ${edgeLine(e)}`).join('\n') || 'no dated relations';
}

/** Connected components over relations, ignoring direction. Single pages are not listed. */
function communities(graph: WikiGraph): string {
  const parent = new Map<string, string>();
  const rootOf = (node: string): string => {
    let root = node;
    while (parent.has(root)) root = parent.get(root)!;
    return root;
  };
  for (const edge of graph.edges) {
    const a = rootOf(edge.from);
    const b = rootOf(edge.to);
    if (a !== b) parent.set(a, b);
  }

  const groups = new Map<string, string[]>();
  for (const node of new Set(graph.edges.flatMap(e => [e.from, e.to]))) {
    const root = rootOf(node);
    groups.set(root, [...(groups.get(root) ?? []), node]);
  }
  const sorted = [...groups.values()]
    .map(members => members.sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  return sorted
    .map((members, i) => `community ${i + 1} (${members.length} pages): ${members.join(', ')}`)
    .join('\n') || 'no communities';
}

/** Write the whole export to <wiki dir>/graph.<format>, overwriting the previous one, and return its path and size. */
function exportToFile(root: string, graph: WikiGraph, format: WikiGraphFormat): string {
  const document = exportGraph(graph, format);
  ensureWikiDir(root);
  const file = join(getWikiDir(root), `graph.${EXPORT_EXTENSION[format]}`);
  atomicWriteFileSync(file, document);
  return `exported ${Buffer.byteLength(document, 'utf-8')} bytes to ${file}`;
}

function exportGraph(graph: WikiGraph, format: WikiGraphFormat): string {
  const pages = [...graph.pages.values()];
  if (format === 'graphml') return toGraphML(graph, pages);
  if (format === 'jsonld') return toJsonLd(graph, pages);
  return JSON.stringify({
    nodes: pages.map(p => ({ id: p.filename, title: p.frontmatter.title, tags: p.frontmatter.tags })),
    edges: graph.edges,
  }, null, 2);
}

function toGraphML(graph: WikiGraph, pages: WikiPage[]): string {
  const nodes = pages.map(p =>
    `    <node id="${escapeXml(p.filename)}"><data key="title">${escapeXml(p.frontmatter.title)}</data></node>`);
  const edges = graph.edges.map((e, i) =>
    `    <edge id="e${i}" source="${escapeXml(e.from)}" target="${escapeXml(e.to)}">` +
    `<data key="rel">${escapeXml(e.rel)}</data><data key="evidence">${escapeXml(e.evidence)}</data></edge>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
    '  <key id="title" for="node" attr.name="title" attr.type="string"/>',
    '  <key id="rel" for="edge" attr.name="rel" attr.type="string"/>',
    '  <key id="evidence" for="edge" attr.name="evidence" attr.type="string"/>',
    '  <graph id="wiki" edgedefault="directed">',
    ...nodes,
    ...edges,
    '  </graph>',
    '</graphml>',
  ].join('\n');
}

function toJsonLd(graph: WikiGraph, pages: WikiPage[]): string {
  // Relation names are not defined terms; @vocab maps each of them to an IRI, so a JSON-LD processor keeps the edges.
  const document = {
    '@context': { '@vocab': 'urn:omc-wiki:', title: 'http://schema.org/name', tags: 'http://schema.org/keywords' },
    '@graph': pages.map(page => {
      const node: Record<string, unknown> = {
        '@id': page.filename,
        title: page.frontmatter.title,
        tags: page.frontmatter.tags,
      };
      for (const edge of graph.edges.filter(e => e.from === page.filename)) {
        const targets = (node[edge.rel] as Array<{ '@id': string }> | undefined) ?? [];
        node[edge.rel] = [...targets, { '@id': edge.to }];
      }
      return node;
    }),
  };
  return JSON.stringify(document, null, 2);
}

// Characters XML 1.0 does not allow at all, not even as character references: control characters other than tab, line
// feed and carriage return, U+FFFE and U+FFFF, and lone surrogates. Each one becomes U+FFFD so the document stays well-formed.
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function escapeXml(value: string): string {
  return value
    .replace(XML_INVALID, '\uFFFD')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Cut the text to MAX_RESULT_BYTES, marking the cut. The cut falls at a line break when one fits, and never inside
 * a character.
 */
function capResult(text: string): string {
  if (Buffer.byteLength(text, 'utf-8') <= MAX_RESULT_BYTES) return text;
  let kept = '';
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character, 'utf-8');
    if (bytes > MAX_RESULT_BYTES) break;
    kept += character;
  }
  const lineEnd = kept.lastIndexOf('\n');
  if (lineEnd > 0) kept = kept.slice(0, lineEnd);
  return `${kept}\n[truncated at ${MAX_RESULT_BYTES} bytes]`;
}
