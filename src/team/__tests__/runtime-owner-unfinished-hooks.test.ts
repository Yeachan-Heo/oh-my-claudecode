// The record of the hooks that an unfinished shutdown knew, which the next shutdown reads in another process.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { inspectServiceOwnerGroup, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { unfinishedHooksOf } from '../runtime-owner-unfinished-hooks.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxProcStat } from '../scale-up-descendants.js';
import { canonicalTeamStatePath, TeamPaths } from '../state-paths.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const INSTANCE_ID = 'unfinished-hooks-instance';
const DEAD_OWNER_PID = 2_147_483_647;

describe.skipIf(process.platform !== 'linux')('the record of the hooks of an unfinished shutdown', () => {
  let root: string;
  let hook: ChildProcess;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-unfinished-hooks-')));
    // No scan knows it: it has no marker and works outside the team.
    hook = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: tmpdir(), env: {}, detached: true, stdio: 'ignore' });
    unfinishedHooksOf(DEAD_OWNER_PID, currentProcessStartIdentity()!, [root], INSTANCE_ID).add([{
      pid: hook.pid!, session: hook.pid!, startTicks: readLinuxProcStat(hook.pid!)!.startTicks, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`, startedByGit: true,
    }]);
  });

  afterEach(() => {
    hook.kill('SIGKILL');
    rmSync(folder(), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const folder = (): string => dirname(canonicalTeamStatePath(root, TeamPaths.unfinishedHooks('any')));
  const recordFile = (): string => join(folder(), readdirSync(folder())[0]!);
  const inspect = (instance = INSTANCE_ID): string => (
    inspectServiceOwnerGroup(DEAD_OWNER_PID, currentProcessStartIdentity()!, currentStrictProcessStartIdentity()!, [root], instance).status
  );
  const terminate = (): Promise<string> => (
    terminateServiceOwnerProcessGroup(DEAD_OWNER_PID, currentProcessStartIdentity()!, currentStrictProcessStartIdentity()!, 10_000, [root], INSTANCE_ID)
  );
  const isRunning = (): boolean => /^[^ZX]$/.test(readLinuxProcStat(hook.pid!)?.state ?? 'X');

  it('keeps cleanup waiting for a hook in it, and is gone once a shutdown has ended that hook', async () => {
    expect(inspect()).toBe('ours-running');
    expect(inspect('another-instance')).toBe('stopped');
    await expect(terminate()).resolves.toBe('terminated');
    expect(isRunning()).toBe(false);
    expect(readdirSync(folder())).toEqual([]);
    expect(inspect()).toBe('stopped');
  }, 20_000);

  it('says nothing after a reboot, when its start ticks can be those of another process', async () => {
    const record = JSON.parse(readFileSync(recordFile(), 'utf8')) as object;
    writeFileSync(recordFile(), JSON.stringify({ ...record, boot: 'an-earlier-boot' }));
    expect(inspect()).toBe('stopped');
    await expect(terminate()).resolves.toBe('already-dead');
    expect(isRunning()).toBe(true);
  }, 20_000);

  it.each([
    ['is cut off', '{"hooks": ['],
    ['has no list', '{"boot": "x"}'],
    ['has a hook without a start time', '{"hooks": [{"pid": 4242, "session": 4242, "hookMarker": "a=b"}]}'],
    ['names a process group', '{"hooks": [{"pid": -4242, "session": 4242, "startTicks": 1, "hookMarker": "a=b"}]}'],
  ])('keeps cleanup waiting if it %s, without ending anything', async (_name, content) => {
    writeFileSync(recordFile(), content);
    expect(inspect()).toBe('unknown');
    await expect(terminate()).resolves.toBe('unknown');
    expect(isRunning()).toBe(true);
  }, 20_000);
});
