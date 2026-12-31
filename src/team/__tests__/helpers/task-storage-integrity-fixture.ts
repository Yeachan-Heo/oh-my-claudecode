import { vi } from 'vitest';

const environmentIsolation = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { join: pathJoin }, { tmpdir: osTmpdir }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:os'),
  ]);
  const previous = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    stateDir: process.env.OMC_STATE_DIR,
  };
  const root = mkdtempSync(pathJoin(osTmpdir(), 'omc-task-storage-integrity-import-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_STATE_DIR = pathJoin(root, 'state');
  return { previous, root };
});

import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import type { TeamMonitorSnapshotState } from '../../types.js';

export const teamName = 'storage-integrity-team';
export const timestamp = '2026-09-10T00:00:00.000Z';

export function teamRoot(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'team', teamName);
}

export function snapshot(completedEventTaskIds: Record<string, boolean> = {}): TeamMonitorSnapshotState {
  return {
    taskStatusById: {},
    workerAliveByName: {},
    workerLivenessByName: {},
    workerStateByName: {},
    workerTurnCountByName: {},
    workerTaskIdByName: {},
    mailboxNotifiedByMessageId: {},
    completedEventTaskIds,
  };
}

export async function restoreImportEnvironment(): Promise<void> {
  const { previous, root } = environmentIsolation;
  if (previous.home === undefined) delete process.env.HOME;
  else process.env.HOME = previous.home;
  if (previous.userProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previous.userProfile;
  if (previous.stateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previous.stateDir;
  await rm(root, { recursive: true, force: true });
}

export function createTaskStorageFixture(setCwd: (cwd: string) => void) {
  let cwd: string | undefined;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  const beforeEachSetup = async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-task-storage-integrity-'));
    setCwd(cwd);
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    delete process.env.OMC_STATE_DIR;
    await mkdir(join(teamRoot(cwd), 'tasks'), { recursive: true });
  };

  const afterEachCleanup = async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    if (cwd) await rm(cwd, { recursive: true, force: true });
    cwd = undefined;
  };

  return {
    beforeEach: beforeEachSetup,
    afterEach: afterEachCleanup,
  };
}
