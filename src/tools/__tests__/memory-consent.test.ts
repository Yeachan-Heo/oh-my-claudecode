/**
 * Consent of what a remember sign stores: a note, a directive and a claim. The sign approves the first new item of a write and is spent
 * once. A write reports its place and its consent only with OMC_MEMORY=1. An off-record session stores nothing and spends no sign.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { approvableOf, type ApprovableSource } from '../../features/memory/approvable.js';
import { approvalStorePath, isApproved } from '../../features/memory/approvals.js';
import { consumeUserRequest, recordUserRequest } from '../../features/memory/confirmation.js';
import { SCHEMA_VERSION } from '../../hooks/project-memory/constants.js';
import type { CustomNote } from '../../hooks/project-memory/types.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import { readClaim } from '../../hooks/wiki/claims.js';
import { getWikiDir } from '../../hooks/wiki/storage.js';
import { clearWorktreeCache, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';
import { projectMemoryAddDirectiveTool, projectMemoryWriteTool } from '../memory-tools.js';
import { wikiClaimTool, wikiEvidenceTool } from '../wiki-claims-tools.js';
import { wikiAddTool } from '../wiki-tools.js';

const SESSION = 'memory-consent-session';
const ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'OMC_HOME',
  'OMC_JEV_LOG_DIR',
  'OMC_MEMORY',
  'OMC_STATE_DIR',
  'OMC_WIKI_CLAIMS',
  'OMC_WIKI_HISTORY',
  'USERPROFILE',
] as const;

const NOTE: CustomNote = { timestamp: 1_800_000_000_000, source: 'manual', category: 'deploy', content: 'Deploy only on Thursday.' };
const SECOND_NOTE: CustomNote = { timestamp: 1_800_000_000_001, source: 'manual', category: 'deploy', content: 'Freeze the branch on Friday.' };

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content.map(item => item.text).join('\n');
}

/** A project memory as the tools read it: every field the loader expects, and the given lists. */
function memoryOf(root: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot: root,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
    ...extra,
  };
}

function isApprovedAs(root: string, source: ApprovableSource): boolean {
  const approvable = approvableOf(source);
  return isApproved(root, approvable.entryId, approvable.sha256);
}

describe('consent of the memory writes', () => {
  const saved: Record<string, string | undefined> = {};
  let home = '';
  let root = '';
  let originalCwd = '';

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-consent-home-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = join(home, 'omc-home');
    process.env.OMC_JEV_LOG_DIR = join(home, 'jev');
    process.env.OMC_MEMORY = '1';
    process.env.OMC_WIKI_CLAIMS = '1';
    process.env.CLAUDE_CODE_SESSION_ID = SESSION;

    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-consent-project-')));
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

  /** Writes the project memory the directive tool needs: a write with no new note, so nothing is approved by it. */
  async function seed(): Promise<void> {
    const result = await projectMemoryWriteTool.handler({ memory: memoryOf(root), workingDirectory: root });
    expect(result.isError).toBeUndefined();
  }

  /** Makes the remember sign of the session, as the prompt hook does for `omc: remember`. */
  function rememberSign(): void {
    expect(recordUserRequest(root, SESSION, 'omc: remember')).toBe(true);
  }

  describe('directive', () => {
    it('the remember sign approves the directive, spends the sign, and the next directive of the turn waits', async () => {
      await seed();
      rememberSign();

      const first = textOf(await projectMemoryAddDirectiveTool.handler({ directive: 'Use tabs', workingDirectory: root }));
      expect(first).toContain(`- **Place:** ${getWorktreeProjectMemoryPath(root)}`);
      expect(first).toContain('- **Approved:** yes');

      const second = textOf(await projectMemoryAddDirectiveTool.handler({ directive: 'Use spaces', workingDirectory: root }));
      expect(second).toContain('- **Approved:** no; it waits for approval');

      const memory = await loadProjectMemory(root);
      const [tabs, spaces] = memory?.userDirectives ?? [];
      if (tabs === undefined || spaces === undefined) throw new Error('the directives were not stored');
      expect(isApprovedAs(root, { kind: 'directive', directive: tabs })).toBe(true);
      expect(isApprovedAs(root, { kind: 'directive', directive: spaces })).toBe(false);
      expect(consumeUserRequest(root, SESSION)).toBe(false);
    });

    it('a directive written without a sign is stored and waits for approval', async () => {
      await seed();

      const result = textOf(await projectMemoryAddDirectiveTool.handler({ directive: 'Use tabs', workingDirectory: root }));
      expect(result).toContain('- **Approved:** no; it waits for approval');
      expect((await loadProjectMemory(root))?.userDirectives.map(directive => directive.directive)).toEqual(['Use tabs']);
      const [stored] = (await loadProjectMemory(root))?.userDirectives ?? [];
      if (stored === undefined) throw new Error('the directive was not stored');
      expect(isApprovedAs(root, { kind: 'directive', directive: stored })).toBe(false);
    });

    it('keeps the directive and reports the approval the store could not save', async () => {
      await seed();
      rememberSign();
      mkdirSync(dirname(approvalStorePath()), { recursive: true });
      writeFileSync(approvalStorePath(), '{ not json');

      const result = await projectMemoryAddDirectiveTool.handler({ directive: 'Use tabs', workingDirectory: root });
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toContain('the approval was not saved: approval store is damaged');
      expect((await loadProjectMemory(root))?.userDirectives.map(directive => directive.directive)).toEqual(['Use tabs']);
    });
  });

  describe('note', () => {
    it('the remember sign approves the new note and names the place; a second new note of the turn waits', async () => {
      await seed();
      rememberSign();

      const first = await projectMemoryWriteTool.handler({ memory: memoryOf(root, { customNotes: [NOTE] }), workingDirectory: root });
      expect(first.isError).toBeUndefined();
      expect(textOf(first)).toContain(`Path: ${getWorktreeProjectMemoryPath(root)}`);
      expect(textOf(first)).toContain('- **New notes:** 1');
      expect(textOf(first)).toContain('- **Approved:** yes');
      expect(isApprovedAs(root, { kind: 'note', note: NOTE })).toBe(true);

      const second = await projectMemoryWriteTool.handler({
        memory: memoryOf(root, { customNotes: [NOTE, SECOND_NOTE] }),
        workingDirectory: root,
      });
      expect(textOf(second)).toContain('- **New notes:** 1');
      expect(textOf(second)).toContain('- **Approved:** no; it waits for approval');
      expect(isApprovedAs(root, { kind: 'note', note: NOTE })).toBe(true);
      expect(isApprovedAs(root, { kind: 'note', note: SECOND_NOTE })).toBe(false);
    });

    it('a note written without a sign waits for approval, and a write with no new note names no consent', async () => {
      await seed();

      const added = await projectMemoryWriteTool.handler({ memory: memoryOf(root, { customNotes: [NOTE] }), workingDirectory: root });
      expect(textOf(added)).toContain('- **Approved:** no; it waits for approval');
      expect(isApprovedAs(root, { kind: 'note', note: NOTE })).toBe(false);

      rememberSign();
      const unchanged = await projectMemoryWriteTool.handler({ memory: memoryOf(root, { customNotes: [NOTE] }), workingDirectory: root });
      expect(textOf(unchanged)).not.toContain('Approved');
      expect(consumeUserRequest(root, SESSION)).toBe(true);
    });
  });

  describe('claim', () => {
    it('the remember sign approves the claim it adds, and the receipt names the wiki and the consent', async () => {
      await seed();
      expect((await wikiAddTool.handler({ title: 'Auth', content: 'Login notes.', tags: ['memory'], workingDirectory: root })).isError).toBeUndefined();
      writeFileSync(join(root, 'a.md'), 'one\ntwo\nthree\n');
      const evidence = await wikiEvidenceTool.handler({ action: 'attach', kind: 'file', path: 'a.md', privacyTier: 'internal', workingDirectory: root });
      expect(evidence.isError).toBeUndefined();
      const evidenceId = (JSON.parse(textOf(evidence)) as { id: string }).id;
      rememberSign();

      const added = await wikiClaimTool.handler({
        action: 'add',
        requestId: 'consent-claim-1',
        subject: 'auth.md',
        text: 'Login is rate limited.',
        claimKind: 'fact',
        assertionOrigin: 'source',
        evidence: [evidenceId],
        workingDirectory: root,
      });
      expect(added.isError).toBeUndefined();
      const receipt = JSON.parse(textOf(added)) as { claimIds: string[]; place: string; approved: boolean };
      expect(receipt.place).toBe(getWikiDir(root));
      expect(receipt.approved).toBe(true);
      const claim = readClaim(root, receipt.claimIds[0]);
      if (claim === null) throw new Error('the claim was not stored');
      expect(isApprovedAs(root, { kind: 'claim', claim })).toBe(true);
    });
  });

  describe('off-record session', () => {
    it('stores no directive, note or claim, and the sign it finds stays for the next write', async () => {
      await seed();
      rememberSign();
      expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

      const directive = await projectMemoryAddDirectiveTool.handler({ directive: 'Use tabs', workingDirectory: root });
      const note = await projectMemoryWriteTool.handler({ memory: memoryOf(root, { customNotes: [NOTE] }), workingDirectory: root });
      const claim = await wikiClaimTool.handler({
        action: 'add',
        requestId: 'consent-claim-off',
        subject: 'auth.md',
        text: 'Login is rate limited.',
        claimKind: 'fact',
        assertionOrigin: 'source',
        evidence: ['ev-none'],
        workingDirectory: root,
      });
      for (const refused of [directive, note, claim]) {
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toContain('off-record');
      }
      const memory = await loadProjectMemory(root);
      expect(memory?.userDirectives).toEqual([]);
      expect(memory?.customNotes).toEqual([]);

      expect(setOffRecord({ sessionId: SESSION, offRecord: false }, process.env)).toBe(true);
      expect(consumeUserRequest(root, SESSION)).toBe(true);
    });
  });

  describe('without OMC_MEMORY=1', () => {
    it('writes with the reply as before: no place, no consent, and the sign is not spent', async () => {
      delete process.env.OMC_MEMORY;
      await seed();
      rememberSign();

      const directive = textOf(await projectMemoryAddDirectiveTool.handler({ directive: 'Use tabs', workingDirectory: root }));
      expect(directive).not.toContain('Place:');
      expect(directive).not.toContain('Approved');
      const [stored] = (await loadProjectMemory(root))?.userDirectives ?? [];
      if (stored === undefined) throw new Error('the directive was not stored');
      expect(isApprovedAs(root, { kind: 'directive', directive: stored })).toBe(false);

      const note = textOf(await projectMemoryWriteTool.handler({ memory: memoryOf(root, { customNotes: [NOTE] }), workingDirectory: root }));
      expect(note).not.toContain('New notes');
      expect(consumeUserRequest(root, SESSION)).toBe(true);
    });
  });
});
