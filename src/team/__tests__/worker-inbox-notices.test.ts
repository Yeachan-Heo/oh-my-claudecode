import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { formatRebaseConflictForWorker } from '../conflict-mailbox.js';
import { writeWorkerInbox } from '../monitor.js';
import { TeamPaths, absPath } from '../state-paths.js';
import { teamWriteWorkerInbox } from '../team-ops.js';
import { appendToInbox, composeInitialInbox, REBASE_RESOLVED_NOTICE } from '../worker-bootstrap.js';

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

  beforeEach(() => {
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

  it('preserves rebase conflict, auto-commit audit, and restart recovery notices across writeWorkerInbox without duplicating them', async () => {
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);

    await writeWorkerInbox(teamName, workerName, '# Shutdown Request\n\nWrap up.', cwd);
    await writeWorkerInbox(teamName, workerName, '# Second Assignment', cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox).toContain('# Second Assignment');
    expect(inbox).not.toContain('# Shutdown Request');
    expect(inbox.split('### Rebase conflict: ')).toHaveLength(2);
    expect(inbox.split('## Auto-commit audit: ')).toHaveLength(2);
    expect(inbox.split('### Runtime restart recovery — your branch is mid-rebase')).toHaveLength(2);
  });

  it('preserves an unread rebase conflict notice when composeInitialInbox rewrites an existing inbox', async () => {
    await appendToInbox(teamName, workerName, conflictNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox).toContain('# Recovery assignment');
    expect(inbox).toContain(conflictNotice);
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

  it('drops the notices of a finished rebase and keeps the ones that came after it', async () => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);
    await appendToInbox(teamName, workerName, REBASE_RESOLVED_NOTICE, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);

    expect(readFileSync(inboxPath(), 'utf-8')).toBe(`# Recovery assignment\n\n---\n${auditNotice}`);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not replace an inbox it cannot read', async () => {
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
