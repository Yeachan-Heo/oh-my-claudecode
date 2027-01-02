/**
 * Tests for wiki claims (OMC_WIKI_CLAIMS=1): the record format, writes with receipts,
 * the ontology check and the relation check against SCHEMA.md.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  claimsEnabled,
  listClaims,
  listLiveClaims,
  parseClaim,
  readClaim,
  runClaimWrite,
  serializeClaim,
  type ClaimWriteInput,
  type ClaimWriteOutcome,
} from '../claims.js';
import { attachEvidence } from '../wiki-evidence.js';
import { searchClaims } from '../claims-query.js';
import { ontologyFingerprint, readOntology } from '../ontology.js';
import { listPages, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

const T0 = '2026-01-10T09:00:00.000Z';

function claimIds(outcome: ClaimWriteOutcome): string[] {
  return outcome.status === 'reused' ? [outcome.id] : outcome.receipt.claimIds;
}

describe('wiki claims (OMC_WIKI_CLAIMS=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousClaims: string | undefined;
  let requestSeq = 0;

  const rid = (): string => `req-${++requestSeq}`;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-claims-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousClaims = process.env.OMC_WIKI_CLAIMS;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_CLAIMS = '1';
    seedPage('auth.md', 'Auth');
    seedPage('other.md', 'Other');
    fs.mkdirSync(path.join(tempDir, 'docs'));
    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), ['one', 'two', 'three', 'four', 'five'].join('\n') + '\n');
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

  function seedPage(filename: string, title: string): void {
    writePage(tempDir, {
      filename,
      frontmatter: {
        title,
        tags: ['memory'],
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

  function evidenceId(): string {
    return attachEvidence(tempDir, {
      kind: 'file',
      path: 'docs/a.md',
      lines: { from: 3, to: 5 },
      quote: 'three',
      privacyTier: 'internal',
    }).id;
  }

  function addInput(overrides: Partial<ClaimWriteInput> = {}): ClaimWriteInput {
    return {
      action: 'add',
      requestId: rid(),
      subject: 'auth.md',
      text: 'The login limit is 100 requests per minute.',
      claimKind: 'fact',
      assertionOrigin: 'source',
      evidence: [evidenceId()],
      ...overrides,
    };
  }

  it('reads back the record it writes, field by field', () => {
    const text = 'Sessions expire after 30 minutes.';
    const raw = serializeClaim({
      frontmatter: {
        format: 1,
        id: 'claim-1',
        revision: 2,
        lifecycle: 'active',
        subject: 'auth.md',
        claim_kind: 'constraint',
        assertion_origin: 'source',
        attribution: 'docs/a.md',
        confidence: 'high',
        occurred_at: '2026-12-01T10:00:00.000Z',
        expires_at: '2027-01-01T00:00:00.000Z',
        evidence: ['ev-1', 'ev-2'],
        supersedes: ['claim-0'],
        recall_summary: 'Session length',
        recall_triggers: ['session', 'expire'],
        recall_importance: 3,
        recall_projects: ['omc'],
        recorded_at: T0,
        updated_at: T0,
      },
      text,
    });
    const parsed = parseClaim(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.text).toBe(text);
    expect(parsed?.frontmatter).toMatchObject({
      id: 'claim-1',
      revision: 2,
      claim_kind: 'constraint',
      evidence: ['ev-1', 'ev-2'],
      supersedes: ['claim-0'],
      recall_triggers: ['session', 'expire'],
      recall_importance: 3,
    });
  });

  it('refuses a record with an unknown lifecycle value', () => {
    const raw = '---\nformat: 1\nid: "claim-x"\nrevision: 1\nlifecycle: archived\nsubject: "auth.md"\nclaim_kind: "fact"\nassertion_origin: "source"\nevidence: ["ev-1"]\nrecorded_at: "2026-01-10T09:00:00.000Z"\nupdated_at: "2026-01-10T09:00:00.000Z"\n---\nText\n';
    expect(parseClaim(raw)).toBeNull();
  });

  it('is off unless OMC_WIKI_CLAIMS=1', () => {
    expect(claimsEnabled()).toBe(true);
    delete process.env.OMC_WIKI_CLAIMS;
    expect(claimsEnabled()).toBe(false);
  });

  it('writes the claim under claims/ and keeps it out of the page list', () => {
    const outcome = runClaimWrite(tempDir, addInput());
    expect(outcome.status).toBe('written');
    const [id] = claimIds(outcome);
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'claims', `${id}.md`))).toBe(true);
    expect(listPages(tempDir)).toEqual(['auth.md', 'other.md']);
    expect(readClaim(tempDir, id)?.frontmatter).toMatchObject({ lifecycle: 'active', revision: 1, subject: 'auth.md' });
    expect(listClaims(tempDir).map(claim => claim.frontmatter.id)).toEqual([id]);
  });

  it('refuses an add without evidence', () => {
    expect(() => runClaimWrite(tempDir, addInput({ evidence: [] }))).toThrow(/evidence_required/);
    expect(listClaims(tempDir)).toEqual([]);
  });

  it('refuses evidence ids that were never attached', () => {
    expect(() => runClaimWrite(tempDir, addInput({ evidence: ['ev-missing'] }))).toThrow(/evidence_not_found/);
  });

  it('refuses a subject that is not a wiki page', () => {
    expect(() => runClaimWrite(tempDir, addInput({ subject: 'nowhere.md' }))).toThrow(/subject_not_found/);
  });

  it('returns the existing claim instead of a duplicate with the same text', () => {
    const first = runClaimWrite(tempDir, addInput());
    const [id] = claimIds(first);
    const second = runClaimWrite(tempDir, addInput({ text: 'The  login limit is 100 requests per minute!' }));
    expect(second).toEqual({ status: 'reused', id });
    expect(listClaims(tempDir)).toHaveLength(1);
  });

  it('replays a repeated request id with the same receipt and refuses another request under that id', () => {
    const input = addInput({ requestId: 'req-replay' });
    const first = runClaimWrite(tempDir, input);
    const again = runClaimWrite(tempDir, input);
    expect(again.status).toBe('replayed');
    expect(claimIds(again)).toEqual(claimIds(first));
    expect(listClaims(tempDir)).toHaveLength(1);
    expect(() => runClaimWrite(tempDir, addInput({ requestId: 'req-replay', text: 'A different claim.' })))
      .toThrow(/already used for a different request/);
  });

  it('refuses a claim_kind that the ontology does not list, and checks the fingerprint', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'ontology.json'),
      JSON.stringify({ claim_kinds: ['incident'] }),
    );
    const fingerprint = ontologyFingerprint(tempDir);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(() => runClaimWrite(tempDir, addInput({
      claimKind: 'incident',
      expectedOntologyFingerprint: 'stale-fingerprint',
    }))).toThrow(/ontology_fingerprint_mismatch/);
    expect(() => runClaimWrite(tempDir, addInput({ claimKind: 'incident' })))
      .toThrow(/ontology_fingerprint_required/);
    // 'rumour' is in neither the built-in dictionary nor ontology.json: the kind check refuses it.
    expect(() => runClaimWrite(tempDir, addInput({
      claimKind: 'rumour',
      expectedOntologyFingerprint: fingerprint ?? '',
    }))).toThrow(/claim_kind_unknown/);
    const outcome = runClaimWrite(tempDir, addInput({
      claimKind: 'incident',
      expectedOntologyFingerprint: fingerprint ?? '',
    }));
    expect(outcome.status).toBe('written');
  });

  it('refuses a relation whose type is not in the SCHEMA.md table', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'),
      '# Schema\n\n## Relations\n\n| Relation | From | To | Notes |\n| --- | --- | --- | --- |\n| CONTRIBUTED_TO | person | project | |\n',
    );
    const owns = addInput({
      claimKind: 'relation',
      text: 'Auth owns Other.',
      to: 'other.md',
      relationType: 'OWNS',
    });
    expect(() => runClaimWrite(tempDir, owns)).toThrow(/relation_type_not_in_schema/);
    const contributed = runClaimWrite(tempDir, { ...owns, requestId: rid(), relationType: 'CONTRIBUTED_TO' });
    expect(contributed.status).toBe('written');
    expect(readClaim(tempDir, claimIds(contributed)[0])?.frontmatter).toMatchObject({
      claim_kind: 'relation',
      from: 'auth.md',
      to: 'other.md',
      relation_type: 'CONTRIBUTED_TO',
    });
  });

  it('reads RELATED_TO in relation_types as nothing, keeps OWNS and writes claims under it', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'ontology.json'),
      JSON.stringify({ relation_types: ['RELATED_TO', 'OWNS'] }),
    );
    expect(readOntology(tempDir)?.ontology.relation_types).toEqual(['OWNS']);
    const fingerprint = ontologyFingerprint(tempDir) ?? '';
    const fact = runClaimWrite(tempDir, addInput({ expectedOntologyFingerprint: fingerprint }));
    expect(fact.status).toBe('written');
    const owns = runClaimWrite(tempDir, addInput({
      requestId: rid(),
      claimKind: 'relation',
      text: 'Auth owns Other.',
      to: 'other.md',
      relationType: 'OWNS',
      expectedOntologyFingerprint: fingerprint,
    }));
    expect(owns.status).toBe('written');
    expect(() => runClaimWrite(tempDir, addInput({
      requestId: rid(),
      claimKind: 'relation',
      text: 'Auth relates to Other.',
      to: 'other.md',
      relationType: 'RELATED_TO',
      expectedOntologyFingerprint: fingerprint,
    }))).toThrow(/relation_type_not_in_schema: RELATED_TO/);
  });

  it('names the bad relation_types value when ontology.json refuses it', () => {
    fs.writeFileSync(
      path.join(tempDir, '.omc', 'wiki', 'ontology.json'),
      JSON.stringify({ relation_types: ['OWNS', 'owns'] }),
    );
    expect(() => readOntology(tempDir)).toThrow(/relation_types has a name that is not allowed: "owns"; for example OWNS/);
  });

  it('correct makes the old claim superseded and the new one active', () => {
    const [oldId] = claimIds(runClaimWrite(tempDir, addInput()));
    const outcome = runClaimWrite(tempDir, {
      action: 'correct',
      requestId: rid(),
      id: oldId,
      text: 'The login limit is 500 requests per minute.',
      expectedRevision: 1,
      reason: 'wrong number',
    });
    const [newId] = claimIds(outcome);
    expect(readClaim(tempDir, oldId)?.frontmatter).toMatchObject({
      lifecycle: 'superseded',
      revision: 2,
      superseded_by: [newId],
    });
    expect(readClaim(tempDir, newId)?.frontmatter).toMatchObject({ lifecycle: 'active', supersedes: [oldId] });
  });

  it('refuses a change made against a stale revision', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    expect(() => runClaimWrite(tempDir, {
      action: 'withdraw',
      requestId: rid(),
      id,
      expectedRevision: 7,
      reason: 'stale view',
    })).toThrow(/revision_mismatch/);
  });

  it('withdraw stops the claim from being active', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    runClaimWrite(tempDir, { action: 'withdraw', requestId: rid(), id, expectedRevision: 1, reason: 'no longer true' });
    expect(readClaim(tempDir, id)?.frontmatter).toMatchObject({ lifecycle: 'withdrawn', revision: 2 });
  });

  it('contradicts keeps both claims active; updates replaces the old one', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    const contra = runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: rid(),
      id,
      relation: 'contradicts',
      assertionOrigin: 'source',
      text: 'The login limit is 500 requests per minute.',
      evidence: [evidenceId()],
    });
    const [contraId] = claimIds(contra);
    expect(readClaim(tempDir, id)?.frontmatter.lifecycle).toBe('active');
    expect(readClaim(tempDir, contraId)?.frontmatter).toMatchObject({ lifecycle: 'active', annotates: id, relation: 'contradicts' });

    const updated = runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: rid(),
      id,
      relation: 'updates',
      assertionOrigin: 'source',
      text: 'The login limit is 60 requests per minute.',
      evidence: [evidenceId()],
    });
    const [updatedId] = claimIds(updated);
    expect(readClaim(tempDir, id)?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: [updatedId] });
  });

  it('refuses a correct, a withdraw or an annotate of a claim that is no longer active', () => {
    const [oldId] = claimIds(runClaimWrite(tempDir, addInput()));
    runClaimWrite(tempDir, {
      action: 'correct',
      requestId: rid(),
      id: oldId,
      text: 'The login limit is 500 requests per minute.',
      expectedRevision: 1,
      reason: 'wrong number',
    });
    expect(() => runClaimWrite(tempDir, {
      action: 'correct', requestId: rid(), id: oldId, text: 'Again.', expectedRevision: 2, reason: 'second correct',
    })).toThrow();
    expect(() => runClaimWrite(tempDir, {
      action: 'withdraw', requestId: rid(), id: oldId, expectedRevision: 2, reason: 'withdraw superseded',
    })).toThrow();

    const [id] = claimIds(runClaimWrite(tempDir, addInput({ text: 'The export format is CSV.' })));
    runClaimWrite(tempDir, { action: 'withdraw', requestId: rid(), id, expectedRevision: 1, reason: 'gone' });
    expect(() => runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'contradicts', text: 'JSON.', evidence: [evidenceId()],
    })).toThrow();
  });

  it('a reaffirms annotation adds an active claim that annotates the original', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    const [reaffirmId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'reaffirms', assertionOrigin: 'source', evidence: [evidenceId()],
    }));
    expect(readClaim(tempDir, id)?.frontmatter.lifecycle).toBe('active');
    expect(readClaim(tempDir, reaffirmId)?.frontmatter).toMatchObject({ lifecycle: 'active', annotates: id, relation: 'reaffirms' });
  });

  it('annotate updates on a confirmation stays a confirmation of the same claim, so withdrawing the claim hides it', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    const [reaffirmId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'reaffirms', assertionOrigin: 'source', evidence: [evidenceId()],
    }));
    expect(() => runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id: reaffirmId, relation: 'updates', text: 'The login limit is 400.', assertionOrigin: 'source', evidence: [evidenceId()],
    })).toThrow(/reaffirms keeps the statement/);
    const [updatedId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id: reaffirmId, relation: 'updates', text: 'The login limit is 100 requests per minute.', assertionOrigin: 'source', evidence: [evidenceId()],
    }));
    expect(readClaim(tempDir, updatedId)?.frontmatter).toMatchObject({ lifecycle: 'active', annotates: id, relation: 'reaffirms', supersedes: [reaffirmId] });

    runClaimWrite(tempDir, { action: 'withdraw', requestId: rid(), id, expectedRevision: 1, reason: 'no longer true' });
    expect(listLiveClaims(tempDir).map(claim => claim.frontmatter.id)).toEqual([]);
  });

  it('annotate updates on a contradiction stays a contradiction of the same claim', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    const [contraId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'contradicts', text: 'The login limit is 400.', assertionOrigin: 'agent_inference', evidence: [evidenceId()],
    }));
    const [updatedId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id: contraId, relation: 'updates', text: 'The login limit is 300.', assertionOrigin: 'agent_inference', evidence: [evidenceId()],
    }));
    expect(readClaim(tempDir, updatedId)?.frontmatter).toMatchObject({ lifecycle: 'active', annotates: id, relation: 'contradicts', supersedes: [contraId] });
  });

  it('correct gives an updated relation claim a new target page', () => {
    seedPage('third.md', 'Third');
    const [id] = claimIds(runClaimWrite(tempDir, addInput({ claimKind: 'relation', to: 'other.md', relationType: 'USES', text: 'Auth uses Other.' })));
    const [updatedId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'updates', text: 'Auth uses Other for sessions.', assertionOrigin: 'source', evidence: [evidenceId()],
    }));
    const [fixedId] = claimIds(runClaimWrite(tempDir, {
      action: 'correct', requestId: rid(), id: updatedId, text: 'Auth uses Third for sessions.', expectedRevision: 1, reason: 'wrong target', to: 'third.md',
    }));
    expect(readClaim(tempDir, fixedId)?.frontmatter).toMatchObject({ lifecycle: 'active', to: 'third.md', annotates: id, relation: 'updates' });
  });

  it('a confirmation is not a second hit, and a withdrawn claim does not come back through it', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput({ text: 'The login limit is 100.' })));
    runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'reaffirms', assertionOrigin: 'source', evidence: [evidenceId()],
    });
    expect(searchClaims(tempDir, 'login limit', 'raw-claim').claims.map(hit => hit.matchedClaimId)).toEqual([id]);
    expect(searchClaims(tempDir, 'login limit', 'route-question').subjects).toEqual([{ subject: 'auth.md', hits: 1 }]);

    runClaimWrite(tempDir, { action: 'withdraw', requestId: rid(), id, expectedRevision: 1, reason: 'wrong' });
    expect(searchClaims(tempDir, 'login limit', 'raw-claim').claims).toEqual([]);
    expect(searchClaims(tempDir, 'login limit', 'route-question').subjects).toEqual([]);
  });

  it('a contradiction stays visible after the claim it contradicts is withdrawn', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    const [contraId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: rid(),
      id,
      relation: 'contradicts',
      assertionOrigin: 'source',
      text: 'The login limit is 500 requests per minute.',
      evidence: [evidenceId()],
    }));
    runClaimWrite(tempDir, { action: 'withdraw', requestId: rid(), id, expectedRevision: 1, reason: 'wrong' });
    // listLiveClaims keeps the contradiction (its own lifecycle is active); the withdrawn claim is gone from the hits.
    expect(searchClaims(tempDir, 'login limit', 'raw-claim').claims.map(hit => hit.matchedClaimId)).toEqual([contraId]);
  });

  it('re-adding the statement of an update or of a contradiction reuses that claim, not a second one', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    const [updatedId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: rid(),
      id,
      relation: 'updates',
      assertionOrigin: 'source',
      text: 'The login limit is 60 requests per minute.',
      evidence: [evidenceId()],
    }));
    expect(runClaimWrite(tempDir, addInput({ text: 'The login limit is 60 requests per minute.' })))
      .toEqual({ status: 'reused', id: updatedId });

    const [contraId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: rid(),
      id: updatedId,
      relation: 'contradicts',
      assertionOrigin: 'source',
      text: 'The login limit is 500 requests per minute.',
      evidence: [evidenceId()],
    }));
    expect(runClaimWrite(tempDir, addInput({ text: 'The login limit is 500 requests per minute.' })))
      .toEqual({ status: 'reused', id: contraId });
    expect(searchClaims(tempDir, 'login limit', 'raw-claim').claims.map(hit => hit.matchedClaimId).sort())
      .toEqual([updatedId, contraId].sort());
  });

  it('a correction keeps the link of a confirmation or a contradiction, and refuses a new statement for a confirmation', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    const [reaffirmId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'reaffirms', assertionOrigin: 'source', evidence: [evidenceId()],
    }));
    const [contraId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: rid(),
      id,
      relation: 'contradicts',
      assertionOrigin: 'source',
      text: 'The login limit is 500 requests per minute.',
      evidence: [evidenceId()],
    }));

    expect(() => runClaimWrite(tempDir, {
      action: 'correct', requestId: rid(), id: reaffirmId, text: 'Something else.', expectedRevision: 1, reason: 'new statement',
    })).toThrow(/reaffirms keeps the statement/);
    const [renewedId] = claimIds(runClaimWrite(tempDir, {
      action: 'correct', requestId: rid(), id: reaffirmId, text: 'The login limit is 100 requests per minute.', expectedRevision: 1, reason: 'renewed',
    }));
    expect(readClaim(tempDir, reaffirmId)?.frontmatter.lifecycle).toBe('superseded');
    expect(readClaim(tempDir, renewedId)?.frontmatter)
      .toMatchObject({ lifecycle: 'active', annotates: id, relation: 'reaffirms', supersedes: [reaffirmId] });

    const [fixedContraId] = claimIds(runClaimWrite(tempDir, {
      action: 'correct', requestId: rid(), id: contraId, text: 'The login limit is 400 requests per minute.', expectedRevision: 1, reason: 'typo',
    }));
    expect(readClaim(tempDir, fixedContraId)?.frontmatter)
      .toMatchObject({ lifecycle: 'active', annotates: id, relation: 'contradicts', supersedes: [contraId] });
    expect(() => runClaimWrite(tempDir, {
      action: 'correct', requestId: rid(), id: fixedContraId, text: 'The login limit is 400 requests per minute.', expectedRevision: 1, reason: 'relation', to: 'other.md',
    })).toThrow(/does not change to or relationType/);
  });

  it('an annotation takes no author, confidence or date from the claim it annotates', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput({
      text: 'The login limit is 100.',
      attribution: 'Ana Kowal',
      confidence: 'high',
      occurredAt: '2026-12-01T10:00:00.000Z',
    })));
    const [annotationId] = claimIds(runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: rid(),
      id,
      relation: 'contradicts',
      text: 'The login limit is 500.',
      assertionOrigin: 'agent_inference',
      evidence: [evidenceId()],
    }));
    const fm = readClaim(tempDir, annotationId)?.frontmatter;
    expect(fm).toMatchObject({ annotates: id, relation: 'contradicts', assertion_origin: 'agent_inference' });
    expect(fm?.attribution).toBeUndefined();
    expect(fm?.confidence).toBeUndefined();
    expect(fm?.occurred_at).toBeUndefined();
  });

  it('a reaffirms annotation keeps the statement of its claim, and a contradicts annotation needs its own', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    expect(() => runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'reaffirms', text: 'Something else.', assertionOrigin: 'source', evidence: [evidenceId()],
    })).toThrow(/reaffirms keeps the statement/);
    expect(() => runClaimWrite(tempDir, {
      action: 'annotate', requestId: rid(), id, relation: 'contradicts', assertionOrigin: 'source', evidence: [evidenceId()],
    })).toThrow(/contradicts needs text/);
  });

  it('a correction applies the expiry it is given instead of the old one', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput({ expiresAt: '2026-06-01T00:00:00.000Z' })));
    const [newId] = claimIds(runClaimWrite(tempDir, {
      action: 'correct',
      requestId: rid(),
      id,
      text: 'The login limit is 60 requests per minute.',
      expectedRevision: 1,
      expiresAt: '2027-06-01T00:00:00.000Z',
      reason: 'renewed',
    }));
    expect(readClaim(tempDir, newId)?.frontmatter.expires_at).toBe('2027-06-01T00:00:00.000Z');
  });

  it('statements that differ only in symbols are two claims, and case, spacing and final punctuation are not', () => {
    expect(runClaimWrite(tempDir, addInput({ text: 'x > 5' })).status).toBe('written');
    expect(runClaimWrite(tempDir, addInput({ text: 'x < 5' })).status).toBe('written');
    expect(runClaimWrite(tempDir, addInput({ text: 'Use C++' })).status).toBe('written');
    expect(runClaimWrite(tempDir, addInput({ text: 'Use C#' })).status).toBe('written');
    expect(runClaimWrite(tempDir, addInput({ text: 'use   the cache' })).status).toBe('written');
    expect(runClaimWrite(tempDir, addInput({ text: 'Use the cache.' })).status).toBe('reused');
  });

  it('two relation claims with the same text and another target are two claims', () => {
    const first = runClaimWrite(tempDir, addInput({ claimKind: 'relation', text: 'Auth uses the service.', to: 'other.md', relationType: 'USES' }));
    const second = runClaimWrite(tempDir, addInput({ claimKind: 'relation', text: 'Auth uses the service.', to: 'auth.md', relationType: 'USES' }));
    expect(first.status).toBe('written');
    expect(second.status).toBe('written');
  });

  it('a correction needs the ontology fingerprint while ontology.json exists, a withdraw does not', () => {
    const [id] = claimIds(runClaimWrite(tempDir, addInput()));
    fs.writeFileSync(path.join(tempDir, '.omc', 'wiki', 'ontology.json'), JSON.stringify({ claim_kinds: ['extra'] }));
    expect(() => runClaimWrite(tempDir, {
      action: 'correct', requestId: rid(), id, text: 'The login limit is 60.', expectedRevision: 1, reason: 'number',
    })).toThrow(/ontology_fingerprint_required/);
    expect(() => runClaimWrite(tempDir, { action: 'withdraw', requestId: rid(), id, expectedRevision: 1, reason: 'gone' })).not.toThrow();
  });

  it('refuses a claim whose attribution or recall fields are blacklisted, and writes nothing', () => {
    const blacklist = path.join(tempDir, '.omc', 'memory', 'blacklist.json');
    fs.mkdirSync(path.dirname(blacklist), { recursive: true });
    fs.writeFileSync(blacklist, JSON.stringify([{
      id: 'bl-claim002', pattern: 'api_key=', kind: 'substring', reason: 'secret', createdAt: new Date().toISOString(),
    }]));
    const previous = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
    try {
      expect(() => runClaimWrite(tempDir, addInput({ attribution: 'api_key=abc' }))).toThrow(/BLACKLISTED:bl-claim002/);
      expect(() => runClaimWrite(tempDir, addInput({ recallSummary: 'api_key=abc' }))).toThrow(/BLACKLISTED:bl-claim002/);
      expect(() => runClaimWrite(tempDir, addInput({ recallTriggers: ['api_key=abc'] }))).toThrow(/BLACKLISTED:bl-claim002/);
      expect(listClaims(tempDir)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
      else process.env.OMC_MEMORY_GUARD = previous;
    }
  });

  it('refuses a claim whose text is blacklisted while the guard is on, and writes nothing', () => {
    const blacklist = path.join(tempDir, '.omc', 'memory', 'blacklist.json');
    fs.mkdirSync(path.dirname(blacklist), { recursive: true });
    fs.writeFileSync(blacklist, JSON.stringify([{
      id: 'bl-claim001', pattern: 'api_key=', kind: 'substring', reason: 'secret', createdAt: new Date().toISOString(),
    }]));
    const previous = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
    try {
      expect(() => runClaimWrite(tempDir, addInput({ text: 'The deploy uses api_key=abc.' })))
        .toThrow(/BLACKLISTED:bl-claim001/);
      expect(listClaims(tempDir)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
      else process.env.OMC_MEMORY_GUARD = previous;
    }
  });
});
