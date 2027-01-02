import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const fsHooks = vi.hoisted(() => ({
  onInboxRead: null as ((filePath: string) => Promise<void> | void) | null,
  failInboxReadWith: null as NodeJS.ErrnoException | null,
  failStatUnder: null as string | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const refuse = (path: unknown): void => {
    if (fsHooks.failStatUnder && String(path).startsWith(fsHooks.failStatUnder)) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
  };
  return {
    ...actual,
    statSync: ((path: never, options: never) => {
      refuse(path);
      return actual.statSync(path, options);
    }) as typeof actual.statSync,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]): boolean => {
      try {
        refuse(path);
      } catch {
        return false;
      }
      return actual.existsSync(path);
    },
  };
});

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
import { queueInboxInstruction } from '../mcp-comm.js';
import { writeWorkerInbox } from '../monitor.js';
import { TeamPaths, absPath } from '../state-paths.js';
import { teamWriteWorkerInbox } from '../team-ops.js';
import { appendToInbox, composeInitialInbox } from '../worker-bootstrap.js';
import { CARRIED_AUDIT_MARK, REBASE_RESOLVED_NOTICE } from '../worker-inbox.js';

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

  function elsewhere(): string {
    return join(cwd, 'saved-worktree');
  }

  /** Saves a team file with these workers, or one that does not parse. */
  function writeTeamFile(relativePath: string, workers: Array<{ name: string; worktree_path?: string }> | undefined): void {
    const path = absPath(cwd, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, workers ? JSON.stringify({ workers }) : '{');
  }

  let worktreeSerial = 0;
  function createWorkerWorktree(activeRebase: boolean, worktreePath = getWorktreePath(cwd, teamName, workerName)): string {
    const gitDir = join(cwd, `worktree-gitdir-${worktreeSerial++}`);
    mkdirSync(gitDir, { recursive: true });
    if (activeRebase) mkdirSync(join(gitDir, 'rebase-merge'), { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, '.git'), `gitdir: ${gitDir}\n`);
    return gitDir;
  }

  beforeEach(() => {
    fsHooks.onInboxRead = null;
    fsHooks.failInboxReadWith = null;
    fsHooks.failStatUnder = null;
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
    fsHooks.failStatUnder = null;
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
    writeTeamFile(TeamPaths.config(teamName), [{ name: workerName }]);
    createWorkerWorktree(false);
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);
    expect(readFileSync(inboxPath(), 'utf-8')).toBe(`# Recovery assignment\n\n---\n${auditNotice}\n\n${CARRIED_AUDIT_MARK}`);

    await teamWriteWorkerInbox(teamName, workerName, '# Later assignment', cwd);
    expect(readFileSync(inboxPath(), 'utf-8')).toBe('# Later assignment');
  });

  it('carries a legacy audit without a rebase notice through the first rewrite, then retires it', async () => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);
    expect(readFileSync(inboxPath(), 'utf-8')).toBe(`# Recovery assignment\n\n---\n${auditNotice}\n\n${CARRIED_AUDIT_MARK}`);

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

  /** Writes a legacy conflict notice, replaces the inbox through each of the three writers, and tells whether it survived. */
  async function keptByEveryWriter(): Promise<boolean[]> {
    const kept: boolean[] = [];
    for (const write of [composeInitialInbox, teamWriteWorkerInbox, writeWorkerInbox]) {
      rmSync(inboxPath(), { force: true });
      await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
      await appendToInbox(teamName, workerName, conflictNotice, cwd);
      await write(teamName, workerName, '# Next assignment', cwd);
      const inbox = readFileSync(inboxPath(), 'utf-8');
      expect(inbox).toContain('# Next assignment');
      kept.push(inbox.includes('### Rebase conflict: '));
    }
    return kept;
  }

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['the rebase state', 'rebase-apply'],
    ['the Git directory', '.'],
  ])('keeps a legacy rebase notice when %s cannot be read', async (_name, blocked) => {
    const gitDir = createWorkerWorktree(false);
    mkdirSync(join(gitDir, 'rebase-apply'));
    writeFileSync(join(gitDir, 'rebase-apply', 'rebasing'), '');
    chmodSync(join(gitDir, blocked), 0o000);
    try {
      expect(await keptByEveryWriter()).toEqual([true, true, true]);
    } finally {
      chmodSync(join(gitDir, blocked), 0o700);
    }
  });

  // The same two cases with a simulated error, for root and Windows.
  it.each([
    ['the rebase state', 'rebase-apply'],
    ['the Git directory', 'rebase-'],
  ])('keeps a legacy rebase notice when reading %s reports EACCES', async (_name, blocked) => {
    const gitDir = createWorkerWorktree(false);
    fsHooks.failStatUnder = join(gitDir, blocked);
    expect(await keptByEveryWriter()).toEqual([true, true, true]);
  });

  it('does not keep a legacy rebase notice for a worktree directory that no longer exists', async () => {
    writeTeamFile(TeamPaths.config(teamName), [{ name: workerName, worktree_path: elsewhere() }]);
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it('keeps a legacy rebase notice when the Git directory is gone', async () => {
    rmSync(createWorkerWorktree(false), { recursive: true });
    expect(await keptByEveryWriter()).toEqual([true, true, true]);
  });

  it.each([
    ['config', (): void => writeTeamFile(TeamPaths.config(teamName), [{ name: workerName, worktree_path: elsewhere() }])],
    ['manifest when there is no config', (): void => writeTeamFile(TeamPaths.manifest(teamName), [{ name: workerName, worktree_path: elsewhere() }])],
    ['manifest when the config has no worktree for the worker', (): void => {
      writeTeamFile(TeamPaths.config(teamName), [{ name: workerName }, { name: 'worker-other', worktree_path: join(cwd, 'other') }]);
      writeTeamFile(TeamPaths.manifest(teamName), [{ name: workerName, worktree_path: elsewhere() }]);
    }],
  ])('reads the rebase state from the worktree saved in the %s, not from the default one', async (_name, save) => {
    save();
    createWorkerWorktree(false);
    createWorkerWorktree(true, elsewhere());
    expect(await keptByEveryWriter()).toEqual([true, true, true]);

    createWorkerWorktree(true);
    createWorkerWorktree(false, elsewhere());
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it.each([
    ['config', false],
    ['manifest', true],
  ])('keeps a legacy rebase notice while the worktree saved only in the %s is rebasing, when both files disagree', async (_name, manifestActive) => {
    const inConfig = join(cwd, 'config-worktree');
    writeTeamFile(TeamPaths.config(teamName), [{ name: workerName, worktree_path: inConfig }]);
    writeTeamFile(TeamPaths.manifest(teamName), [{ name: workerName, worktree_path: elsewhere() }]);
    const active = createWorkerWorktree(true, manifestActive ? elsewhere() : inConfig);
    createWorkerWorktree(false, manifestActive ? inConfig : elsewhere());
    expect(await keptByEveryWriter()).toEqual([true, true, true]);

    rmSync(join(active, 'rebase-merge'), { recursive: true });
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it.each([
    ['config', 'cannot be read', (path: string): void => { mkdirSync(path, { recursive: true }); }],
    ['config', 'does not parse', (path: string): void => writeFileSync(path, '{')],
    ['config', 'holds no object', (path: string): void => writeFileSync(path, 'null')],
    ['config', 'holds an array', (path: string): void => writeFileSync(path, '[]')],
    ['manifest', 'holds an array', (path: string): void => writeFileSync(path, '[]')],
    ['manifest', 'cannot be read', (path: string): void => { mkdirSync(path, { recursive: true }); }],
    ['manifest', 'does not parse', (path: string): void => writeFileSync(path, '{')],
  ])('keeps a legacy rebase notice when the %s %s, although every other known worktree is idle', async (file, _name, damage) => {
    const [damaged, other] = file === 'config'
      ? [TeamPaths.config(teamName), TeamPaths.manifest(teamName)]
      : [TeamPaths.manifest(teamName), TeamPaths.config(teamName)];
    writeTeamFile(other, [{ name: workerName, worktree_path: elsewhere() }]);
    createWorkerWorktree(false);
    createWorkerWorktree(false, elsewhere());
    expect(await keptByEveryWriter()).toEqual([false, false, false]);

    damage(absPath(cwd, damaged));
    expect(await keptByEveryWriter()).toEqual([true, true, true]);
  });

  it('ignores the manifest worktree once the config has a state revision', async () => {
    const inConfig = join(cwd, 'config-worktree');
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ state_revision: 3, workers: [{ name: workerName, worktree_path: inConfig }] }));
    writeTeamFile(TeamPaths.manifest(teamName), [{ name: workerName, worktree_path: elsewhere() }]);
    createWorkerWorktree(false, inConfig);
    createWorkerWorktree(true, elsewhere());
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it('keeps a legacy rebase notice when no team file can be read, because nothing then names the worktree', async () => {
    createWorkerWorktree(false);
    expect(await keptByEveryWriter()).toEqual([true, true, true]);
  });

  it('uses the default worktree when a readable config lists no worktree for the worker', async () => {
    writeTeamFile(TeamPaths.config(teamName), []);
    const gitDir = createWorkerWorktree(true);
    expect(await keptByEveryWriter()).toEqual([true, true, true]);

    rmSync(join(gitDir, 'rebase-merge'), { recursive: true });
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it('reads the manifest when the config has no workers array and no state revision', async () => {
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ name: teamName }));
    writeTeamFile(TeamPaths.manifest(teamName), [{ name: workerName, worktree_path: elsewhere() }]);
    createWorkerWorktree(true, elsewhere());
    expect(await keptByEveryWriter()).toEqual([true, true, true]);
  });

  it('keeps a legacy rebase notice during an apply-backend rebase and drops it once the rebasing marker is gone', async () => {
    writeTeamFile(TeamPaths.config(teamName), [{ name: workerName }]);
    const applyDir = join(createWorkerWorktree(false), 'rebase-apply');
    mkdirSync(applyDir);
    writeFileSync(join(applyDir, 'rebasing'), '');
    expect(await keptByEveryWriter()).toEqual([true, true, true]);

    rmSync(join(applyDir, 'rebasing'));
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it('checks the default worktree, not the manifest one, when a config with a state revision names no path', async () => {
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ state_revision: 3, workers: [{ name: workerName }] }));
    writeTeamFile(TeamPaths.manifest(teamName), [{ name: workerName, worktree_path: elsewhere() }]);
    const active = createWorkerWorktree(true);
    createWorkerWorktree(false, elsewhere());
    expect(await keptByEveryWriter()).toEqual([true, true, true]);

    rmSync(join(active, 'rebase-merge'), { recursive: true });
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it('ignores the manifest worktree when a config with a state revision has no workers array', async () => {
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ state_revision: 3 }));
    writeTeamFile(TeamPaths.manifest(teamName), [{ name: workerName, worktree_path: elsewhere() }]);
    const active = createWorkerWorktree(true);
    createWorkerWorktree(false, elsewhere());
    expect(await keptByEveryWriter()).toEqual([true, true, true]);

    rmSync(join(active, 'rebase-merge'), { recursive: true });
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
  });

  it.each([
    ['is the notice', (notice: string): string => notice],
    ['quotes the notice without a section delimiter', (notice: string): string => `# Fix this first\n\n${notice}`],
  ])('keeps the notice for later rewrites when the replacement content %s', async (_name, contentWith) => {
    for (const write of [composeInitialInbox, teamWriteWorkerInbox, writeWorkerInbox]) {
      rmSync(inboxPath(), { force: true });
      await appendToInbox(teamName, workerName, conflictNotice, cwd);
      await write(teamName, workerName, contentWith(conflictNotice), cwd);
      await write(teamName, workerName, '# Next assignment', cwd);
      const inbox = readFileSync(inboxPath(), 'utf-8');
      expect(inbox).toContain('# Next assignment');
      expect(inbox.split('### Rebase conflict: ')).toHaveLength(2);
    }
  });

  it('retires an audit after one rewrite while a newer rebase conflict stays pending', async () => {
    createWorkerWorktree(true);
    for (const write of [composeInitialInbox, teamWriteWorkerInbox, writeWorkerInbox]) {
      for (const rewrittenBetween of [false, true]) {
        rmSync(inboxPath(), { force: true });
        await appendToInbox(teamName, workerName, restartNotice, cwd);
        await appendToInbox(teamName, workerName, REBASE_RESOLVED_NOTICE, cwd);
        await appendToInbox(teamName, workerName, auditNotice, cwd);
        if (rewrittenBetween) await write(teamName, workerName, '# Assignment before the conflict', cwd);
        await appendToInbox(teamName, workerName, conflictNotice, cwd);
        const audits: boolean[] = [];
        for (let rewrite = 0; rewrite < 3; rewrite += 1) {
          await write(teamName, workerName, `# Assignment ${rewrite}`, cwd);
          const inbox = readFileSync(inboxPath(), 'utf-8');
          expect(inbox.split('### Rebase conflict: ')).toHaveLength(2);
          audits.push(inbox.includes('## Auto-commit audit: '));
        }
        expect(audits).toEqual([!rewrittenBetween, false, false]);
      }
    }
  });

  it('keeps an audit when recovery writes and then queues the same assignment, and drops it with the next one', async () => {
    writeTeamFile(TeamPaths.config(teamName), [{ name: workerName }]);
    await composeInitialInbox(teamName, workerName, '# Old assignment', cwd);
    await appendToInbox(teamName, workerName, REBASE_RESOLVED_NOTICE, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);
    // An assignment can contain the delimiter itself.
    const instruction = '# Continue task 1\n\n---\nDetails\n';
    const queue = (inbox: string, key: string) => queueInboxInstruction({
      teamName, workerName, workerIndex: 1, inbox, triggerMessage: `read ${key}`, cwd,
      transportPreference: 'transport_direct', fallbackAllowed: false, inboxCorrelationKey: key,
      notify: () => ({ ok: true, transport: 'tmux_send_keys', reason: 'sent' }),
      deps: { writeWorkerInbox },
    });

    await composeInitialInbox(teamName, workerName, instruction, cwd);
    const first = readFileSync(inboxPath(), 'utf-8');
    expect(first).toBe(`${instruction.trimEnd()}\n\n---\n${auditNotice}\n\n${CARRIED_AUDIT_MARK}`);
    expect(await queue(instruction, 'recovery')).toMatchObject({ ok: true });
    expect(readFileSync(inboxPath(), 'utf-8')).toBe(first);

    expect(await queue('# Continue task 1', 'next')).toMatchObject({ ok: true });
    expect(readFileSync(inboxPath(), 'utf-8')).toBe('# Continue task 1');
  });

  it('follows a worktree whose .git is a directory: keeps the notice during a rebase and drops it afterwards', async () => {
    writeTeamFile(TeamPaths.config(teamName), [{ name: workerName }]);
    const gitDir = join(getWorktreePath(cwd, teamName, workerName), '.git');
    mkdirSync(join(gitDir, 'rebase-merge'), { recursive: true });
    expect(await keptByEveryWriter()).toEqual([true, true, true]);

    rmSync(join(gitDir, 'rebase-merge'), { recursive: true });
    expect(await keptByEveryWriter()).toEqual([false, false, false]);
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
    expect(readFileSync(inboxPath(), 'utf-8')).toBe(`# Recovery assignment\n\n---\n${auditNotice}\n\n${CARRIED_AUDIT_MARK}`);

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

  it('does not duplicate a notice that opens a section of the replacement content', async () => {
    await appendToInbox(teamName, workerName, conflictNotice, cwd);

    await writeWorkerInbox(teamName, workerName, `# Follow-up\n\n---\n${conflictNotice}\n\nAdded after the notice`, cwd);

    const inbox = readFileSync(inboxPath(), 'utf-8');
    expect(inbox.split('### Rebase conflict: ')).toHaveLength(2);
  });

  it('does not duplicate a carried audit that the replacement content already carries', async () => {
    await composeInitialInbox(teamName, workerName, '# Old assignment', cwd);
    await appendToInbox(teamName, workerName, REBASE_RESOLVED_NOTICE, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);
    const next = `# Follow-up\n\n---\n${auditNotice}\n\n${CARRIED_AUDIT_MARK}`;

    await writeWorkerInbox(teamName, workerName, next, cwd);

    expect(readFileSync(inboxPath(), 'utf-8')).toBe(next);
  });

  it('keeps an audit that stands before a later rebase-resolved notice', async () => {
    await composeInitialInbox(teamName, workerName, '# Initial assignment', cwd);
    await appendToInbox(teamName, workerName, conflictNotice, cwd);
    await appendToInbox(teamName, workerName, REBASE_RESOLVED_NOTICE, cwd);
    await appendToInbox(teamName, workerName, auditNotice, cwd);
    await appendToInbox(teamName, workerName, restartNotice, cwd);
    await appendToInbox(teamName, workerName, REBASE_RESOLVED_NOTICE, cwd);

    await composeInitialInbox(teamName, workerName, '# Recovery assignment', cwd);

    expect(readFileSync(inboxPath(), 'utf-8')).toBe(`# Recovery assignment\n\n---\n${auditNotice}\n\n${CARRIED_AUDIT_MARK}`);
  });
});
