/**
 * Tests for the claim checks of wiki_lint and the lint report (OMC_WIKI_CLAIMS=1):
 * claim-contradiction, claim-health, privacy-review, and writeReports.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { runClaimWrite, type ClaimWriteInput, type ClaimWriteOutcome } from '../claims.js';
import { attachEvidence, reconcileEvidence } from '../wiki-evidence.js';
import { lintWiki } from '../lint.js';
import { writeLintReport } from '../lint-report.js';
import { writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

const T0 = '2026-01-10T09:00:00.000Z';

function firstId(outcome: ClaimWriteOutcome): string {
  return outcome.status === 'reused' ? outcome.id : outcome.receipt.claimIds[0];
}

describe('wiki claim lint (OMC_WIKI_CLAIMS=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousClaims: string | undefined;
  let requestSeq = 0;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-claim-lint-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousClaims = process.env.OMC_WIKI_CLAIMS;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_CLAIMS = '1';
    seedPage('auth.md', 'Auth');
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

  function evidenceId(privacyTier: 'public' | 'internal' | 'private' = 'internal'): string {
    return attachEvidence(tempDir, {
      kind: 'file',
      path: 'docs/a.md',
      lines: { from: 3, to: 5 },
      quote: 'three',
      privacyTier,
    }).id;
  }

  function addInput(overrides: Partial<ClaimWriteInput> = {}): ClaimWriteInput {
    requestSeq += 1;
    return {
      action: 'add',
      requestId: `lint-req-${requestSeq}`,
      subject: 'auth.md',
      text: 'The login limit is 100 requests per minute.',
      claimKind: 'fact',
      assertionOrigin: 'source',
      evidence: [evidenceId()],
      ...overrides,
    };
  }

  it('reports claim-health when the evidence file changed since the claim was added', () => {
    const outcome = runClaimWrite(tempDir, addInput());
    expect(outcome.status).toBe('written');

    const healthy = lintWiki(tempDir).issues.filter(issue => issue.type === 'claim-health');
    expect(healthy).toEqual([]);

    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'one\ntwo\nTHREE\nfour\nfive\n');
    const dryRun = reconcileEvidence(tempDir, true);
    expect(dryRun.map(entry => entry.state)).toEqual(['drift']);

    const issues = lintWiki(tempDir).issues.filter(issue => issue.type === 'claim-health');
    expect(issues).toHaveLength(1);
    expect(issues[0].page).toBe('auth.md');
    expect(issues[0].message).toContain('drifted');
  });

  it('reports one claim-contradiction for a contradicts annotation, and none after a correction', () => {
    const first = runClaimWrite(tempDir, addInput({ text: 'The limit is 100 req/min.' }));
    runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: 'lint-contradict-1',
      id: firstId(first),
      relation: 'contradicts',
      text: 'The limit is 500 req/min.',
      assertionOrigin: 'agent_inference',
      evidence: [evidenceId()],
    });

    const report = lintWiki(tempDir);
    const contradictions = report.issues.filter(issue => issue.type === 'claim-contradiction');
    expect(contradictions).toHaveLength(1);
    expect(report.stats.claimContradictionCount).toBe(1);
    expect(report.stats.contradictionCount).toBe(0);

    runClaimWrite(tempDir, {
      action: 'correct',
      requestId: 'lint-correct-1',
      id: firstId(first),
      text: 'The limit is 500 req/min.',
      expectedRevision: 1,
      reason: 'corrected number',
    });
    const after = lintWiki(tempDir);
    expect(after.issues.filter(issue => issue.type === 'claim-contradiction')).toEqual([]);
    expect(after.stats.claimContradictionCount).toBe(0);
  });

  it('does not report a pair that a reaffirms annotation links', () => {
    const first = runClaimWrite(tempDir, addInput({ text: 'The limit is 100 req/min.' }));
    runClaimWrite(tempDir, {
      action: 'annotate',
      requestId: 'lint-reaffirm-1',
      id: firstId(first),
      relation: 'reaffirms',
      assertionOrigin: 'source',
      evidence: [evidenceId()],
    });
    expect(lintWiki(tempDir).stats.claimContradictionCount).toBe(0);
  });

  it('does not report two unrelated claims about one page', () => {
    runClaimWrite(tempDir, addInput({ text: 'The login limit is 100 requests per minute.' }));
    runClaimWrite(tempDir, addInput({ text: 'The session limit is 30 minutes.' }));
    expect(lintWiki(tempDir).stats.claimContradictionCount).toBe(0);
  });

  it('reports claim-health when the subject page of a claim is gone', () => {
    runClaimWrite(tempDir, addInput());
    fs.rmSync(path.join(tempDir, '.omc', 'wiki', 'auth.md'));
    const issues = lintWiki(tempDir).issues.filter(issue => issue.type === 'claim-health');
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('subject page auth.md not found');
  });

  it('reports privacy-review when private evidence backs a claim that is recalled', () => {
    runClaimWrite(tempDir, addInput({
      evidence: [evidenceId('private')],
      recallSummary: 'Login limit',
    }));
    const issues = lintWiki(tempDir).issues.filter(issue => issue.type === 'privacy-review');
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('warning');
  });

  it('reports no claim issues while OMC_WIKI_CLAIMS is off', () => {
    runClaimWrite(tempDir, addInput({ text: 'The limit is 100 req/min.' }));
    runClaimWrite(tempDir, addInput({ text: 'The limit is 500 req/min.' }));
    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'changed\n');
    delete process.env.OMC_WIKI_CLAIMS;
    const report = lintWiki(tempDir);
    expect(report.issues.filter(issue => issue.type.startsWith('claim-') || issue.type === 'privacy-review')).toEqual([]);
    expect(report.stats.claimContradictionCount).toBe(0);
  });

  it('writes the lint report under reports/ and returns its path', () => {
    const report = lintWiki(tempDir);
    const written = writeLintReport(tempDir, report);
    expect(written).toBe(path.join(tempDir, '.omc', 'wiki', 'reports', 'lint.md'));
    expect(fs.readFileSync(written, 'utf-8')).toContain('Wiki Lint Report');
  });
});
