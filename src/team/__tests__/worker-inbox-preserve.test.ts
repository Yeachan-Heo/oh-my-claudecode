import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { appendToInbox } from '../worker-bootstrap.js';
import { writeWorkerInbox } from '../monitor.js';
import { teamWriteWorkerInbox } from '../team-ops.js';
import { TeamPaths, absPath } from '../state-paths.js';

describe('worker inbox preserves unread notices (#6340)', () => {
  let cwd: string;
  let team: string;
  const worker = 'worker-1';

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-inbox-6340-'));
    team = `conflict-team-${randomUUID().slice(0, 8)}`;
  });

  afterEach(() => {
    const inboxPath = absPath(cwd, TeamPaths.inbox(team, worker));
    rmSync(dirname(dirname(dirname(inboxPath))), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it('writeWorkerInbox preserves an existing rebase conflict notice appended by appendToInbox', async () => {
    const conflictNotice = '### Rebase conflict on main\nResolve conflicting files before continuing.';
    await appendToInbox(team, worker, conflictNotice, cwd);

    await writeWorkerInbox(team, worker, 'New task assignment: implement feature X', cwd);

    const inbox = readFileSync(absPath(cwd, TeamPaths.inbox(team, worker)), 'utf-8');
    expect(inbox).toContain(conflictNotice);
    expect(inbox).toContain('New task assignment: implement feature X');
  });

  it('teamWriteWorkerInbox preserves an existing rebase conflict notice appended by appendToInbox', async () => {
    const conflictNotice = '### Rebase conflict on main\nResolve conflicting files before continuing.';
    await appendToInbox(team, worker, conflictNotice, cwd);

    await teamWriteWorkerInbox(team, worker, 'Follow-up assignment from leader', cwd);

    const inbox = readFileSync(absPath(cwd, TeamPaths.inbox(team, worker)), 'utf-8');
    expect(inbox).toContain(conflictNotice);
    expect(inbox).toContain('Follow-up assignment from leader');
  });

  it('writeWorkerInbox writes content directly when inbox does not exist yet', async () => {
    await writeWorkerInbox(team, worker, 'Initial assignment', cwd);

    const inbox = readFileSync(absPath(cwd, TeamPaths.inbox(team, worker)), 'utf-8');
    expect(inbox).toBe('Initial assignment');
  });
});
