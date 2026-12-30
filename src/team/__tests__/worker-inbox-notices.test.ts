import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fsHooks = vi.hoisted(() => ({
  onInboxRead: null as ((filePath: string) => Promise<void> | void) | null,
  failInboxReadWith: null as NodeJS.ErrnoException | null,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(async (filePath: Parameters<typeof actual.readFile>[0], options?: Parameters<typeof actual.readFile>[1]) => {
      const pathStr = String(filePath);
      if (pathStr.endsWith('inbox.md')) {
        if (fsHooks.failInboxReadWith) {
          throw fsHooks.failInboxReadWith;
        }
        const content = await actual.readFile(filePath, options as never);
        if (fsHooks.onInboxRead) {
          await fsHooks.onInboxRead(pathStr);
        }
        return content;
      }
      return actual.readFile(filePath, options as never);
    }),
  };
});

import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { formatRebaseConflictForWorker } from '../conflict-mailbox.js';
import { getWorktreePath } from '../git-worktree.js';
import { writeWorkerInbox } from '../monitor.js';
import { TeamPaths, absPath } from '../state-paths.js';
import { teamWriteWorkerInbox } from '../team-ops.js';
import { appendToInbox, composeInitialInbox } from '../worker-bootstrap.js';
import { REBASE_RESOLVED_NOTICE } from '../worker-inbox.js';

describe('worker inbox preserves merge-orchestrator notices across overwrites', () => {
  let cwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;
  const teamName = 'inbox-team';
  const workerName = 'worker-1';

  const conflictNotice = formatRebaseConflictForWorker({
    workerName,
    workerBranch: 'omc-team/inbox-team-worker-1',
    leaderBranch: 'omc-team/inbox-team-leader',
    conflictingFiles: ['src/shared.ts'],
    baseSha: 'abc1234',
    worktreePath: '/tmp/wt/worker-1',
    observedAt: Date.UTC(2026, 11, 30, 12, 0, 0),
  });

  const auditNotice = [
    '## Auto-commit audit: the following files were modified during rebase pause and will be folded into the next auto-commit:',
    '- `src/shared.ts`',
  ].join('\n');

  const restartNotice = [
    '### Runtime restart recovery — your branch is mid-rebase',
    '',
    'Runtime restarted while your branch was mid-rebase onto `omc-team/inbox-team-leader`.',
    '',
    '**Worktree:** `/tmp/wt/worker-1`',
  ].join('\n');

  function inboxPath(): string {
    return absPath(cwd, TeamPaths.inbox(teamName, workerName));
  }

  let worktreeSerial = 0;
  function createWorkerWorktree(activeRebase: boolean): string {
    const worktreePath = getWorktreePath(cwd, teamName, workerName);
    const gitDir = join(cwd, `worktree-gitdir-${worktreeSerial++}`);
    mkdirSync(gitDir, { recursive: true });
    if (activeRebase) mkdirSync(join(gitDir, 'rebase-merge'), { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, '.git'), `gitdir: ${gitDir}\n`);
    return worktreePath;
  }

  beforeEach(() => {
    fsHooks.onInboxRead = null;
    fsHooks.failInboxReadWith = null;
    cwd = mkdtempSync(join(tmpdir(), 'omc-inbox-notices-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
  });

  afterEach(() => {
    fsHooks.onInboxRead = null;
    fsHooks.failInboxReadWith = null;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('preserves an unread rebase conflict notice across teamWriteWorkerInbox', async () => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);

    await teamWriteWorkerInbox(teamName, workerName, 'New assignment after conflict', cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox).toContain('New assignment after conflict');
    expect(inbox).not.toContain('# Initial assignment');
    expect(inbox).toContain(conflictNotice);
  });

  it('preserves persistent rebase conflict and restart recovery notices across writeWorkerInbox without duplicating them', async () => {
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);

    await writeWorkerInbox(teamName, workerName, '# Shutdown Request\n\nWrap up.', cwd);
    await writeWorkerInbox(teamName, workerName, '# Second Assignment', cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox).toContain('# Second Assignment');
    expect(inbox).not.toContain('# Shutdown Request');
    expect(inbox.split('### Rebase conflict: ')).toHaveLength(2);
    expect(inbox.split('### Runtime restart recovery — your branch is mid-rebase')).toHaveLength(2);
  });

  it('preserves an unread rebase conflict notice when composeInitialInbox rewrites an existing inbox', async () => {
    await appendToInbox(teamName, workerName, conflictNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox).toContain('# Recovery assignment');
    expect(inbox).toContain(conflictNotice);
  });

  it('reconciles legacy unmarked rebase notices against a finished rebase and delivers the legacy audit once', async () => {
    createWorkerWorktree(false);
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);
    expect(readFileSync(inboxPath(), 'utf-8')).toBe(`# Recovery assignment\n\n---\n${auditNotice}`);

    await teamWriteWorkerInbox(teamName, workerName, '# Later assignment', cwd);
    expect(readFileSync(inboxPath(), 'utf-8')).toBe('# Later assignment');
  });

  it('keeps legacy unmarked rebase notices while the worker worktree is still mid-rebase', async () => {
    createWorkerWorktree(true);
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox).toContain('# Recovery assignment');
    expect(inbox.split('### Rebase conflict: ')).toHaveLength(2);
    expect(inbox.split('### Runtime restart recovery — your branch is mid-rebase')).toHaveLength(2);
  });

  it('replaces ordinary inbox content verbatim when no orchestrator notices are present', async () => {
    await composeInitialInbox(
      teamName,
      workerName,
      '# Old task\n\n---\nSome ordinary markdown section',
      cwd,
    );

    await teamWriteWorkerInbox(teamName, workerName, '# Replacement task', cwd);

    expect(readFileSync(inboxPath(), 'utf-8')).toBe('# Replacement task');
  });

  it('drops the notices of a finished rebase, delivers the auto-commit audit once, and retires it on later rewrites', async () => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);
    await appendToInbox(teamName, workerName, REBASE_RESOLVED_NOTICE, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);
    expect(readFileSync(inboxPath(), 'utf-8')).toBe(`# Recovery assignment\n\n---\n${auditNotice}`);

    await teamWriteWorkerInbox(teamName, workerName, '# Later assignment', cwd);
    expect(readFileSync(inboxPath(), 'utf-8')).toBe('# Later assignment');
  });

  it.each([
    ['writeWorkerInbox', (content: string) => writeWorkerInbox(teamName, workerName, content, cwd)],
    ['teamWriteWorkerInbox', (content: string) => teamWriteWorkerInbox(teamName, workerName, content, cwd)],
    ['composeInitialInbox', (content: string) => composeInitialInbox(teamName, workerName, content, cwd)],
  ])('serializes appendToInbox racing between %s read and write so notices are never lost', async (_label, writeFn) => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);

    let pendingAppend: Promise<void> | undefined;
    let appendCompletedDuringWrite = false;
    fsHooks.onInboxRead = async () => {
      fsHooks.onInboxRead = null;
      pendingAppend = appendToInbox(teamName, workerName, conflictNotice, cwd).then(() => {
        appendCompletedDuringWrite = true;
      });
      // Give the concurrent append ample time to attempt entering while the rewrite holds the lock.
      await new Promise((resolve) => setTimeout(resolve, 60));
    };

    await writeFn('# New assignment');
    expect(appendCompletedDuringWrite).toBe(false);
    expect(pendingAppend).toBeDefined();
    await pendingAppend;

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox).toContain('# New assignment');
    expect(inbox).toContain(conflictNotice);
  });

  it('rejects writes and preserves the existing inbox on non-ENOENT read errors', async () => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    const before = readFileSync(inboxPath(), 'utf-8');
    fsHooks.failInboxReadWith = Object.assign(new Error('permission denied'), { code: 'EACCES' });

    await expect(writeWorkerInbox(teamName, workerName, '# New', cwd)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(teamWriteWorkerInbox(teamName, workerName, '# New', cwd)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(composeInitialInbox(teamName, workerName, '# New', cwd)).rejects.toMatchObject({ code: 'EACCES' });

    expect(readFileSync(inboxPath(), 'utf-8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not replace an inbox it cannot read on disk', async () => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    const before = readFileSync(inboxPath(), 'utf-8');
    chmodSync(inboxPath(), 0o200);
    try {
      await expect(writeWorkerInbox(teamName, workerName, '# New', cwd)).rejects.toMatchObject({ code: 'EACCES' });
      await expect(teamWriteWorkerInbox(teamName, workerName, '# New', cwd)).rejects.toMatchObject({ code: 'EACCES' });
      await expect(composeInitialInbox(teamName, workerName, '# New', cwd)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(inboxPath(), 0o600);
    }
    expect(readFileSync(inboxPath(), 'utf-8')).toBe(before);
  });

  it('does not duplicate a notice already contained in the replacement content', async () => {
    await appendToInbox(teamName, workerName, conflictNotice, cwd);

    await writeWorkerInbox(teamName, workerName, `# Follow-up\n\n---\n${conflictNotice}`, cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox.split('### Rebase conflict: ')).toHaveLength(2);
  });
});
