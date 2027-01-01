import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { memoryWriteRefusal } from '../../features/memory/write-gate.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import { listClaims } from '../../hooks/wiki/claims.js';
import { pageFileExists, readPage, writePage } from '../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION } from '../../hooks/wiki/types.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import {
  projectMemoryAddDirectiveTool,
  projectMemoryReadTool,
  projectMemoryRemoveDirectiveTool,
  projectMemoryWriteTool,
} from '../memory-tools.js';
import { memoryBlacklistTool, memoryConflictsTool } from '../memory-guard-tools.js';
import { memoryFeedbackTool } from '../memory-utility-tools.js';
import {
  sharedMemoryCleanupTool,
  sharedMemoryDeleteTool,
  sharedMemoryListTool,
  sharedMemoryReadTool,
  sharedMemoryWriteTool,
} from '../shared-memory-tools.js';
import {
  notepadPruneTool,
  notepadReadTool,
  notepadStatsTool,
  notepadWriteManualTool,
  notepadWritePriorityTool,
  notepadWriteWorkingTool,
} from '../notepad-tools.js';
import { wikiClaimTool, wikiEvidenceTool } from '../wiki-claims-tools.js';
import {
  wikiAddIndexTool,
  wikiAddTool,
  wikiDeleteTool,
  wikiIngestTool,
  wikiLifecycleTool,
  wikiListTool,
  wikiReadTool,
} from '../wiki-tools.js';

const SESSION = 'off-record-tools-session';
const REFUSED_TEXT = 'omc: on-record';

// Every variable the tests set or read; each is saved before a test and restored after it.
const ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'OMC_HOME',
  'OMC_JEV_LOG_DIR',
  'OMC_MEMORY',
  'OMC_MEMORY_GUARD',
  'OMC_MEMORY_INDEX',
  'OMC_MEMORY_SCOPE',
  'OMC_OFF_RECORD',
  'OMC_STATE_DIR',
  'OMC_WIKI_HISTORY',
  'USERPROFILE',
] as const;

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content.map(item => item.text).join('\n');
}

describe('off-record write gate', () => {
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
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-off-record-home-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = join(home, 'omc-home');
    process.env.OMC_JEV_LOG_DIR = join(home, 'jev');
    process.env.CLAUDE_CODE_SESSION_ID = SESSION;

    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-off-record-tools-')));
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

  // Marks the session off-record the way the prompt hook does, which needs the memory switch on.
  function markOffRecord(): void {
    process.env.OMC_MEMORY = '1';
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
  }

  describe('memoryWriteRefusal', () => {
    it('refuses nothing without the memory switch, even with OMC_OFF_RECORD on and the session marker standing', () => {
      process.env.OMC_OFF_RECORD = '1';
      expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
      delete process.env.OMC_MEMORY;

      expect(memoryWriteRefusal()).toBeNull();
    });

    it('refuses with the way back to writing when the switch is on and the session is off-record', () => {
      markOffRecord();

      const refusal = memoryWriteRefusal();
      expect(refusal).toContain('off-record');
      expect(refusal).toContain(REFUSED_TEXT);
    });

    it('refuses nothing once the session is back on record, or when no session id is known', () => {
      markOffRecord();
      expect(setOffRecord({ sessionId: SESSION, offRecord: false }, process.env)).toBe(true);
      expect(memoryWriteRefusal()).toBeNull();

      markOffRecord();
      delete process.env.CLAUDE_CODE_SESSION_ID;
      expect(memoryWriteRefusal()).toBeNull();
    });
  });

  describe('write tools in an off-record session', () => {
    it('refuse every write, without a hook run, and leave the wiki and the project memory as they were', async () => {
      process.env.OMC_MEMORY = '1';
      const added = await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with the release script.', workingDirectory: root });
      expect(added.isError).toBeUndefined();
      const seeded = await projectMemoryWriteTool.handler({ memory: { note: 'before' }, workingDirectory: root });
      expect(seeded.isError).toBeUndefined();
      const memoryBefore = JSON.stringify(await loadProjectMemory(root));
      expect(pageFileExists(root, 'deploy.md')).toBe(true);

      markOffRecord();
      const refused = [
        await wikiAddTool.handler({ title: 'Ledger', content: 'Ledger entry.', workingDirectory: root }),
        await wikiAddIndexTool.handler({ title: 'Ledger', content: 'Ledger entry.', workingDirectory: root }),
        await wikiIngestTool.handler({ title: 'Ledger', content: 'Ledger entry.', tags: [], category: 'reference', workingDirectory: root }),
        await wikiDeleteTool.handler({ page: 'deploy', workingDirectory: root }),
        await wikiLifecycleTool.handler({
          action: 'withdraw',
          page: 'deploy',
          expectedRevision: 1,
          requestId: 'off-record-withdraw',
          reason: 'test',
          workingDirectory: root,
        }),
        await projectMemoryWriteTool.handler({ memory: { note: 'after' }, workingDirectory: root }),
        await projectMemoryAddDirectiveTool.handler({ directive: 'Use tabs', workingDirectory: root }),
        await projectMemoryRemoveDirectiveTool.handler({ id: 'dir-00000000', workingDirectory: root }),
      ];

      for (const result of refused) {
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain(REFUSED_TEXT);
      }
      expect(pageFileExists(root, 'ledger.md')).toBe(false);
      expect(pageFileExists(root, 'deploy.md')).toBe(true);
      expect(readPage(root, 'deploy.md')?.frontmatter.lifecycle).toBeUndefined();
      expect(JSON.stringify(await loadProjectMemory(root))).toBe(memoryBefore);
    });

    it('still read the wiki and the project memory', async () => {
      process.env.OMC_MEMORY = '1';
      await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with the release script.', workingDirectory: root });
      await projectMemoryWriteTool.handler({ memory: { note: 'before' }, workingDirectory: root });
      markOffRecord();

      const page = await wikiReadTool.handler({ page: 'deploy', workingDirectory: root });
      expect(page.isError).toBeUndefined();
      expect(textOf(page)).toContain('Deploy with the release script.');

      const list = await wikiListTool.handler({ workingDirectory: root });
      expect(list.isError).toBeUndefined();

      const memory = await projectMemoryReadTool.handler({ section: 'all', workingDirectory: root });
      expect(memory.isError).toBeUndefined();
      expect(textOf(memory)).toContain('before');
    });

    it('write as before without OMC_MEMORY, also in a session that has a marker', async () => {
      markOffRecord();
      delete process.env.OMC_MEMORY;

      const added = await wikiAddTool.handler({ title: 'Ledger', content: 'Ledger entry.', workingDirectory: root });
      expect(added.isError).toBeUndefined();
      expect(pageFileExists(root, 'ledger.md')).toBe(true);

      const memory = await projectMemoryWriteTool.handler({ memory: { note: 'after' }, workingDirectory: root });
      expect(memory.isError).toBeUndefined();
      expect(textOf(memory)).toContain('Successfully wrote project memory.');
    });
  });

  describe('notepad, memory guard and feedback tools in an off-record session', () => {
    it('refuse every write without a hook run, and leave the notepad and the blacklist as they were', async () => {
      process.env.OMC_MEMORY = '1';
      expect((await notepadWritePriorityTool.handler({ content: 'Before', workingDirectory: root })).isError).toBeUndefined();
      await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with the release script.', workingDirectory: root });
      const notepadBefore = textOf(await notepadReadTool.handler({ section: 'all', workingDirectory: root }));
      const blacklistBefore = textOf(await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root }));

      markOffRecord();
      const refused = [
        await notepadWritePriorityTool.handler({ content: 'After', workingDirectory: root }),
        await notepadWriteWorkingTool.handler({ content: 'After', workingDirectory: root }),
        await notepadWriteManualTool.handler({ content: 'After', workingDirectory: root }),
        await notepadPruneTool.handler({ daysOld: 1, workingDirectory: root }),
        await memoryConflictsTool.handler({ action: 'resolve', id: 'wiki:deploy', resolution: 'confirm', workingDirectory: root }),
        await memoryBlacklistTool.handler({ action: 'add', pattern: 'forbidden text', workingDirectory: root }),
        await memoryBlacklistTool.handler({ action: 'remove', id: 'bl-00000000', workingDirectory: root }),
        await memoryFeedbackTool.handler({ id: 'wiki:deploy', verdict: 'harmful', workingDirectory: root }),
      ];

      for (const result of refused) {
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain(REFUSED_TEXT);
      }
      expect(textOf(await notepadReadTool.handler({ section: 'all', workingDirectory: root }))).toBe(notepadBefore);
      expect(textOf(await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root }))).toBe(blacklistBefore);
    });

    it('still read the notepad, the blacklist and the conflicts', async () => {
      process.env.OMC_MEMORY = '1';
      await notepadWritePriorityTool.handler({ content: 'Before', workingDirectory: root });
      markOffRecord();

      const read = await notepadReadTool.handler({ section: 'all', workingDirectory: root });
      expect(read.isError).toBeUndefined();
      expect(textOf(read)).toContain('Before');
      expect((await notepadStatsTool.handler({ workingDirectory: root })).isError).toBeUndefined();
      expect((await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root })).isError).toBeUndefined();
      expect((await memoryConflictsTool.handler({ action: 'list', workingDirectory: root })).isError).toBeUndefined();
    });

    it('write as before with OMC_OFF_RECORD on and no OMC_MEMORY, while the session marker stands', async () => {
      process.env.OMC_MEMORY = '1';
      await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with the release script.', workingDirectory: root });
      process.env.OMC_OFF_RECORD = '1';
      expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
      delete process.env.OMC_MEMORY;

      expect((await notepadWriteWorkingTool.handler({ content: 'Allowed', workingDirectory: root })).isError).toBeUndefined();
      expect((await notepadPruneTool.handler({ workingDirectory: root })).isError).toBeUndefined();
      const blacklist = await memoryBlacklistTool.handler({ action: 'add', pattern: 'allowed text', workingDirectory: root });
      expect(blacklist.isError).toBeUndefined();
      expect((await memoryFeedbackTool.handler({ id: 'wiki:deploy', verdict: 'helpful', workingDirectory: root })).isError).toBeUndefined();
      // No conflict is open, so the resolve fails on its own terms; the point is that the gate does not answer.
      const resolve = await memoryConflictsTool.handler({ action: 'resolve', id: 'wiki:deploy', resolution: 'confirm', workingDirectory: root });
      expect(textOf(resolve)).not.toContain(REFUSED_TEXT);
    });
  });

  describe('shared memory, wiki evidence and claims in an off-record session', () => {
    // The handlers are called directly, so the schema does not reject a call that leaves out its action.
    const missingAction = (args: Record<string, unknown>): never => args as never;

    it('refuse the shared memory writes and leave the stored entries as they were', async () => {
      process.env.OMC_MEMORY = '1';
      const namespace = 'off-record-team';
      expect((await sharedMemoryWriteTool.handler({ key: 'kept', value: 'before', namespace, workingDirectory: root })).isError).toBeUndefined();

      markOffRecord();
      const refused = [
        await sharedMemoryWriteTool.handler({ key: 'fresh', value: 'after', namespace, workingDirectory: root }),
        await sharedMemoryWriteTool.handler({ key: 'kept', value: 'after', namespace, ttl: 60, workingDirectory: root }),
        await sharedMemoryDeleteTool.handler({ key: 'kept', namespace, workingDirectory: root }),
        await sharedMemoryCleanupTool.handler({ namespace, workingDirectory: root }),
      ];
      for (const result of refused) {
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain(REFUSED_TEXT);
      }
      expect(textOf(await sharedMemoryReadTool.handler({ key: 'kept', namespace, workingDirectory: root }))).toContain('"before"');
      expect(textOf(await sharedMemoryReadTool.handler({ key: 'fresh', namespace, workingDirectory: root }))).toContain('not found');
    });

    it('refuse the evidence, claim and memory guard writes that leave out the action, and change nothing', async () => {
      process.env.OMC_MEMORY = '1';
      mkdirSync(join(root, 'docs'));
      writeFileSync(join(root, 'docs', 'a.md'), 'one\n');
      await wikiAddTool.handler({ title: 'Deploy', content: 'Deploy with the release script.', workingDirectory: root });
      const attached = await wikiEvidenceTool.handler({ action: 'attach', kind: 'file', path: 'docs/a.md', privacyTier: 'internal', workingDirectory: root });
      expect(attached.isError).toBeUndefined();
      const evidenceId = (JSON.parse(textOf(attached)) as { id: string }).id;
      writeFileSync(join(root, 'docs', 'a.md'), 'two\n');
      const claimsBefore = listClaims(root).length;
      const blacklistBefore = textOf(await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root }));

      markOffRecord();
      const refused = [
        await wikiEvidenceTool.handler({ action: 'attach', kind: 'url', ref: 'https://example.com/deploy', workingDirectory: root }),
        // Without an action, dryRun false would store the new hash of the drifted file.
        await wikiEvidenceTool.handler(missingAction({ dryRun: false, workingDirectory: root })),
        await wikiClaimTool.handler(missingAction({ requestId: 'off-record-claim', subject: 'deploy.md', text: 'Deploy runs nightly.', evidence: [evidenceId], workingDirectory: root })),
        await wikiClaimTool.handler({ action: 'add', requestId: 'off-record-claim', subject: 'deploy.md', text: 'Deploy runs nightly.', evidence: [evidenceId], workingDirectory: root }),
        await memoryConflictsTool.handler(missingAction({ id: 'wiki:deploy', resolution: 'confirm', workingDirectory: root })),
        await memoryBlacklistTool.handler(missingAction({ pattern: 'forbidden text', workingDirectory: root })),
        await memoryBlacklistTool.handler(missingAction({ action: 'bogus', pattern: 'forbidden text', workingDirectory: root })),
      ];
      for (const result of refused) {
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain(REFUSED_TEXT);
      }

      expect(JSON.parse(textOf(await wikiEvidenceTool.handler({ action: 'get', id: evidenceId, workingDirectory: root }))).state).toBe('drift');
      expect(listClaims(root)).toHaveLength(claimsBefore);
      expect(textOf(await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root }))).toBe(blacklistBefore);
    });

    it('answer an action the schema does not name with an error and write nothing, on record', async () => {
      process.env.OMC_MEMORY = '1';
      const blacklistBefore = textOf(await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root }));

      const results = [
        await memoryConflictsTool.handler(missingAction({ action: 'bogus', workingDirectory: root })),
        await memoryBlacklistTool.handler(missingAction({ action: 'bogus', pattern: 'forbidden text', workingDirectory: root })),
        await wikiEvidenceTool.handler(missingAction({ action: 'bogus', workingDirectory: root })),
        await wikiClaimTool.handler(missingAction({ action: 'bogus', requestId: 'bogus-claim', workingDirectory: root })),
      ];
      for (const result of results) {
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('unknown action: bogus');
      }
      expect(textOf(await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root }))).toBe(blacklistBefore);
    });

    it('still read the shared memory and the evidence', async () => {
      process.env.OMC_MEMORY = '1';
      const namespace = 'off-record-team';
      await sharedMemoryWriteTool.handler({ key: 'kept', value: 'before', namespace, workingDirectory: root });

      markOffRecord();
      const read = await sharedMemoryReadTool.handler({ key: 'kept', namespace, workingDirectory: root });
      expect(read.isError).toBeUndefined();
      expect(textOf(read)).toContain('"before"');
      expect((await sharedMemoryListTool.handler({ namespace, workingDirectory: root })).isError).toBeUndefined();
      expect((await wikiEvidenceTool.handler({ action: 'reconcile', workingDirectory: root })).isError).toBeUndefined();
    });
  });

  describe('wiki_read of a superseded page', () => {
    it('names its successor without the history switch', async () => {
      delete process.env.OMC_WIKI_HISTORY;
      writePage(root, {
        filename: 'old-deploy.md',
        frontmatter: {
          title: 'Old deploy',
          tags: ['deploy'],
          created: '2026-01-01T00:00:00.000Z',
          updated: '2026-01-01T00:00:00.000Z',
          sources: [],
          links: [],
          category: 'reference',
          confidence: 'medium',
          schemaVersion: WIKI_SCHEMA_VERSION,
          lifecycle: 'superseded',
          superseded_by: 'deploy.md',
        },
        content: '\n# Old deploy\n\nOld body.\n',
      });

      const read = await wikiReadTool.handler({ page: 'old-deploy', workingDirectory: root });
      expect(read.isError).toBeUndefined();
      expect(textOf(read)).toContain('**Lifecycle:** superseded by deploy.md');
      expect(textOf(read)).toContain('Old body.');
    });
  });
});
