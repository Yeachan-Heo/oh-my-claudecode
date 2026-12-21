/**
 * Wiki Relation Audit
 *
 * Quality gate for typed relations (graph mode). The audit draws a fixed sample of
 * relations with their evidence quotes; the agent judges each one; the verdicts give
 * precision, which is logged to log.md.
 */

import { createHash } from 'crypto';
import { readGraphSchema } from './relations.js';
import { edgeLine, liveRelations, type GraphEdge } from './graph.js';
import { appendLog } from './storage.js';

/** Relations drawn per audit (all of them when there are fewer). */
const SAMPLE_SIZE = 50;
/** Precision below this percentage is reported as below target. */
const TARGET_PRECISION_PERCENT = 90;

export interface WikiRelationVerdict {
  /** Sample id printed by a previous audit call */
  id: string;
  /** Whether the relation is right: the entity is real and the evidence states it */
  correct: boolean;
}

/**
 * Run the relation audit.
 * Without verdicts it returns the sample for judging. With verdicts it covers the whole
 * sample once, computes precision, logs it, and warns when precision is below target.
 */
export function runWikiRelationAudit(root: string, input: { verdicts?: WikiRelationVerdict[] }): string {
  if (!readGraphSchema(root)) {
    throw new Error('graph mode off: set OMC_WIKI_GRAPH=1 and add a ## Relations section to .omc/wiki/SCHEMA.md');
  }
  const relations = liveRelations(root);
  const sample = drawSample(relations);
  if (sample.length === 0) return 'No relations to audit.';

  if (!input.verdicts) {
    return [
      `Audit sample: ${sample.length} of ${relations.length} relations. Judge each against its evidence quote, then call again with verdicts.`,
      ...sample.map(({ id, edge }) => `${id} ${edgeLine(edge)}`),
    ].join('\n');
  }

  const ids = new Set(sample.map(s => s.id));
  const seen = new Set<string>();
  for (const verdict of input.verdicts) {
    if (!ids.has(verdict.id)) throw new Error(`relation not in the sample: ${verdict.id}`);
    if (seen.has(verdict.id)) throw new Error(`duplicate verdict: ${verdict.id}`);
    seen.add(verdict.id);
  }
  if (seen.size !== sample.length) {
    throw new Error(`verdicts must cover every sampled relation: ${sample.length} expected, ${seen.size} given`);
  }

  const correct = input.verdicts.filter(v => v.correct).length;
  // Compared without rounding: 26 of 29 (89.66%) is below target. The shown figure rounds down, so it never exceeds the true one.
  const belowTarget = correct * 100 < TARGET_PRECISION_PERCENT * sample.length;
  const percent = Math.floor((correct * 100) / sample.length);
  const summary = `Relation audit: ${correct}/${sample.length} correct (${percent}%)${belowTarget ? ', below target' : ''}`;
  appendLog(root, {
    timestamp: new Date().toISOString(),
    operation: 'audit',
    pagesAffected: [],
    summary,
  });
  return belowTarget
    ? `${summary}. Target is ${TARGET_PRECISION_PERCENT}%: fix the extraction, remove the bad relations, then audit again.`
    : summary;
}

/**
 * The sample: the relations with the smallest hashes, so the same wiki always yields the same sample.
 * Each id is listed once, so a verdict per printed line always matches one sampled relation.
 */
function drawSample(relations: GraphEdge[]): Array<{ id: string; edge: GraphEdge }> {
  const byId = new Map<string, { id: string; edge: GraphEdge }>();
  for (const edge of relations) {
    const id = relationId(edge);
    if (!byId.has(id)) byId.set(id, { id, edge });
  }
  return [...byId.values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, SAMPLE_SIZE);
}

function relationId(edge: GraphEdge): string {
  return createHash('sha256')
    .update(JSON.stringify([edge.from, edge.rel, edge.to, edge.evidence, edge.source, edge.since ?? null]))
    .digest('hex')
    .slice(0, 12);
}
