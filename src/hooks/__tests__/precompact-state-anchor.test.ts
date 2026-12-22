/**
 * PreCompact checkpoints and restore markers use the git root's .omc when the cwd is a git subdirectory, so a
 * checkpoint written from the subdirectory is the one a restore at the git root finds, and the reverse.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCheckpointPath, processPreCompact, type PreCompactInput } from '../pre-compact/index.js';
import { findLatestCheckpointForRestore, restorePreCompactCheckpoint } from '../pre-compact/restore.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

// The checkpoint file is written by the PreCompact hook (processPreCompact). createCompactCheckpoint only builds the object.
function writeCheckpointViaHook(cwd: string, sessionId: string): Promise<unknown> {
  const input: PreCompactInput = {
    session_id: sessionId,
    transcript_path: join(cwd, 'transcript.json'),
    cwd,
    permission_mode: 'default',
    hook_event_name: 'PreCompact',
    trigger: 'auto',
  };
  return processPreCompact(input);
}

describe('PreCompact state anchor for git subdirectories', () => {
  let repo: string;
  let subdir: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(homedir(), 'precompact-anchor-test-')));
    subdir = join(repo, 'src', 'feature');
    mkdirSync(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
    clearWorktreeCache();
  });

  afterEach(() => {
    clearWorktreeCache();
    rmSync(repo, { recursive: true, force: true });
  });

  it('keeps the checkpoint directory of a subdirectory at the git root', () => {
    expect(getCheckpointPath(subdir)).toBe(join(repo, '.omc', 'state', 'checkpoints'));
    expect(getCheckpointPath(subdir)).toBe(getCheckpointPath(repo));
  });

  it('restores a checkpoint written from a subdirectory when restore runs at the git root', async () => {
    await writeCheckpointViaHook(subdir, 'anchor-session');
    const candidate = await findLatestCheckpointForRestore(repo, 'anchor-session');
    expect(candidate.ok).toBe(true);
    if (candidate.ok) expect(candidate.path.startsWith(join(repo, '.omc'))).toBe(true);
  });

  it('restores a checkpoint written at the git root when restore runs from a subdirectory', async () => {
    await writeCheckpointViaHook(repo, 'anchor-session');
    const candidate = await findLatestCheckpointForRestore(subdir, 'anchor-session');
    expect(candidate.ok).toBe(true);
  });

  it('records the restore marker once for the git root, whichever directory restores', async () => {
    await writeCheckpointViaHook(repo, 'anchor-session');
    expect(restorePreCompactCheckpoint(subdir, 'anchor-session')?.marker_status).toBe('written');
    expect(restorePreCompactCheckpoint(repo, 'anchor-session')).toBeNull();
  });
});
