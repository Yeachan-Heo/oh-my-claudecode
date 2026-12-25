import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import { getWorkerEnv } from '../model-contract.js';
import { recordTeamTrackRecordOutcome } from '../team-ops.js';
import { readTrackRecord, trackRecordPath } from '../track-record.js';

const TRACK_RECORD = 'OMC_TEAM_TRACK_RECORD';

describe('track record: worker environment', () => {
  it('never passes the switch variable to a worker, so the outcome must come from the team config', () => {
    expect(getWorkerEnv('track-team', 'worker-1', 'claude', { [TRACK_RECORD]: '1' })[TRACK_RECORD]).toBeUndefined();
  });
});

describe('track record: outcome of a completed task', () => {
  let cwd: string;
  let teamName: string;
  let previousHome: string | undefined;
  let previousSwitch: string | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-track-record-outcome-'));
    // A fresh team name and an isolated HOME keep each case independent of the others.
    teamName = `track-${randomUUID().slice(0, 8)}`;
    previousHome = process.env.HOME;
    previousSwitch = process.env[TRACK_RECORD];
    process.env.HOME = cwd;
    // The completion runs in a worker process, which does not have the switch variable.
    delete process.env[TRACK_RECORD];
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousSwitch === undefined) delete process.env[TRACK_RECORD];
    else process.env[TRACK_RECORD] = previousSwitch;
    await rm(cwd, { recursive: true, force: true });
  });

  async function startTeam(trackRecordEnabled: boolean | undefined): Promise<void> {
    const base = join(getOmcRoot(cwd), 'state', 'team', teamName);
    await mkdir(join(base, 'tasks'), { recursive: true });
    await mkdir(join(base, 'mailbox'), { recursive: true });
    await mkdir(join(base, 'events'), { recursive: true });
    await writeFile(join(base, 'config.json'), JSON.stringify({
      name: teamName,
      task: 'track record',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', worker_cli: 'codex', assigned_tasks: [] }],
      created_at: new Date().toISOString(),
      tmux_session: 'test:0',
      next_task_id: 2,
      ...(trackRecordEnabled === undefined ? {} : { track_record_enabled: trackRecordEnabled }),
    }, null, 2));
    await writeFile(join(base, 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Track task',
      description: 'finish one task',
      status: 'pending',
      owner: 'worker-1',
      created_at: new Date().toISOString(),
      version: 1,
    }, null, 2));
  }

  async function completeTask(): Promise<void> {
    const claim = await executeTeamApiOperation('claim-task', {
      team_name: teamName,
      task_id: '1',
      worker: 'worker-1',
    }, cwd);
    if (!claim.ok) throw new Error(`claim failed: ${JSON.stringify(claim.error)}`);
    const claimToken = (claim.data as { claimToken?: string }).claimToken as string;
    const completed = await executeTeamApiOperation('transition-task-status', {
      team_name: teamName,
      task_id: '1',
      from: 'in_progress',
      to: 'completed',
      claim_token: claimToken,
      result: 'Summary: x',
    }, cwd);
    expect(completed.ok).toBe(true);
  }

  it('records the completion when the team stored the switch on', async () => {
    await startTeam(true);

    await completeTask();

    await expect(readTrackRecord(cwd)).resolves.toMatchObject({ 'codex:executor': { completions: 1, failures: 0 } });
  });

  it('writes no record when the team stored the switch off, even with the variable set in this process', async () => {
    process.env[TRACK_RECORD] = '1';
    await startTeam(false);

    await completeTask();

    expect(existsSync(trackRecordPath(cwd))).toBe(false);
  });

  it('writes no record for a team config from before the switch was stored', async () => {
    await startTeam(undefined);

    await completeTask();

    expect(existsSync(trackRecordPath(cwd))).toBe(false);
  });

  // The CLI verdict publish completes a task without a status transition and records the outcome through the same helper.
  it('records a verdict outcome when the team stored the switch on', async () => {
    await startTeam(true);

    await recordTeamTrackRecordOutcome(teamName, cwd, 'worker-1', 'failed', 42);

    await expect(readTrackRecord(cwd)).resolves.toMatchObject({ 'codex:executor': { completions: 0, failures: 1, total_ms: 42 } });
  });

  it('writes no verdict outcome when the team stored the switch off', async () => {
    process.env[TRACK_RECORD] = '1';
    await startTeam(false);

    await recordTeamTrackRecordOutcome(teamName, cwd, 'worker-1', 'completed', 42);

    expect(existsSync(trackRecordPath(cwd))).toBe(false);
  });
});
