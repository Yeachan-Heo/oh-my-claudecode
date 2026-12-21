/**
 * Tests for the claim tools (OMC_WIKI_CLAIMS=1): the tool surface, and a claim written and read through the tools.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { wikiAddTool } from '../wiki-tools.js';
import { wikiToolsFor } from '../wiki-tools.js';
import {
  wikiClaimTool,
  wikiClaimsTool,
  wikiEvidenceTool,
  wikiLintReportTool,
  wikiStatusTool,
  wikiTimelineTool,
} from '../wiki-claims-tools.js';

function git(cwd: string, command: string): void {
  execSync(`git ${command}`, { cwd, stdio: 'pipe' });
}

function toolNames(tools: Array<{ name: string }>): string[] {
  return tools.map(tool => tool.name);
}

describe('wiki claim tools', () => {
  let tempDir: string;
  let originalCwd: string;
  let previousClaims: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    previousClaims = process.env.OMC_WIKI_CLAIMS;
    process.env.OMC_WIKI_CLAIMS = '1';
    tempDir = mkdtempSync(join(tmpdir(), 'wiki-claim-tools-'));
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    if (previousClaims === undefined) delete process.env.OMC_WIKI_CLAIMS;
    else process.env.OMC_WIKI_CLAIMS = previousClaims;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('adds the claim tools only when the claims surface is asked for', () => {
    expect(toolNames(wikiToolsFor(false, false, false, false, false))).not.toContain('wiki_claim');
    const names = toolNames(wikiToolsFor(false, false, false, false, true));
    expect(names).toEqual(expect.arrayContaining(['wiki_claim', 'wiki_claims', 'wiki_evidence', 'wiki_timeline', 'wiki_status']));
    const lint = wikiToolsFor(false, false, false, false, true).find(tool => tool.name === 'wiki_lint');
    expect(Object.keys(lint?.schema ?? {})).toContain('writeReports');
  });

  it('writes a claim, reads it, and writes the lint report through the tools', async () => {
    const primary = join(tempDir, 'primary');
    mkdirSync(join(primary, 'docs'), { recursive: true });
    git(primary, 'init');
    git(primary, 'config user.email "test@example.com"');
    git(primary, 'config user.name "Test User"');
    writeFileSync(join(primary, 'docs', 'a.md'), 'one\ntwo\nthree\n');
    git(primary, 'add docs/a.md');
    git(primary, 'commit -m initial');
    process.chdir(primary);
    clearWorktreeCache();

    const page = await wikiAddTool.handler({
      title: 'Auth',
      content: 'Login notes.',
      tags: ['memory'],
      workingDirectory: primary,
    });
    expect(page.isError).toBeUndefined();

    const evidence = await wikiEvidenceTool.handler({
      action: 'attach',
      kind: 'file',
      path: 'docs/a.md',
      privacyTier: 'internal',
      workingDirectory: primary,
    });
    expect(evidence.isError).toBeUndefined();
    const evidenceId = (JSON.parse(evidence.content[0].text) as { id: string }).id;

    const added = await wikiClaimTool.handler({
      action: 'add',
      requestId: 'tool-add-1',
      subject: 'auth.md',
      text: 'Login is rate limited.',
      claimKind: 'fact',
      assertionOrigin: 'source',
      evidence: [evidenceId],
      workingDirectory: primary,
    });
    expect(added.isError).toBeUndefined();
    const receipt = JSON.parse(added.content[0].text) as { claimIds: string[] };
    const claimId = receipt.claimIds[0];

    const read = await wikiClaimTool.handler({ action: 'get', id: claimId, workingDirectory: primary });
    const view = JSON.parse(read.content[0].text) as { lifecycle: string; evidence: Array<{ id: string; state: string }> };
    expect(view.lifecycle).toBe('active');
    expect(view.evidence).toEqual([{ id: evidenceId, state: 'ok' }]);

    const status = await wikiStatusTool.handler({ workingDirectory: primary });
    expect(JSON.parse(status.content[0].text)).toMatchObject({ claims: { active: 1 }, evidence: 1 });

    const timeline = await wikiTimelineTool.handler({
      field: 'recorded_at',
      mode: 'last_seen',
      workingDirectory: primary,
    });
    expect(timeline.content[0].text).toContain(claimId);

    const found = await wikiClaimsTool.handler({ query: 'rate limited', mode: 'raw-claim', workingDirectory: primary });
    expect(found.content[0].text).toContain(claimId);

    const lint = await wikiLintReportTool.handler({ writeReports: true, workingDirectory: primary });
    expect(lint.isError).toBeUndefined();
    expect(existsSync(join(primary, '.omc', 'wiki', 'reports', 'lint.md'))).toBe(true);
  });
});
