/**
 * Off-record write gate of the wiki claim and graph tools. With OMC_MEMORY=1 and an off-record session every write
 * variant is refused and leaves the wiki as it was, while the read and preview variants keep working. Without
 * OMC_MEMORY nothing is refused, even in a session that has an off-record marker.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { listClaims } from '../../hooks/wiki/claims.js';
import { lintWiki } from '../../hooks/wiki/lint.js';
import { queryWiki } from '../../hooks/wiki/query.js';
import { getWikiDir, writePage } from '../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION } from '../../hooks/wiki/types.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import {
  wikiClaimTool,
  wikiClaimsTool,
  wikiEvidenceTool,
  wikiLintReportTool,
  wikiStatusTool,
  wikiTimelineTool,
} from '../wiki-claims-tools.js';
import { wikiGraphTool, wikiMergeTool, wikiRelationAuditTool } from '../wiki-graph-tools.js';
import { wikiAddTool } from '../wiki-tools.js';

const SESSION = 'off-record-wiki-session';
const REFUSED_TEXT = 'omc: on-record';
const EVIDENCE = 'Login is rate limited per account';
const SCHEMA_TEXT = [
  '# Wiki Schema',
  '',
  '## Relations',
  '',
  '| Relation | From (tag) | To (tag) | Notes |',
  '|---|---|---|---|',
  '| CONTRIBUTED_TO | person | service | |',
  '',
].join('\n');

// Every variable the tests set or read; each is saved before a test and restored after it.
const ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'OMC_HOME',
  'OMC_JEV_LOG_DIR',
  'OMC_MEMORY',
  'OMC_OFF_RECORD',
  'OMC_WIKI_CLAIMS',
  'OMC_WIKI_GRAPH',
  'USERPROFILE',
] as const;

type ToolReply = { content: Array<{ text: string }>; isError?: boolean };

interface Fixture {
  root: string;
  claimId: string;
  evidenceId: string;
  relationId: string;
}

interface Case {
  name: string;
  run: (fixture: Fixture) => Promise<ToolReply>;
}

const WRITE_CASES: Case[] = [
  {
    name: 'wiki_claim add',
    run: f => wikiClaimTool.handler({
      action: 'add',
      requestId: 'gate-add',
      subject: 'auth.md',
      text: 'Tokens expire after an hour.',
      claimKind: 'fact',
      assertionOrigin: 'source',
      evidence: [f.evidenceId],
      workingDirectory: f.root,
    }),
  },
  {
    name: 'wiki_claim annotate',
    run: f => wikiClaimTool.handler({
      action: 'annotate',
      requestId: 'gate-annotate',
      id: f.claimId,
      relation: 'reaffirms',
      assertionOrigin: 'source',
      evidence: [f.evidenceId],
      workingDirectory: f.root,
    }),
  },
  {
    name: 'wiki_claim correct',
    run: f => wikiClaimTool.handler({
      action: 'correct',
      requestId: 'gate-correct',
      id: f.claimId,
      text: 'Login is rate limited per account.',
      expectedRevision: 1,
      workingDirectory: f.root,
    }),
  },
  {
    name: 'wiki_claim withdraw',
    run: f => wikiClaimTool.handler({
      action: 'withdraw',
      requestId: 'gate-withdraw',
      id: f.claimId,
      expectedRevision: 1,
      reason: 'test',
      workingDirectory: f.root,
    }),
  },
  {
    name: 'wiki_evidence attach',
    run: f => wikiEvidenceTool.handler({
      action: 'attach',
      kind: 'url',
      ref: 'https://example.com/other',
      workingDirectory: f.root,
    }),
  },
  {
    name: 'wiki_evidence reconcile with dryRun false',
    run: f => wikiEvidenceTool.handler({ action: 'reconcile', dryRun: false, workingDirectory: f.root }),
  },
  {
    name: 'wiki_lint writeReports',
    run: f => wikiLintReportTool.handler({ writeReports: true, workingDirectory: f.root }),
  },
  {
    name: 'wiki_graph export',
    run: f => wikiGraphTool.handler({ op: 'export', format: 'json', workingDirectory: f.root }),
  },
  {
    name: 'wiki_merge apply',
    run: f => wikiMergeTool.handler({ op: 'apply', approved: [], workingDirectory: f.root }),
  },
  {
    name: 'wiki_relation_audit verdicts',
    run: f => wikiRelationAuditTool.handler({
      verdicts: [{ id: f.relationId, correct: true }],
      workingDirectory: f.root,
    }),
  },
];

const READ_CASES: Case[] = [
  {
    name: 'wiki_claim get',
    run: f => wikiClaimTool.handler({ action: 'get', id: f.claimId, workingDirectory: f.root }),
  },
  {
    name: 'wiki_claims search',
    run: f => wikiClaimsTool.handler({ query: 'rate limited', mode: 'raw-claim', workingDirectory: f.root }),
  },
  {
    name: 'wiki_evidence get',
    run: f => wikiEvidenceTool.handler({ action: 'get', id: f.evidenceId, workingDirectory: f.root }),
  },
  {
    name: 'wiki_evidence reconcile preview',
    run: f => wikiEvidenceTool.handler({ action: 'reconcile', workingDirectory: f.root }),
  },
  {
    name: 'wiki_evidence reconcile with dryRun true',
    run: f => wikiEvidenceTool.handler({ action: 'reconcile', dryRun: true, workingDirectory: f.root }),
  },
  {
    name: 'wiki_status',
    run: f => wikiStatusTool.handler({ workingDirectory: f.root }),
  },
  {
    name: 'wiki_timeline',
    run: f => wikiTimelineTool.handler({ field: 'recorded_at', mode: 'last_seen', workingDirectory: f.root }),
  },
  {
    name: 'wiki_lint without writeReports',
    run: f => wikiLintReportTool.handler({ workingDirectory: f.root }),
  },
  {
    name: 'wiki_graph neighbors',
    run: f => wikiGraphTool.handler({ op: 'neighbors', node: 'alice.md', workingDirectory: f.root }),
  },
  {
    name: 'wiki_graph timeline',
    run: f => wikiGraphTool.handler({ op: 'timeline', workingDirectory: f.root }),
  },
  {
    name: 'wiki_merge propose',
    run: f => wikiMergeTool.handler({ op: 'propose', workingDirectory: f.root }),
  },
  {
    name: 'wiki_relation_audit sample',
    run: f => wikiRelationAuditTool.handler({ workingDirectory: f.root }),
  },
];

function textOf(reply: ToolReply): string {
  return reply.content.map(item => item.text).join('\n');
}

function frontmatter(title: string, tags: string[]) {
  return {
    title,
    tags,
    created: '2026-01-01T00:00:00.000Z',
    updated: '2026-01-01T00:00:00.000Z',
    sources: [],
    links: [],
    category: 'reference' as const,
    confidence: 'medium' as const,
    schemaVersion: WIKI_SCHEMA_VERSION,
  };
}

/** Every file under the wiki directory with its text, so that any write shows as a change. */
/** The text of log.md, or an empty string when the wiki has none yet. */
function logOf(root: string): string {
  const path = join(getWikiDir(root), 'log.md');
  return existsSync(path) ? readFileSync(path, 'utf-8') : '';
}

function wikiSnapshot(root: string): string {
  const dir = getWikiDir(root);
  if (!existsSync(dir)) return '';
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(`${relative(dir, full)}\n${readFileSync(full, 'utf-8')}`);
    }
  };
  walk(dir);
  return files.sort().join('\n--\n');
}

/** A page, an evidence record, a claim, and a graph with one relation, written while the session is on record. */
async function buildFixture(root: string): Promise<Fixture> {
  const added = await wikiAddTool.handler({ title: 'Auth', content: 'Login notes.', tags: ['memory'], workingDirectory: root });
  expect(added.isError).toBeUndefined();

  const evidence = await wikiEvidenceTool.handler({
    action: 'attach',
    kind: 'url',
    ref: 'https://example.com/auth',
    workingDirectory: root,
  });
  expect(evidence.isError).toBeUndefined();
  const evidenceId = (JSON.parse(textOf(evidence)) as { id: string }).id;

  const claim = await wikiClaimTool.handler({
    action: 'add',
    requestId: 'fixture-add',
    subject: 'auth.md',
    text: 'Login is rate limited.',
    claimKind: 'fact',
    assertionOrigin: 'source',
    evidence: [evidenceId],
    workingDirectory: root,
  });
  expect(claim.isError).toBeUndefined();
  const claimId = (JSON.parse(textOf(claim)) as { claimIds: string[] }).claimIds[0] ?? '';

  mkdirSync(getWikiDir(root), { recursive: true });
  writeFileSync(join(getWikiDir(root), 'SCHEMA.md'), SCHEMA_TEXT);
  writePage(root, { filename: 'billing.md', frontmatter: frontmatter('Billing', ['service']), content: '\n# Billing\n' });
  writePage(root, {
    filename: 'alice.md',
    frontmatter: {
      ...frontmatter('Alice', ['person']),
      relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/facts.md', evidence: EVIDENCE }],
    },
    content: `\n# Alice\n\n${EVIDENCE}.\n`,
  });

  const sample = await wikiRelationAuditTool.handler({ workingDirectory: root });
  expect(sample.isError).toBeUndefined();
  // The first line is the summary; each sampled relation follows with its id first.
  const [, firstRelation = ''] = textOf(sample).split('\n');
  const relationId = firstRelation.split(' ', 1)[0] ?? '';
  expect(relationId).toMatch(/^[0-9a-f]{12}$/);

  return { root, claimId, evidenceId, relationId };
}

describe('wiki claim and graph tools under the off-record write gate', () => {
  let root: string;
  let home: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-wiki-gate-home-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = join(home, 'omc-home');
    process.env.OMC_JEV_LOG_DIR = join(home, 'jev');
    process.env.CLAUDE_CODE_SESSION_ID = SESSION;
    process.env.OMC_WIKI_CLAIMS = '1';
    process.env.OMC_WIKI_GRAPH = '1';

    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-wiki-gate-tools-')));
    execSync('git init -q', { cwd: root, stdio: 'pipe' });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  describe('with OMC_MEMORY=1 in an off-record session', () => {
    let fixture: Fixture;

    beforeEach(async () => {
      process.env.OMC_MEMORY = '1';
      fixture = await buildFixture(root);
      expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
    });

    it.each(WRITE_CASES)('refuses $name and leaves the wiki as it was', async ({ run }) => {
      const before = wikiSnapshot(fixture.root);

      const reply = await run(fixture);

      expect(reply.isError).toBe(true);
      expect(textOf(reply)).toContain(REFUSED_TEXT);
      expect(wikiSnapshot(fixture.root)).toBe(before);
    });

    it.each(READ_CASES)('still runs $name', async ({ run }) => {
      const reply = await run(fixture);

      expect(reply.isError).toBeUndefined();
      expect(textOf(reply)).not.toContain(REFUSED_TEXT);
    });

    it('queries and lints with the same result as on record, and writes no log entry', () => {
      expect(setOffRecord({ sessionId: SESSION, offRecord: false }, process.env)).toBe(true);
      const onRecordQuery = queryWiki(root, 'rate limited');
      const onRecordLint = lintWiki(root);
      expect(onRecordQuery.length).toBeGreaterThan(0);
      expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
      const logBefore = logOf(root);

      expect(queryWiki(root, 'rate limited')).toEqual(onRecordQuery);
      expect(lintWiki(root)).toEqual(onRecordLint);
      expect(logOf(root)).toBe(logBefore);
    });
  });

  describe('without OMC_MEMORY, in a session that has an off-record marker', () => {
    let fixture: Fixture;

    beforeEach(async () => {
      // The off-record switch alone, as OMC_OFF_RECORD=1: the marker is written and the memory switch stays off.
      process.env.OMC_OFF_RECORD = '1';
      fixture = await buildFixture(root);
      expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
    });

    it.each(WRITE_CASES)('does not refuse $name', async ({ run }) => {
      const reply = await run(fixture);

      expect(textOf(reply)).not.toContain(REFUSED_TEXT);
    });

    it('writes the query and lint log entries as before', () => {
      queryWiki(root, 'rate limited');
      lintWiki(root);

      const log = logOf(root);
      expect(log).toContain('Query "rate limited"');
      expect(log).toMatch(/^## \[.+\] lint$/m);
    });

    it('adds the claim and writes the lint report as before', async () => {
      const added = await wikiClaimTool.handler({
        action: 'add',
        requestId: 'gate-off-add',
        subject: 'auth.md',
        text: 'Tokens last an hour.',
        claimKind: 'fact',
        assertionOrigin: 'source',
        evidence: [fixture.evidenceId],
        workingDirectory: root,
      });
      expect(added.isError).toBeUndefined();
      expect(listClaims(root)).toHaveLength(2);

      const lint = await wikiLintReportTool.handler({ writeReports: true, workingDirectory: root });
      expect(lint.isError).toBeUndefined();
      expect(textOf(lint)).toContain('Report written to .omc/wiki/reports/lint.md');
    });
  });
});
