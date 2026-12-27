/**
 * PreCompact checkpoints and restore markers use the git root's .omc when the cwd is a git subdirectory, so a
 * checkpoint written from the subdirectory is the one a restore at the git root finds, and the reverse.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCheckpointPath, processPreCompact, type PreCompactInput } from '../pre-compact/index.js';
import { findLatestCheckpointForRestore, restorePreCompactCheckpoint } from '../pre-compact/restore.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { createUltragoalPlan, startNextUltragoal, ultragoalGoalsPath } from '../../ultragoal/artifacts.js';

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

// An ultragoal plan with an active story, and an active ultragoal session at repo: the checkpoint records the plan artifact.
async function startUltragoalAt(repo: string, sessionId: string): Promise<void> {
  await createUltragoalPlan(repo, { brief: '- Build the CLI\n- Add tests' });
  await startNextUltragoal(repo);
  const dir = join(repo, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ultragoal-state.json'), JSON.stringify({ active: true, current_phase: 'executing', session_id: sessionId }));
}

async function checkpointArtifact(restoreFrom: string, sessionId: string): Promise<unknown> {
  const candidate = await findLatestCheckpointForRestore(restoreFrom, sessionId);
  if (!candidate.ok) throw new Error('no checkpoint found for restore');
  return JSON.parse(readFileSync(candidate.path, 'utf-8')).active_modes.ultragoal.artifact;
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
    delete process.env.OMC_PRECOMPACT_MODES;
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

  it('records the plan artifact as an absolute path when written from a subdirectory, and restores it at the git root', async () => {
    process.env.OMC_PRECOMPACT_MODES = '1';
    await startUltragoalAt(repo, 'anchor-ultragoal');
    await writeCheckpointViaHook(subdir, 'anchor-ultragoal');
    expect(await checkpointArtifact(repo, 'anchor-ultragoal')).toBe(ultragoalGoalsPath(repo));
  });

  it('records the plan artifact relative to the git root when written at the git root', async () => {
    process.env.OMC_PRECOMPACT_MODES = '1';
    await startUltragoalAt(repo, 'anchor-ultragoal-root');
    await writeCheckpointViaHook(repo, 'anchor-ultragoal-root');
    expect(await checkpointArtifact(repo, 'anchor-ultragoal-root')).toBe('.omc/ultragoal/goals.json');
  });
});
