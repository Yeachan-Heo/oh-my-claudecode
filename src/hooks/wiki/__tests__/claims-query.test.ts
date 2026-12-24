/**
 * Tests for claim queries (OMC_WIKI_CLAIMS=1): wiki_claims search modes, the wiki_timeline axis,
 * and relation claims as edges of wiki_graph.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { readClaim, runClaimWrite, type ClaimWriteInput, type ClaimWriteOutcome } from '../claims.js';
import { claimTimeline, searchClaims } from '../claims-query.js';
import { attachEvidence } from '../wiki-evidence.js';
import { runWikiGraph } from '../graph.js';
import { runWikiLifecycle } from '../lifecycle.js';
import { writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

const T0 = '2026-01-10T09:00:00.000Z';

function claimIdOf(outcome: ClaimWriteOutcome): string {
  return outcome.status === 'reused' ? outcome.id : outcome.receipt.claimIds[0];
}

describe('wiki claim queries (OMC_WIKI_CLAIMS=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousClaims: string | undefined;
  let requestSeq = 0;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-claim-query-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousClaims = process.env.OMC_WIKI_CLAIMS;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_CLAIMS = '1';
    seedPage('auth.md', 'Ana', ['person']);
    seedPage('other.md', 'Project', ['project']);
    fs.mkdirSync(path.join(tempDir, 'docs'));
    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'one\ntwo\nthree\n');
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousClaims === undefined) delete process.env.OMC_WIKI_CLAIMS;
    else process.env.OMC_WIKI_CLAIMS = previousClaims;
  });

  function seedPage(filename: string, title: string, tags: string[]): void {
    writePage(tempDir, {
      filename,
      frontmatter: {
        title,
        tags,
        created: T0,
        updated: T0,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: `\n# ${title}\n\nbody\n`,
    });
  }

  function add(overrides: Partial<ClaimWriteInput>): string {
    requestSeq += 1;
    const evidence = attachEvidence(tempDir, {
      kind: 'file',
      path: 'docs/a.md',
      lines: { from: 1, to: 3 },
      quote: 'two',
      privacyTier: 'internal',
    });
    const outcome = runClaimWrite(tempDir, {
      action: 'add',
      requestId: `query-req-${requestSeq}`,
      subject: 'auth.md',
      text: 'Ana owns the login limit.',
      claimKind: 'fact',
      assertionOrigin: 'source',
      evidence: [evidence.id],
      ...overrides,
    });
    return claimIdOf(outcome);
  }

  it('timeline day mode returns only claims whose occurred_at falls on the day', () => {
    const on = add({ text: 'Ana joined.', occurredAt: '2026-12-01T10:00:00.000Z' });
    add({ text: 'Ana left.', occurredAt: '2026-11-30T23:00:00.000Z' });
    const result = claimTimeline(tempDir, {
      field: 'occurred_at',
      mode: 'day',
      from: '2026-12-01',
      to: '2026-12-01',
    });
    const ids = result.groups.flatMap(group => group.rows.map(row => row.claimId));
    expect(ids).toEqual([on]);
    expect(result.groups.map(group => group.key)).toEqual(['2026-12-01']);
  });

  it('route-question lists the subjects with their hit counts and no claim text', () => {
    add({ text: 'The login limit is 100.' });
    add({ text: 'The session limit is 30 minutes.' });
    const result = searchClaims(tempDir, 'limit', 'route-question');
    expect(result.claims).toEqual([]);
    expect(result.subjects).toEqual([{ subject: 'auth.md', hits: 2 }]);
  });

  it('a confirmation attribution finds the claim it confirms', () => {
    const onPerson = add({ text: 'Ana owns the cache.', attribution: 'Ana Kowal' });
    runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: 'query-confirm-attribution',
      id: onPerson,
      relation: 'reaffirms',
      assertionOrigin: 'source',
      attribution: 'Bea Nowak',
      evidence: readClaim(tempDir, onPerson)?.frontmatter.evidence ?? [],
    });
    expect(searchClaims(tempDir, 'Bea Nowak', 'find-person').claims.map(hit => hit.matchedClaimId)).toEqual([onPerson]);
  });

  it('a matching confirmation adds its evidence to the evidence of the claim it confirms', () => {
    const onPerson = add({ text: 'Ana owns the cache.', attribution: 'Ana Kowal' });
    const confirmEvidence = attachEvidence(tempDir, {
      kind: 'file',
      path: 'docs/a.md',
      lines: { from: 1, to: 2 },
      quote: 'one',
      privacyTier: 'internal',
    }).id;
    runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: 'query-confirm-evidence',
      id: onPerson,
      relation: 'reaffirms',
      assertionOrigin: 'source',
      attribution: 'Bea Nowak',
      evidence: [confirmEvidence],
    });
    const own = readClaim(tempDir, onPerson)?.frontmatter.evidence ?? [];
    const hit = searchClaims(tempDir, 'Bea Nowak', 'find-person').claims[0];
    expect(hit.matchedClaimId).toBe(onPerson);
    expect(hit.evidenceSourceIds).toEqual([...own, confirmEvidence]);
  });

  it('find-person filters by attribution on pages tagged person', () => {
    const onPerson = add({ text: 'Ana owns the cache.', attribution: 'Ana Kowal' });
    add({ subject: 'other.md', text: 'Ana owns the project.', attribution: 'Ana Kowal' });
    const result = searchClaims(tempDir, 'Ana Kowal', 'find-person');
    expect(result.claims.map(hit => hit.matchedClaimId)).toEqual([onPerson]);
    expect(result.claims[0]).toMatchObject({ subject: 'auth.md' });
  });

  it('raw-claim matches every query word in the claim text', () => {
    const match = add({ text: 'The export limit is 50 rows.' });
    add({ text: 'The export format is CSV.' });
    const result = searchClaims(tempDir, 'export limit', 'raw-claim');
    expect(result.claims.map(hit => hit.matchedClaimId)).toEqual([match]);
    expect(result.claims[0].evidenceSourceIds).toHaveLength(1);
  });

  it('a query with no words the tokenizer reads matches no claim in any word mode', () => {
    add({ text: 'The export limit is 50 rows.' });
    for (const mode of ['raw-claim', 'source-evidence', 'route-question', 'auto'] as const) {
      expect(searchClaims(tempDir, '', mode).claims).toEqual([]);
      expect(searchClaims(tempDir, '?!', mode).claims).toEqual([]);
      expect(searchClaims(tempDir, 'лимит', mode).claims).toEqual([]);
    }
  });

  it('a relation claim is an edge of wiki_graph with its evidence', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'),
      '# Schema\n\n## Relations\n\n| Relation | From | To | Notes |\n| --- | --- | --- | --- |\n| CONTRIBUTED_TO | person | project | |\n',
    );
    add({
      claimKind: 'relation',
      text: 'Ana contributed to the project.',
      to: 'other.md',
      relationType: 'CONTRIBUTED_TO',
    });
    const previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.OMC_WIKI_GRAPH = '1';
    try {
      const text = runWikiGraph(tempDir, { op: 'neighbors', node: 'auth.md' });
      expect(text).toContain('auth.md -[CONTRIBUTED_TO]-> other.md');
    } finally {
      if (previousGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
      else process.env.OMC_WIKI_GRAPH = previousGraph;
    }
  });

  it('a relation claim that a merge makes a page relate to itself is not an edge of wiki_graph', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'),
      '# Schema\n\n## Relations\n\n| Relation | From | To | Notes |\n| --- | --- | --- | --- |\n| CONTRIBUTED_TO | person | project | |\n',
    );
    const id = add({
      claimKind: 'relation',
      text: 'Ana contributed to the project.',
      to: 'other.md',
      relationType: 'CONTRIBUTED_TO',
    });
    const previousHistory = process.env.OMC_WIKI_HISTORY;
    const previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.OMC_WIKI_HISTORY = '1';
    process.env.OMC_WIKI_GRAPH = '1';
    try {
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'other.md',
        other: 'auth.md',
        requestId: 'graph-self-merge',
        reason: 'same project',
      });
      expect(readClaim(tempDir, id)?.frontmatter).toMatchObject({ from: 'other.md', to: 'other.md' });
      expect(runWikiGraph(tempDir, { op: 'neighbors', node: 'other.md' })).not.toContain('other.md -[CONTRIBUTED_TO]-> other.md');
    } finally {
      if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
      else process.env.OMC_WIKI_HISTORY = previousHistory;
      if (previousGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
      else process.env.OMC_WIKI_GRAPH = previousGraph;
    }
  });

  it('an updates annotation of a relation claim keeps the edge, with the new statement', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'),
      '# Schema\n\n## Relations\n\n| Relation | From | To | Notes |\n| --- | --- | --- | --- |\n| CONTRIBUTED_TO | person | project | |\n',
    );
    const id = add({
      claimKind: 'relation',
      text: 'Ana contributed to the project.',
      to: 'other.md',
      relationType: 'CONTRIBUTED_TO',
    });
    runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: 'graph-updates-1',
      id,
      relation: 'updates',
      text: 'Ana led the project.',
      assertionOrigin: 'source',
      evidence: readClaim(tempDir, id)?.frontmatter.evidence ?? [],
    });
    const previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.OMC_WIKI_GRAPH = '1';
    try {
      const lines = runWikiGraph(tempDir, { op: 'neighbors', node: 'auth.md' }).split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('evidence: "Ana led the project."');
    } finally {
      if (previousGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
      else process.env.OMC_WIKI_GRAPH = previousGraph;
    }
  });

  it('a contradicting annotation of a relation claim is not a second edge of wiki_graph', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'),
      '# Schema\n\n## Relations\n\n| Relation | From | To | Notes |\n| --- | --- | --- | --- |\n| CONTRIBUTED_TO | person | project | |\n',
    );
    const id = add({
      claimKind: 'relation',
      text: 'Ana contributed to the project.',
      to: 'other.md',
      relationType: 'CONTRIBUTED_TO',
    });
    runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: 'graph-contradict-1',
      id,
      relation: 'contradicts',
      text: 'Ana did not contribute to the project.',
      assertionOrigin: 'agent_inference',
      evidence: readClaim(tempDir, id)?.frontmatter.evidence ?? [],
    });
    const previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.OMC_WIKI_GRAPH = '1';
    try {
      const lines = runWikiGraph(tempDir, { op: 'neighbors', node: 'auth.md' }).split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('evidence: "Ana contributed to the project."');
      // The contradiction carries no from or to, so withdrawing the edge's claim leaves no edge behind.
      runClaimWrite(tempDir, { action: 'withdraw', requestId: 'graph-contradict-2', id, expectedRevision: 1, reason: 'wrong' });
      expect(runWikiGraph(tempDir, { op: 'neighbors', node: 'auth.md' })).toBe('no relations');
    } finally {
      if (previousGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
      else process.env.OMC_WIKI_GRAPH = previousGraph;
    }
  });
});
