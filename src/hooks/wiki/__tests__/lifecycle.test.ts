/**
 * Tests for wiki lifecycle operations (OMC_WIKI_HISTORY=1): correct, withdraw, supersede, merge, undo.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { runWikiLifecycle } from '../lifecycle.js';
import { listClaims, readClaim, runClaimWrite, writeClaimUnsafe } from '../claims.js';
import { attachEvidence } from '../evidence.js';
import { searchClaims } from '../claims-query.js';
import { queryWiki } from '../query.js';
import { listPages, readIndex, readPage, writePage } from '../storage.js';
import { readHistoryRows, sha256Hex } from '../history.js';
import { ingestKnowledge } from '../ingest.js';
import { listPageVersions } from '../past-time.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

const T0 = '2026-01-10T09:00:00.000Z';

describe('wiki lifecycle operations (OMC_WIKI_HISTORY=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-lifecycle-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_HISTORY = '1';
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
    else process.env.OMC_WIKI_HISTORY = previousHistory;
  });

  const wikiPath = (filename: string) => path.join(tempDir, '.omc', 'wiki', filename);

  function seed(filename: string, title: string, content: string, extra: Record<string, unknown> = {}): void {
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
        ...extra,
      },
      content: `\n# ${title}\n\n${content}\n`,
    });
  }

  it('corrects a page once per request id: a second call returns the same receipt and adds no page', () => {
    seed('auth.md', 'Auth', 'old text');
    const input = {
      action: 'correct' as const,
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-1',
      reason: 'fixed the flow',
    };

    const first = runWikiLifecycle(tempDir, input);
    const again = runWikiLifecycle(tempDir, input);

    expect(again).toEqual(first);
    expect(listPages(tempDir).sort()).toEqual(['auth-v2.md', 'auth.md']);
    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.supersedes).toEqual(['auth.md']);
  });

  it('refuses an expected revision that is not the current one, and changes nothing', () => {
    seed('auth.md', 'Auth', 'old text');
    seed('auth.md', 'Auth', 'newer text');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-1',
      reason: 'stale view',
    })).toThrow(/revision_mismatch/);

    const page = readPage(tempDir, 'auth.md');
    expect(page?.frontmatter.revision).toBe(2);
    expect(page?.frontmatter.lifecycle).toBeUndefined();
  });

  it('keeps superseded and withdrawn pages out of query and index unless asked for', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-2',
      reason: 'fixed the flow',
    });

    expect(queryWiki(tempDir, 'text').map(match => match.page.filename)).toEqual(['auth-v2.md']);
    expect(queryWiki(tempDir, 'text', { includeInactive: true }).map(match => match.page.filename).sort())
      .toEqual(['auth-v2.md', 'auth.md']);
    expect(readIndex(tempDir)).not.toContain('(auth.md)');
    expect(readIndex(tempDir)).toContain('(auth-v2.md)');
  });

  it('withdraws a page without removing it and records the reason', () => {
    seed('auth.md', 'Auth', 'old text');

    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-2',
      reason: 'wrong source',
    });

    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({
      lifecycle: 'withdrawn',
      lifecycle_reason: 'wrong source',
    });
  });

  it('lets one page supersede up to 25 others and refuses more', () => {
    seed('current.md', 'Current', 'current text');
    seed('older.md', 'Older', 'older text');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces: Array.from({ length: 26 }, (_, i) => `old-${i}.md`),
      expectedRevision: 1,
      requestId: 'req-supersede-big',
      reason: 'too many',
    })).toThrow(/at most 25/);

    runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces: ['older.md'],
      expectedRevision: 1,
      requestId: 'req-supersede-1',
      reason: 'replaced',
    });
    expect(readPage(tempDir, 'older.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'current.md' });
    expect(readPage(tempDir, 'current.md')?.frontmatter.supersedes).toEqual(['older.md']);
  });

  it('keeps find-person on a claim about a merged person, and undo gives the claim back its page', () => {
    const previousClaims = process.env.OMC_WIKI_CLAIMS;
    process.env.OMC_WIKI_CLAIMS = '1';
    try {
      const person = (filename: string) => writePage(tempDir, {
        filename,
        frontmatter: {
          title: filename,
          tags: ['person'],
          created: T0,
          updated: T0,
          sources: [],
          links: [],
          category: 'reference',
          confidence: 'medium',
          schemaVersion: WIKI_SCHEMA_VERSION,
        },
        content: `\n# ${filename}\n\nbody\n`,
      });
      person('alice.md');
      person('alice-dup.md');
      fs.mkdirSync(path.join(tempDir, 'docs'));
      fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), ['one', 'two', 'three', 'four', 'five'].join('\n') + '\n');
      const evidence = attachEvidence(tempDir, {
        kind: 'file',
        path: 'docs/a.md',
        lines: { from: 3, to: 5 },
        quote: 'three',
        privacyTier: 'internal',
      }).id;
      runClaimWrite(tempDir, {
        action: 'add',
        requestId: 'req-claim-alice',
        subject: 'alice-dup.md',
        text: 'Alice moved to Berlin.',
        claimKind: 'fact',
        assertionOrigin: 'source',
        evidence: [evidence],
        attribution: 'Alice',
      });
      const personSubjects = () => searchClaims(tempDir, 'Alice', 'find-person').claims.map(hit => hit.subject);
      expect(personSubjects()).toEqual(['alice-dup.md']);

      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'alice.md',
        other: 'alice-dup.md',
        requestId: 'req-merge-person',
        reason: 'same person',
      });
      expect(personSubjects()).toEqual(['alice.md']);

      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-person',
        requestId: 'req-undo-person',
        reason: 'merged by mistake',
      });
      expect(personSubjects()).toEqual(['alice-dup.md']);
    } finally {
      if (previousClaims === undefined) delete process.env.OMC_WIKI_CLAIMS;
      else process.env.OMC_WIKI_CLAIMS = previousClaims;
    }
  });

  it('merges a duplicate into the surviving page and undo restores both pages byte for byte', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at [[Southeast University]].', {
      links: ['southeast-university.md'],
    });
    const seuBefore = sha256Hex(fs.readFileSync(wikiPath('seu.md')));
    const otherBefore = sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')));
    const anaBefore = sha256Hex(fs.readFileSync(wikiPath('ana.md')));

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      expectedRevision: 1,
      requestId: 'req-merge-1',
      reason: 'same university',
    });

    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'archive', 'southeast-university.md'))).toBe(true);
    expect(readPage(tempDir, 'seu.md')?.frontmatter.merged_from).toEqual(['southeast-university.md']);
    expect(readPage(tempDir, 'ana.md')?.content).toContain('[[seu]]');
    expect(readPage(tempDir, 'ana.md')?.frontmatter.links).toEqual(['seu.md']);

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-1',
      requestId: 'req-undo-1',
      reason: 'merged by mistake',
    });

    expect(sha256Hex(fs.readFileSync(wikiPath('seu.md')))).toBe(seuBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')))).toBe(otherBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('ana.md')))).toBe(anaBefore);
    const archive = path.join(tempDir, '.omc', 'wiki', 'archive');
    expect(fs.existsSync(archive) ? fs.readdirSync(archive).filter(name => name.endsWith('.md')) : []).toEqual([]);
  });

  /** Runs with the claims switch on, as the find-person test does. */
  function withClaims(run: () => void): void {
    const previous = process.env.OMC_WIKI_CLAIMS;
    process.env.OMC_WIKI_CLAIMS = '1';
    try {
      run();
    } finally {
      if (previous === undefined) delete process.env.OMC_WIKI_CLAIMS;
      else process.env.OMC_WIKI_CLAIMS = previous;
    }
  }

  const idOfText = (text: string): string => listClaims(tempDir).find(claim => claim.text === text)?.frontmatter.id ?? '';

  /** Two pages about one university, a relation claim with the merged page as to, and one with it as subject. */
  function seedMergeRelations(): { toId: string; fromId: string } {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at Southeast University.');
    fs.mkdirSync(path.join(tempDir, 'docs'));
    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'one\ntwo\nthree\n');
    const evidence = attachEvidence(tempDir, {
      kind: 'file',
      path: 'docs/a.md',
      lines: { from: 1, to: 3 },
      quote: 'one',
      privacyTier: 'internal',
    }).id;
    runClaimWrite(tempDir, {
      action: 'add',
      requestId: 'req-claim-to',
      subject: 'ana.md',
      text: 'Ana studies at Southeast University.',
      claimKind: 'relation',
      assertionOrigin: 'source',
      evidence: [evidence],
      to: 'southeast-university.md',
      relationType: 'STUDIES_AT',
    });
    runClaimWrite(tempDir, {
      action: 'add',
      requestId: 'req-claim-from',
      subject: 'southeast-university.md',
      text: 'Southeast University is in Poznan.',
      claimKind: 'relation',
      assertionOrigin: 'source',
      evidence: [evidence],
      to: 'ana.md',
      relationType: 'LOCATED_IN',
    });
    return {
      toId: idOfText('Ana studies at Southeast University.'),
      fromId: idOfText('Southeast University is in Poznan.'),
    };
  }

  it('merge moves the relation claims that name the merged page as from or to, and undo gives them back after a withdrawal', () => withClaims(() => {
    const { toId, fromId } = seedMergeRelations();
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-links',
      reason: 'same university',
    });
    expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ subject: 'ana.md', to: 'seu.md' });
    expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'seu.md', from: 'seu.md', to: 'ana.md' });

    runClaimWrite(tempDir, { action: 'withdraw', requestId: 'req-withdraw-to', id: toId, expectedRevision: 1, reason: 'no longer true' });
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-links',
      requestId: 'req-undo-links',
      reason: 'merged by mistake',
    });

    expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ lifecycle: 'withdrawn', subject: 'ana.md', to: 'southeast-university.md' });
    expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'southeast-university.md', from: 'southeast-university.md', to: 'ana.md' });
  }));

  it('undo of a merge after a correction gives back the moved claim and the claim that replaced it', () => withClaims(() => {
    const { toId } = seedMergeRelations();
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-corrected',
      reason: 'same university',
    });
    runClaimWrite(tempDir, {
      action: 'correct',
      requestId: 'req-correct-moved',
      id: toId,
      text: 'Ana studies at Southeast University in Poznan.',
      expectedRevision: 1,
      reason: 'more precise',
    });
    const replacementId = idOfText('Ana studies at Southeast University in Poznan.');
    expect(readClaim(tempDir, replacementId)?.frontmatter).toMatchObject({ lifecycle: 'active', subject: 'ana.md', to: 'seu.md', supersedes: [toId] });

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-corrected',
      requestId: 'req-undo-corrected',
      reason: 'merged by mistake',
    });

    expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ lifecycle: 'superseded', subject: 'ana.md', to: 'southeast-university.md' });
    expect(readClaim(tempDir, replacementId)?.frontmatter).toMatchObject({ lifecycle: 'active', subject: 'ana.md', to: 'southeast-university.md' });
  }));

  it('undo of a merge keeps the link of a replacement made before the merge', () => withClaims(() => {
    const { toId } = seedMergeRelations();
    runClaimWrite(tempDir, {
      action: 'correct',
      requestId: 'req-correct-before-merge',
      id: toId,
      text: 'Ana studies at Southeast University in Poznan.',
      to: 'seu.md',
      expectedRevision: 1,
      reason: 'the survivor is the right page',
    });
    const replacementId = idOfText('Ana studies at Southeast University in Poznan.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-after-correct',
      reason: 'same university',
    });
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-after-correct',
      requestId: 'req-undo-after-correct',
      reason: 'merged by mistake',
    });

    expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ lifecycle: 'superseded', subject: 'ana.md', to: 'southeast-university.md' });
    expect(readClaim(tempDir, replacementId)?.frontmatter).toMatchObject({ lifecycle: 'active', subject: 'ana.md', to: 'seu.md' });
  }));

  it('refuses an undo of a merge when a moved link was changed to another page, and changes nothing', () => withClaims(() => {
    const { toId, fromId } = seedMergeRelations();
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-relinked',
      reason: 'same university',
    });
    const moved = readClaim(tempDir, toId);
    if (moved === null) throw new Error('the moved claim is missing');
    writeClaimUnsafe(tempDir, { frontmatter: { ...moved.frontmatter, to: 'ana.md' }, text: moved.text });

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-relinked',
      requestId: 'req-undo-relinked',
      reason: 'undo the merge',
    })).toThrow(/to of claim .* changed since req-merge-relinked; undo refused/);
    expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ subject: 'ana.md', to: 'ana.md' });
    expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'seu.md', from: 'seu.md' });
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
  }));

  it('refuses an undo of a correction when the new page changed, and changes nothing before the refusal', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-undo',
      reason: 'fixed the flow',
    });
    seed('auth-v2.md', 'Auth v2', 'edited after the correction');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-correct-undo',
      requestId: 'req-undo-refused',
      reason: 'undo the correction',
    })).toThrow(/auth-v2\.md changed since req-correct-undo; undo refused/);

    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(readPage(tempDir, 'auth-v2.md')?.content).toContain('edited after the correction');
    const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-correct-undo.json'), 'utf-8'));
    expect(receipt.undoneBy).toBeUndefined();
  });

  it('refuses a merge whose archive target is taken, before any page changes', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at [[Southeast University]].', { links: ['southeast-university.md'] });
    fs.mkdirSync(wikiPath('archive'), { recursive: true });
    fs.writeFileSync(wikiPath('archive/southeast-university.md'), 'an older archived page');
    const seuBefore = sha256Hex(fs.readFileSync(wikiPath('seu.md')));
    const anaBefore = sha256Hex(fs.readFileSync(wikiPath('ana.md')));

    expect(() => runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-occupied',
      reason: 'same university',
    })).toThrow(/archive already holds southeast-university\.md/);

    expect(sha256Hex(fs.readFileSync(wikiPath('seu.md')))).toBe(seuBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('ana.md')))).toBe(anaBefore);
    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(true);
  });

  it('refuses an undo target that is not a request id, before it reads any file', () => {
    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: '../../outside',
      requestId: 'req-undo-bad-target',
      reason: 'bad target',
    })).toThrow(/target: use 1 to 128/);
  });

  it('undo of a withdrawal restores the page byte for byte', () => {
    seed('auth.md', 'Auth', 'old text');
    const before = sha256Hex(fs.readFileSync(wikiPath('auth.md')));
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-undo',
      reason: 'wrong source',
    });

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-withdraw-undo',
      requestId: 'req-undo-withdraw',
      reason: 'withdrawn by mistake',
    });

    expect(sha256Hex(fs.readFileSync(wikiPath('auth.md')))).toBe(before);
  });

  it('undo of a correction restores the original page and removes the replacement', () => {
    seed('auth.md', 'Auth', 'old text');
    const before = sha256Hex(fs.readFileSync(wikiPath('auth.md')));
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-undo-ok',
      reason: 'fixed the flow',
    });

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-correct-undo-ok',
      requestId: 'req-undo-correct-ok',
      reason: 'not needed',
    });

    expect(sha256Hex(fs.readFileSync(wikiPath('auth.md')))).toBe(before);
    expect(listPages(tempDir)).toEqual(['auth.md']);
  });

  it('accepts a supersede of exactly 25 pages', () => {
    seed('current.md', 'Current', 'current text');
    const replaces = Array.from({ length: 25 }, (_, i) => {
      seed(`old-${i}.md`, `Old ${i}`, 'old text');
      return `old-${i}.md`;
    });

    runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces,
      expectedRevision: 1,
      requestId: 'req-supersede-25',
      reason: 'exactly the limit',
    });

    expect(readPage(tempDir, 'current.md')?.frontmatter.supersedes).toHaveLength(25);
  });

  it('refuses an undo of a merge when the survivor changed, and leaves the archived page archived', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-edited',
      reason: 'same university',
    });
    seed('seu.md', 'seu', 'edited after the merge');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-edited',
      requestId: 'req-undo-edited',
      reason: 'undo the merge',
    })).toThrow(/seu\.md changed since req-merge-edited; undo refused/);

    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(false);
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
    const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-edited.json'), 'utf-8'));
    expect(receipt.undoneBy).toBeUndefined();
  });

  it('continues the version numbers of a name reused after its page was archived', () => {
    seed('b.md', 'B', 'first');
    seed('b.md', 'B', 'second');
    seed('b.md', 'B', 'third');
    fs.mkdirSync(wikiPath('archive'), { recursive: true });
    fs.renameSync(wikiPath('b.md'), wikiPath('archive/b.md'));
    seed('b.md', 'B', 'reborn');
    seed('b.md', 'B', 'reborn again');

    expect(readHistoryRows(path.join(tempDir, '.omc', 'wiki'), 'b.md').map(row => row.revision)).toEqual([1, 2, 3]);
  });

  it('keeps a lifecycle line it cannot read as a raw line on the next write', () => {
    seed('draft.md', 'Draft', 'body', { lifecycle: 'draft' });
    expect(fs.readFileSync(wikiPath('draft.md'), 'utf-8')).toContain('lifecycle: draft');

    writePage(tempDir, readPage(tempDir, 'draft.md')!);

    expect(fs.readFileSync(wikiPath('draft.md'), 'utf-8')).toContain('lifecycle: draft');
  });

  it('serves a page that a hand-written lifecycle line marks withdrawn while the switch is off', () => {
    seed('auth.md', 'Auth', 'old text', { lifecycle: 'withdrawn' });
    delete process.env.OMC_WIKI_HISTORY;

    expect(queryWiki(tempDir, 'text').map(match => match.page.filename)).toEqual(['auth.md']);
  });

  it('refuses ingest into a page that is not active, and changes nothing', () => {
    seed('auth.md', 'Auth', 'old text', { lifecycle: 'withdrawn' });
    const before = sha256Hex(fs.readFileSync(wikiPath('auth.md')));

    expect(() => ingestKnowledge(tempDir, {
      title: 'Auth',
      content: 'new knowledge',
      tags: ['memory'],
      category: 'reference',
    })).toThrow(/not active/);

    expect(sha256Hex(fs.readFileSync(wikiPath('auth.md')))).toBe(before);
  });

  it('keeps the version that was current when merge archived a page, in its history', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'first text');
    seed('southeast-university.md', 'Southeast University', 'second text');

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-history',
      reason: 'same university',
    });
    expect(listPageVersions(tempDir, 'southeast-university.md').map(version => version.revision)).toEqual([1, 2]);

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-history',
      requestId: 'req-undo-history',
      reason: 'merged by mistake',
    });
    expect(listPageVersions(tempDir, 'southeast-university.md').map(version => version.revision)).toEqual([1, 2]);
    expect(readHistoryRows(path.join(tempDir, '.omc', 'wiki'), 'southeast-university.md').map(row => row.revision)).toEqual([1]);
  });

  it('includes a withdrawn page in a query at a world time when inactive pages are asked for', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-asof',
      reason: 'wrong source',
    });

    expect(queryWiki(tempDir, 'text', { includeInactive: true, asOf: new Date().toISOString() }).map(match => match.page.filename))
      .toEqual(['auth.md']);
  });

  it('refuses an undo whose restored text is blacklisted before any page is restored', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      expectedRevision: 1,
      requestId: 'req-merge-blk',
      reason: 'same university',
    });
    fs.mkdirSync(path.join(tempDir, '.omc', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
      id: 'bl-undo0001', pattern: 'The same university', kind: 'substring', reason: 'test', createdAt: new Date().toISOString(),
    }]));
    const previous = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
    try {
      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-blk',
        requestId: 'req-undo-blk',
        reason: 'merged by mistake',
      })).toThrow(/BLACKLISTED:bl-undo0001/);
    } finally {
      if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
      else process.env.OMC_MEMORY_GUARD = previous;
    }
    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'archive', 'southeast-university.md'))).toBe(true);
  });

  it('refuses to run with the switch off', () => {
    seed('auth.md', 'Auth', 'old text');
    delete process.env.OMC_WIKI_HISTORY;

    expect(() => runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-off',
      reason: 'switch off',
    })).toThrow(/OMC_WIKI_HISTORY=1/);
  });
});
